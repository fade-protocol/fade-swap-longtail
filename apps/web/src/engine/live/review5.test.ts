// Route rent tolerant of rent changes (30 November 2026, on top of 4f0bc04): an account the route
// makes counts for what the buyer adds once it is at least rent-exempt by the sysvar read, never at
// an exact amount, and the 0.01 SOL cap is the bound; a sysvar in an unknown layout drops the
// "at least" check, not the swap.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AccountRole, address, generateKeyPairSigner, getAddressDecoder, getAddressEncoder, getBase64Decoder, type Address } from '@solana/kit';
import { TOKEN_PROGRAM, selfIntegratedAddresses } from '@swapback/fade';
import { compose } from '../compose';
import { findAta } from '../fade/state';
import { MAX_ROUTE_RENT_LAMPORTS, RENT_SYSVAR, checkEffects, decodeRent, rentExempt, type AccountState, type EffectsExpect, type Rent } from './effects';
import { JUPITER_PROGRAM, readJupiterSwap } from './jupiterCheck';
import { JUPITER_AMMS } from './jupiterPrograms';
import { preflight, type PreflightRpc } from './preflight';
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
const none: AccountState = { exists: false, owner: null, lamports: 0n, data: new Uint8Array() };

/** A fake RPC: `programs` are executable; `missing` are answered null in every read. */
const fakeRpc = (before: Map<Address, AccountState>, after: Map<Address, AccountState>, programs: ReadonlySet<string>, missing: ReadonlySet<string> = new Set(), rentState: AccountState = RENT_STATE) => {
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

const PUMPSWAP_ACCUMULATOR = addr(77);
const r120 = BigInt(MAINNET_MINIMUM_BALANCE['120']);
const LEGACY = { lamportsPerByteYear: 3_480n, exemptionThreshold: 2 };

/** One or more accounts a route makes, and the buyer's SOL falling by what they hold plus the fee. */
const routeWorld = (made: { pre: AccountState; post: AccountState }[], rent: Rent | null = MAINNET_RENT) => {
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
  };
  const spent = made.reduce((t, m) => t + m.post.lamports - (m.pre.exists ? m.pre.lamports : 0n), 0n);
  const addresses = [buyer, addr(4), ...made.map((_, i) => addr(100 + i))];
  return checkEffects(
    addresses,
    [plain(1_000_000_000n), tokenAccount(USDC, buyer, 0n), ...made.map((m) => m.pre)],
    [plain(1_000_000_000n - 5_000n - spent), tokenAccount(USDC, buyer, 0n), ...made.map((m) => m.post)],
    x,
  );
};

describe('route rent: at least rent-exempt, never exact', () => {
  it('an account funded 1 lamport above its rent passes', () => {
    expect(routeWorld([{ pre: none, post: plain(r120 + 1n, PUMPSWAP, 120) }])).toBeNull();
  });

  it('an account below its rent is refused', () => {
    expect(routeWorld([{ pre: none, post: plain(r120 - 1n, PUMPSWAP, 120) }])).toMatch(/SOL/);
  });

  it('accounts at the old and at the current mainnet terms both pass', () => {
    expect(routeWorld([{ pre: none, post: plain(r120, PUMPSWAP, 120) }])).toBeNull();
    expect(routeWorld([{ pre: none, post: plain(rentExempt(120, LEGACY), PUMPSWAP, 120) }])).toBeNull();
    // and with the old terms read, an account at today's lower rent is below them
    expect(routeWorld([{ pre: none, post: plain(r120, PUMPSWAP, 120) }], LEGACY)).toMatch(/SOL/);
  });

  it('a pre-funded account counts for what the buyer adds, above its rent too', () => {
    expect(routeWorld([{ pre: plain(1n), post: plain(r120 + 5n, PUMPSWAP, 120) }])).toBeNull();
  });

  it('the total above the 0.01 SOL cap is refused', () => {
    const at = (lamports: bigint) => ({ pre: none, post: plain(lamports, PUMPSWAP, 120) });
    expect(MAX_ROUTE_RENT_LAMPORTS).toBe(10_000_000n);
    expect(routeWorld([at(5_000_000n), at(5_000_000n)])).toBeNull();
    expect(routeWorld([at(5_000_000n), at(5_000_001n)])).toMatch(/SOL/);
    expect(routeWorld([at(10_000_001n)])).toMatch(/SOL/);
    // and still only listed AMMs, never the buyer
    expect(routeWorld([{ pre: none, post: plain(r120, ATTACKER_OWNER, 120) }])).toMatch(/SOL/);
  });

  it('a Rent sysvar in an unknown layout reads as unknown terms: only the cap bounds what counts', () => {
    const future = new Uint8Array(40).fill(1);
    expect(decodeRent(future)).toBeNull();
    expect(decodeRent(RENT_STATE.data)).toEqual(MAINNET_RENT);
    expect(routeWorld([{ pre: none, post: plain(r120 - 1n, PUMPSWAP, 120) }], null)).toBeNull();
    expect(routeWorld([{ pre: none, post: plain(10_000_001n, PUMPSWAP, 120) }], null)).toMatch(/SOL/);
  });

  it('an honest PumpSwap buy passes the preflight with a Rent sysvar in an unknown layout', async () => {
    const h = await honest('build-usdc-wojak-pumpswap-v1', (after) => {
      after.set(PUMPSWAP_ACCUMULATOR, plain(r120, PUMPSWAP, 120));
    });
    const composed = {
      ...h.c,
      instructions: h.c.instructions.map((x) =>
        x.programAddress === JUPITER_PROGRAM ? { ...x, accounts: [...x.accounts!, { address: PUMPSWAP_ACCUMULATOR, role: AccountRole.WRITABLE }] } : x,
      ),
    };
    const future: AccountState = { ...RENT_STATE, data: new Uint8Array(40).fill(1) };
    const r = await preflight(fakeRpc(h.before, h.after, new Set(RECORDED_PROGRAMS), new Set(), future).rpc, { ...h.input, composed });
    expect(r).toMatchObject({ ok: true });
    if (r.ok) expect(r.expect.rent).toBeNull();
    // and with today's sysvar too
    expect(await preflight(fakeRpc(h.before, h.after, new Set(RECORDED_PROGRAMS)).rpc, { ...h.input, composed })).toMatchObject({ ok: true });
  });
});

const ATTACKER_OWNER = address('7aDTsspkQNGKmrexAN7FLx9oxU3iPczSSvHNggyuqYkR');
