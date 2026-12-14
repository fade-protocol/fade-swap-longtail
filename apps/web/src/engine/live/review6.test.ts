// The sixth funds review of the live engine (30 November 2026): one regression per item, each
// failing on 2d19a79 or pinning code a mutation could break unseen.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AccountRole, address, generateKeyPairSigner, getAddressDecoder, getAddressEncoder, getBase64Decoder, type Address } from '@solana/kit';
import { TOKEN_PROGRAM, selfIntegratedAddresses } from '@swapback/fade';
import { compose } from '../compose';
import { networkFeeOf } from '../verify';
import { findAta } from '../fade/state';
import { RENT_SYSVAR, checkEffects, decodeRent, rentExempt, type AccountState, type EffectsExpect, type Rent } from './effects';
import { JUPITER_PROGRAM, readJupiterSwap } from './jupiterCheck';
import { JUPITER_AMMS } from './jupiterPrograms';
import { PER_USER_LAYOUTS, effectsExpect, preflight, type PreflightRpc } from './preflight';
import { MAINNET_MINIMUM_BALANCE, MAINNET_RENT, PROGRAM, RENT_STATE, SOL, USDC, recorded, scenario } from './testing';

const enc = getAddressEncoder();
const SYSTEM = address('11111111111111111111111111111111');
const PUMPSWAP = address('pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA');
const addr = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
const { executable: RECORDED_PROGRAMS } = JSON.parse(readFileSync(new URL('./fixtures/route-programs.json', import.meta.url), 'utf8')) as { executable: string[] };

const tokenAccount = (mint: Address, owner: Address, amount: bigint): AccountState => {
  const d = new Uint8Array(165);
  d.set(enc.encode(mint), 0);
  d.set(enc.encode(owner), 32);
  new DataView(d.buffer).setBigUint64(64, amount, true);
  d[108] = 1;
  return { exists: true, owner: TOKEN_PROGRAM, lamports: 2_039_280n, data: d };
};
const plain = (lamports: bigint, owner: Address = SYSTEM, size = 0): AccountState => ({ exists: true, owner, lamports, data: new Uint8Array(size) });

/** A fake RPC: `programs` are executable; `missing` are answered null in every read. */
const fakeRpc = (before: Map<Address, AccountState>, after: Map<Address, AccountState>, programs: ReadonlySet<string>, missing: ReadonlySet<string> = new Set(), rentState: AccountState = RENT_STATE) => {
  const b64 = getBase64Decoder();
  const flagReads: Address[][] = [];
  const encoded = (a: Address, s: AccountState | undefined) =>
    s?.exists && !missing.has(a) ? { data: [b64.decode(s.data), 'base64'] as const, owner: s.owner!, lamports: s.lamports, executable: programs.has(a), rentEpoch: 0n, space: BigInt(s.data.length) } : null;
  const slice = (a: Address, s: AccountState | undefined) =>
    s?.exists
      ? { data: [b64.decode(s.data.subarray(0, 166)), 'base64'], owner: s.owner!, lamports: s.lamports, executable: programs.has(a), rentEpoch: 0n, space: BigInt(s.data.length) }
      : { data: ['', 'base64'], owner: SYSTEM, lamports: 1n, executable: programs.has(a), rentEpoch: 0n, space: 0n };
  const rpc = {
    getMultipleAccounts: (addresses: Address[], cfg?: { dataSlice?: unknown }) => ({
      send: async () => {
        if (cfg?.dataSlice) flagReads.push(addresses);
        return {
          context: { slot: 1n },
          value: addresses.map((a) =>
            cfg?.dataSlice
              ? missing.has(a)
                ? null
                : slice(a, before.get(a))
              : encoded(a, a === RENT_SYSVAR ? rentState : before.get(a)),
          ),
        };
      },
    }),
    simulateTransaction: (_w: string, cfg: { accounts: { addresses: Address[] } }) => ({
      send: async () => ({ context: { slot: 1n }, value: { err: null, unitsConsumed: 300_000n, logs: [], accounts: cfg.accounts.addresses.map((a) => encoded(a, after.get(a))) } }),
    }),
  } as unknown as PreflightRpc;
  return { rpc, flagReads };
};

