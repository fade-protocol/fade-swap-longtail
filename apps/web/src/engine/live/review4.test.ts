// The fourth funds review of the live engine (30 November 2026): one regression per confirmed
// finding, each failing on 73d866a.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AccountRole, address, generateKeyPairSigner, getAddressDecoder, getAddressEncoder, getBase64Decoder, type Address, type Instruction } from '@solana/kit';
import { TOKEN_PROGRAM, selfIntegratedAddresses } from '@swapback/fade';
import { compose } from '../compose';
import { findAta } from '../fade/state';
import { verifyComposed } from '../verify';
import { RENT_SYSVAR, checkEffects, decodeRent, rentExempt, type AccountState, type EffectsExpect } from './effects';
import { JUPITER_PROGRAM, readJupiterSwap } from './jupiterCheck';
import { JUPITER_AMMS, SHARED_ROUTE_PROGRAMS } from './jupiterPrograms';
import { effectsExpect, preflight, unknownRouteProgram, writableAccounts, type PreflightRpc } from './preflight';
import { MAINNET_MINIMUM_BALANCE, MAINNET_RENT, PROGRAM, RENT_STATE, SOL, USDC, recorded, scenario } from './testing';

const enc = getAddressEncoder();
const SYSTEM = address('11111111111111111111111111111111');
const PUMPSWAP = address('pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA');
const WHIRLPOOL = address('whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc');
const LOADER = address('BPFLoaderUpgradeab1e11111111111111111111111');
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
const none: AccountState = { exists: false, owner: null, lamports: 0n, data: new Uint8Array() };

/** A fake RPC: `programs` are executable; `missing` are answered null in every read. */
const fakeRpc = (before: Map<Address, AccountState>, after: Map<Address, AccountState>, programs: ReadonlySet<string>, missing: ReadonlySet<string> = new Set()) => {
  const b64 = getBase64Decoder();
  const flagReads: Address[][] = [];
  const encoded = (a: Address, s: AccountState | undefined) =>
    s?.exists && !missing.has(a) ? { data: [b64.decode(s.data), 'base64'] as const, owner: s.owner!, lamports: s.lamports, executable: programs.has(a), rentEpoch: 0n, space: BigInt(s.data.length) } : null;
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
                : { data: ['', 'base64'], owner: SYSTEM, lamports: 1n, executable: programs.has(a), rentEpoch: 0n, space: 0n }
              : encoded(a, a === RENT_SYSVAR ? RENT_STATE : before.get(a)),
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
const withRouteAccount = (c: { instructions: readonly Instruction[] }, a: Address, role: AccountRole, at: 'middle' | 'last') =>
  c.instructions.map((x) => {
    if (x.programAddress !== JUPITER_PROGRAM) return x;
    const list = [...x.accounts!];
    list.splice(at === 'last' ? list.length : list.length - Math.floor((list.length - 10) / 2), 0, { address: a, role });
    return { ...x, accounts: list };
  });

describe('finding 0: the buyer’s wallet and other accounts keep their owner and size', () => {
  it('the honest world passes', async () => {
    const h = await honest('build-usdc-jup-v1');
    expect(await preflight(fakeRpc(h.before, h.after, new Set(RECORDED_PROGRAMS)).rpc, h.input)).toMatchObject({ ok: true });
  });

  for (const [label, change] of [
    ['assigned to an AMM, lamports unchanged', (s: AccountState) => ({ ...s, owner: WHIRLPOOL, data: new Uint8Array(8) })],
    ['allocated, still System-owned', (s: AccountState) => ({ ...s, data: new Uint8Array(10_000) })],
  ] as const)
    it(`refuses the buyer’s wallet ${label}`, async () => {
      const h = await honest('build-usdc-jup-v1');
      h.after.set(h.buyer, change(h.after.get(h.buyer)!));
      expect(await preflight(fakeRpc(h.before, h.after, new Set(RECORDED_PROGRAMS)).rpc, h.input)).toMatchObject({ ok: false, reason: expect.stringMatching(/wallet/) });
    });

  it('refuses a pre-existing writable account that holds no token changing owner, or size', async () => {
    for (const post of [plain(5_000_000n, WHIRLPOOL, 100), plain(5_000_000n, PUMPSWAP, 101)]) {
      const pool = addr(61);
      const h = await honest('build-usdc-jup-v1', (after, before) => {
        before.set(pool, plain(5_000_000n, PUMPSWAP, 100));
        after.set(pool, post);
      });
      const composed = { ...h.c, instructions: withRouteAccount(h.c, pool, AccountRole.WRITABLE, 'middle') };
      expect(await preflight(fakeRpc(h.before, h.after, new Set(RECORDED_PROGRAMS)).rpc, { ...h.input, composed })).toMatchObject({ ok: false, reason: expect.stringMatching(/owner or the size/) });
    }
  });
});

describe('finding 1: every read-only route account is checked against the allowlist', () => {
  for (const name of ['build-usdc-jup-v1', 'build-usdc-sol-v0'])
    for (const at of ['middle', 'last'] as const)
      it(`refuses an unknown read-only program in the ${at} of ${name}’s remaining accounts`, async () => {
        const h = await honest(name);
        const p = addr(90);
        const composed = { ...h.c, instructions: withRouteAccount(h.c, p, AccountRole.READONLY, at) };
        const f = fakeRpc(h.before, h.after, new Set([...RECORDED_PROGRAMS, p]));
        expect(await preflight(f.rpc, { ...h.input, composed })).toMatchObject({ ok: false, reason: expect.stringMatching(/does not know/) });
        // the flag read is exactly the swap's accounts that are not written
        const writable = new Set(writableAccounts(h.buyer, composed.instructions));
        const swap = composed.instructions.find((i) => i.programAddress === JUPITER_PROGRAM)!;
        expect(new Set(f.flagReads[0])).toEqual(new Set(swap.accounts!.map((a) => a.address).filter((a) => !writable.has(a))));
        // the same composition without the injection passes
        expect(await preflight(fakeRpc(h.before, h.after, new Set(RECORDED_PROGRAMS)).rpc, h.input)).toMatchObject({ ok: true });
      });

  it('a read-only route account the RPC answers null for is not a program: the verdict is pinned to accept', async () => {
    const h = await honest('build-usdc-jup-v1');
    const p = addr(91);
    const composed = { ...h.c, instructions: withRouteAccount(h.c, p, AccountRole.READONLY, 'last') };
    expect(await preflight(fakeRpc(h.before, h.after, new Set([...RECORDED_PROGRAMS, p]), new Set([p])).rpc, { ...h.input, composed })).toMatchObject({ ok: true });
  });
});

describe('finding 2: Meteora DAMM v1 and Raydium AMM v4 routes', () => {
  for (const name of ['build-usdc-sol-meteora-v1', 'build-usdc-sol-raydium-v1'])
    it(`${name} composes, verifies and invokes only listed programs`, async () => {
      const h = await honest(name);
      expect(await verifyComposed(h.buyer, h.c.instructions, h.s.expected)).toEqual({ ok: true });
      const swap = h.c.instructions.find((i) => i.programAddress === JUPITER_PROGRAM)!;
      const accounts = [...new Set(swap.accounts!.map((a) => a.address))];
      expect(unknownRouteProgram(accounts, accounts.map((a) => RECORDED_PROGRAMS.includes(a)))).toBeNull();
      expect(await preflight(fakeRpc(h.before, h.after, new Set(RECORDED_PROGRAMS)).rpc, h.input)).toMatchObject({ ok: true });
    });
});

describe('findings 3, 4 and 5: route rent', () => {
  const world = (pre: AccountState, post: AccountState, spent: bigint) => {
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
      rent: MAINNET_RENT,
    };
    const addresses = [buyer, addr(4), addr(77)];
    return checkEffects(addresses, [plain(1_000_000_000n), tokenAccount(USDC, buyer, 0n), pre], [plain(1_000_000_000n - 5_000n - spent), tokenAccount(USDC, buyer, 0n), post], x);
  };
  const r120 = BigInt(MAINNET_MINIMUM_BALANCE['120']);

  it('3: a PumpSwap PDA someone pre-funded with 1 lamport still counts, for what the buyer adds', () => {
    expect(world(plain(1n), plain(r120, PUMPSWAP, 120), r120 - 1n)).toBeNull();
    expect(world(plain(1n), plain(r120, PUMPSWAP, 120), r120)).toMatch(/SOL/);
    expect(world(none, plain(r120, PUMPSWAP, 120), r120)).toBeNull();
  });

  it('4: the rent is the network’s, pinned to mainnet’s read values and to the old terms', () => {
    for (const [size, lamports] of Object.entries(MAINNET_MINIMUM_BALANCE)) expect(rentExempt(Number(size), MAINNET_RENT)).toBe(BigInt(lamports));
    expect([rentExempt(0, MAINNET_RENT), rentExempt(82, MAINNET_RENT), rentExempt(165, MAINNET_RENT)]).toEqual([650_240n, 1_066_800n, 1_488_440n]);
    const legacy = { lamportsPerByteYear: 3_480n, exemptionThreshold: 2 };
    expect([rentExempt(0, legacy), rentExempt(165, legacy), rentExempt(82, legacy)]).toEqual([890_880n, 2_039_280n, 1_461_600n]);
    expect(decodeRent(RENT_STATE.data)).toEqual({ lamportsPerByteYear: 5_080n, exemptionThreshold: 1 });
    // a PumpSwap PDA at mainnet's real rent for its size counts, and at the old (higher) terms too
    expect(world(none, plain(r120, PUMPSWAP, 120), r120)).toBeNull();
    expect(world(none, plain(rentExempt(120, legacy), PUMPSWAP, 120), rentExempt(120, legacy))).toBeNull();
  });

  it('5: a new System-owned or Token-owned account at its rent is not route rent', async () => {
    expect(world(none, plain(rentExempt(0, MAINNET_RENT)), rentExempt(0, MAINNET_RENT))).toMatch(/SOL/);
    expect(world(none, plain(rentExempt(82, MAINNET_RENT), TOKEN_PROGRAM, 82), rentExempt(82, MAINNET_RENT))).toMatch(/SOL/);
    const h = await honest('build-usdc-jup-v1');
    const x = await effectsExpect(h.input);
    for (const p of SHARED_ROUTE_PROGRAMS) expect(x.ammPrograms.has(p), p).toBe(false);
    expect(x.ammPrograms.has(LOADER)).toBe(false);
  });
});