/** A recorded USDC-in build (output not SOL, or SOL with its gain) and an honest state before and after. */
const honest = async (name: string, edit: (after: Map<Address, AccountState>, before: Map<Address, AccountState>, buyer: Address) => void = () => {}) => {
  const buyer = (await generateKeyPairSigner()).address;
  const s = await scenario(name, buyer);
  const c = await compose(s.input);
  const jup = readJupiterSwap(new Uint8Array(s.build.swap.data!))!;
  const outputMint = address(recorded(name).outputMint);
  const { integrator, entry } = await selfIntegratedAddresses(buyer, 0n, PROGRAM);
  const before = new Map<Address, AccountState>([
    [buyer, plain(10_000_000_000n)],
    [s.buyerUsdc, tokenAccount(USDC, buyer, 1_000_000_000n)],
  ]);
  const after = new Map(before);
  after.set(s.buyerUsdc, tokenAccount(USDC, buyer, 1_000_000_000n - jup.amountIn - s.input.cost));
  if (outputMint !== SOL) after.set(await findAta(buyer, outputMint), tokenAccount(outputMint, buyer, jup.minOut));
  for (const a of [integrator, entry]) after.set(a, plain(2_000_000n, PROGRAM, 100));
  edit(after, before, buyer);
  const rentPaid = [...after].filter(([a]) => a !== buyer).reduce((t, [a, st]) => t + st.lamports - (before.get(a)?.lamports ?? 0n), 0n) - (after.get(s.buyerUsdc)!.lamports - before.get(s.buyerUsdc)!.lamports);
  const gain = outputMint === SOL ? jup.minOut : 0n;
  if (!after.has(buyer) || after.get(buyer) === before.get(buyer)) after.set(buyer, plain(10_000_000_000n - 5_000n - rentPaid + gain));
  const input = {
    buyer,
    program: PROGRAM,
    usdcMint: USDC,
    buyerUsdc: s.buyerUsdc,
    composed: c,
    leg: 'usdcIn' as const,
    inputMint: USDC,
    outputMint,
    intermediates: s.build.routeMints.filter((m) => m !== USDC && m !== outputMint),
    amountIn: jup.amountIn,
    minOut: jup.minOut,
    cost: s.input.cost,
  };
  return { buyer, s, c, before, after, input };
};

const r120 = BigInt(MAINNET_MINIMUM_BALANCE['120']);
const DLMM = address('LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo');
const METEORA_VAULT = '24Uqj9JCLxUeoC3hGfh5W3s9FM9uCHDS2SG3LYwBpyTi';

const inject = (c: { instructions: readonly import('@solana/kit').Instruction[] }, a: Address, role: AccountRole) =>
  c.instructions.map((x) => (x.programAddress === JUPITER_PROGRAM ? { ...x, accounts: [...x.accounts!, { address: a, role }] } : x));
const mint = (authority: Address | null, freeze: Address | null): AccountState => {
  const d = new Uint8Array(82);
  const v = new DataView(d.buffer);
  if (authority) {
    v.setUint32(0, 1, true);
    d.set(enc.encode(authority), 4);
  }
  d[45] = 1;
  if (freeze) {
    v.setUint32(46, 1, true);
    d.set(enc.encode(freeze), 50);
  }
  return { exists: true, owner: TOKEN_PROGRAM, lamports: rentExempt(82, MAINNET_RENT), data: d };
};
const run = async (h: Awaited<ReturnType<typeof honest>>, instructions = h.c.instructions, rentState: AccountState = RENT_STATE) =>
  preflight(fakeRpc(h.before, h.after, new Set(RECORDED_PROGRAMS), new Set(), rentState).rpc, { ...h.input, composed: { ...h.c, instructions } });

/** One route-made account and the buyer's SOL down by what it gained plus the fee. */
const routeWorld = (pre: AccountState, post: AccountState, extra: Partial<EffectsExpect> = {}, rent: Rent | null = MAINNET_RENT) => {
  const buyer = addr(1);
  const x: EffectsExpect = {
    buyer,
    buyerUsdc: addr(2),
    wsol: addr(3),
    source: addr(2),
    destination: addr(4),
    inputIsSol: false,
    outputIsSol: false,
    leg: 'usdcIn',
    amountIn: 0n,
    minOut: 0n,
    cost: 0n,
    maxFeeLamports: 5_000n,
    rentAccounts: new Set(),
    fadeAccounts: new Set(),
    ammPrograms: new Set(Object.keys(JUPITER_AMMS)),
    rent,
    ...extra,
  };
  const spent = post.lamports - (pre.exists ? pre.lamports : 0n);
  return checkEffects(
    [buyer, addr(4), addr(77)],
    [plain(1_000_000_000n), tokenAccount(USDC, buyer, 0n), pre],
    [plain(1_000_000_000n - 5_000n - spent), tokenAccount(USDC, buyer, 0n), post],
    x,
  );
};

describe('A: what the buyer holds in the accounts a route names', () => {
  it('the honest world passes', async () => {
    const h = await honest('build-usdc-jup-v1');
    expect(await run(h)).toMatchObject({ ok: true });
  });

  it('(a) refuses a writable mint whose mint or freeze authority is the buyer', async () => {
    for (const [authority, freeze] of [
      [true, false],
      [false, true],
    ]) {
      const m = addr(50);
      const h = await honest('build-usdc-jup-v1', (after, before, buyer) => {
        before.set(m, mint(authority ? buyer : null, freeze ? buyer : null));
        after.set(m, before.get(m)!);
      });
      expect(await run(h, inject(h.c, m, AccountRole.WRITABLE))).toMatchObject({ ok: false, reason: expect.stringMatching(/mint the buyer has authority over/) });
    }
  });

  it('(b) refuses a position NFT account of the buyer’s named read-only, and a writable position that names him', async () => {
    const nft = addr(51);
    const h = await honest('build-usdc-jup-v1', (_after, before, buyer) => {
      before.set(nft, tokenAccount(addr(52), buyer, 1n));
    });
    expect(await run(h, inject(h.c, nft, AccountRole.READONLY))).toMatchObject({ ok: false, reason: expect.stringMatching(/token account of the buyer/) });
    const position = addr(53);
    const g = await honest('build-usdc-jup-v1', (after, before, buyer) => {
      const d = new Uint8Array(400);
      d.set([1, 2, 3, 4, 5, 6, 7, 8]);
      d.set(enc.encode(buyer), 40);
      before.set(position, { exists: true, owner: DLMM, lamports: rentExempt(400, MAINNET_RENT), data: d });
      after.set(position, before.get(position)!);
    });
    expect(await run(g, inject(g.c, position, AccountRole.WRITABLE))).toMatchObject({ ok: false, reason: expect.stringMatching(/names the buyer/) });
  });

  it('accepts a PumpSwap UserVolumeAccumulator that names the buyer, and a mint he has no authority over', async () => {
    const acc = addr(54);
    const m = addr(55);
    const h = await honest('build-usdc-jup-v1', (after, before, buyer) => {
      const d = new Uint8Array(120);
      d.set(PER_USER_LAYOUTS[0].discriminator);
      d.set(enc.encode(buyer), 8);
      before.set(acc, { exists: true, owner: PUMPSWAP, lamports: r120, data: d });
      after.set(acc, before.get(acc)!);
      before.set(m, mint(addr(56), null));
      after.set(m, before.get(m)!);
    });
    expect(await run(h, inject({ instructions: inject(h.c, acc, AccountRole.WRITABLE) }, m, AccountRole.WRITABLE))).toMatchObject({ ok: true });
  });
});

describe('B: an AMM per-user account pre-funded at or above its rent', () => {
  it('passes, the buyer paying only the fee', () => {
    expect(routeWorld(plain(r120), plain(r120, PUMPSWAP, 120))).toBeNull();
    expect(routeWorld(plain(r120 + 10n), plain(r120 + 10n, PUMPSWAP, 120))).toBeNull();
    expect(routeWorld(plain(r120 + 10n), plain(r120 + 9n, PUMPSWAP, 120))).not.toBeNull();
  });
});

describe('C: dust sent to the buyer’s future associated account', () => {
  for (const [label, dust] of [
    ['1 lamport', 1n],
    ['rentExempt(0)', rentExempt(0, MAINNET_RENT)],
  ] as const)
    it(`a destination pre-funded with ${label} still lets the honest swap pass`, async () => {
      // the destination is the one token account the honest swap creates
      const h = await honest('build-usdc-jup-v1', (after, before) => {
        for (const [a, st] of after) if (!before.has(a) && st.owner === TOKEN_PROGRAM) before.set(a, plain(dust));
      });
      expect([...h.before.values()].filter((st) => st.owner === SYSTEM && st.lamports === dust).length).toBe(1);
      expect(await run(h)).toMatchObject({ ok: true });
    });

  it('the pre-funded address must end as the buyer’s own token account', () => {
    const buyer = addr(1);
    const ata = addr(78);
    const x = { rentAccounts: new Set([ata]) };
    const asHis = tokenAccount(USDT_LIKE, buyer, 0n);
    const mk = (post: AccountState) =>
      checkEffects(
        [buyer, addr(4), ata],
        [plain(1_000_000_000n), tokenAccount(USDC, buyer, 0n), plain(1n)],
        [plain(1_000_000_000n - 5_000n - post.lamports + 1n), tokenAccount(USDC, buyer, 0n), post],
        { ...baseExpect(buyer), ...x },
      );
    expect(mk(asHis)).toBeNull();
    expect(mk(tokenAccount(USDT_LIKE, addr(9), 0n))).not.toBeNull();
  });
});

describe('E: a SOL-in swap through the preflight', () => {
  const solIn = async (overspend: bigint) => {
    const buyer = (await generateKeyPairSigner()).address;
    const name = 'build-sol-usdc-v1';
    const s = await scenario(name, buyer);
    const c = await compose(s.input);
    const jup = readJupiterSwap(new Uint8Array(s.build.swap.data!))!;
    const { integrator, entry } = await selfIntegratedAddresses(buyer, 0n, PROGRAM);
    const before = new Map<Address, AccountState>([[buyer, plain(10_000_000_000n)]]);
    const after = new Map(before);
    const usdcAccount = tokenAccount(USDC, buyer, jup.minOut - s.input.cost);
    after.set(s.buyerUsdc, usdcAccount);
    for (const a of [integrator, entry]) after.set(a, plain(2_000_000n, PROGRAM, 100));
    // wSOL created, wrapped, spent and closed: absent before and after
    // the buyer pays the swap's SOL, the whole fee bound and the rent of what is created for him
    after.set(buyer, plain(10_000_000_000n - jup.amountIn - networkFeeOf(c) - usdcAccount.lamports - 4_000_000n - overspend));
    return preflight(fakeRpc(before, after, new Set(RECORDED_PROGRAMS)).rpc, {
      buyer,
      program: PROGRAM,
      usdcMint: USDC,
      buyerUsdc: s.buyerUsdc,
      composed: c,
      leg: 'usdcOut',
      inputMint: SOL,
      outputMint: USDC,
      intermediates: [],
      amountIn: jup.amountIn,
      minOut: jup.minOut,
      cost: s.input.cost,
    });
  };

  it('the honest SOL-in world passes, and one lamport more spent is refused', async () => {
    expect(await solIn(0n)).toMatchObject({ ok: true });
    expect(await solIn(1n)).toMatchObject({ ok: false, reason: expect.stringMatching(/SOL/) });
  });
});

describe('F: the Rent sysvar wiring and its guards', () => {
  it('a route-made account 1 lamport below today’s rent is refused through the preflight; the honest run reads mainnet’s terms', async () => {
    const pda = addr(57);
    const low = await honest('build-usdc-jup-v1', (after) => after.set(pda, plain(r120 - 1n, PUMPSWAP, 120)));
    expect(await run(low, inject(low.c, pda, AccountRole.WRITABLE))).toMatchObject({ ok: false });
    const ok = await honest('build-usdc-jup-v1', (after) => after.set(pda, plain(r120, PUMPSWAP, 120)));
    const r = await run(ok, inject(ok.c, pda, AccountRole.WRITABLE));
    expect(r).toMatchObject({ ok: true });
    if (r.ok) expect(r.expect.rent).toEqual(MAINNET_RENT);
  });

  it('decodeRent refuses a threshold of 0, 101 or NaN and 0 lamports a byte-year', () => {
    const at = (lamports: bigint, threshold: number) => {
      const d = new Uint8Array(17);
      const v = new DataView(d.buffer);
      v.setBigUint64(0, lamports, true);
      v.setFloat64(8, threshold, true);
      return decodeRent(d);
    };
    expect(at(5_080n, 1)).toEqual(MAINNET_RENT);
    for (const [l, t] of [
      [5_080n, 0],
      [5_080n, 101],
      [5_080n, Number.NaN],
      [0n, 1],
    ] as const)
      expect(at(l, t)).toBeNull();
  });

  it('Meteora’s vault is a route program, not an AMM whose accounts count as route rent', async () => {
    const h = await honest('build-usdc-jup-v1');
    expect((await effectsExpect(h.input)).ammPrograms.has(METEORA_VAULT)).toBe(false);
  });

  it('a pre-existing Fade integrator record that grows passes', () => {
    const integrator = addr(79);
    const buyer = addr(1);
    expect(
      checkEffects(
        [buyer, addr(4), integrator],
        [plain(1_000_000_000n), tokenAccount(USDC, buyer, 0n), plain(3_000_000n, PROGRAM, 100)],
        [plain(1_000_000_000n - 5_000n - 500_000n), tokenAccount(USDC, buyer, 0n), plain(3_500_000n, PROGRAM, 150)],
        { ...baseExpect(buyer), fadeAccounts: new Set([integrator]) },
      ),
    ).toBeNull();
  });
});

const USDT_LIKE = address('Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB');
const baseExpect = (buyer: Address): EffectsExpect => ({
  buyer,
  buyerUsdc: addr(2),
  wsol: addr(3),
  source: addr(2),
  destination: addr(4),
  inputIsSol: false,
  outputIsSol: false,
  leg: 'usdcIn',
  amountIn: 0n,
  minOut: 0n,
  cost: 0n,
  maxFeeLamports: 5_000n,
  rentAccounts: new Set(),
  fadeAccounts: new Set(),
  ammPrograms: new Set(Object.keys(JUPITER_AMMS)),
  rent: MAINNET_RENT,
});
