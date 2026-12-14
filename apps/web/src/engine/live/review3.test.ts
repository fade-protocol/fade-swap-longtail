// The third funds review of the live engine (30 November 2026): one regression per confirmed
// finding, each failing on 1183e00.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AccountRole, address, generateKeyPairSigner, getAddressDecoder, getAddressEncoder, getBase64Decoder, type Address } from '@solana/kit';
import { TOKEN_PROGRAM, selfIntegratedAddresses } from '@swapback/fade';
import { compose } from '../compose';
import { findAta } from '../fade/state';
import { verifyComposed } from '../verify';
import { checkEffects, rentExempt, type AccountState, type EffectsExpect, RENT_SYSVAR } from './effects';
import { JUPITER_PROGRAM, readJupiterSwap } from './jupiterCheck';
import { JUPITER_AMMS } from './jupiterPrograms';
import { preflight, type PreflightRpc } from './preflight';
import { PROGRAM, SOL, USDC, recorded, scenario, MAINNET_RENT, RENT_STATE } from './testing';

const enc = getAddressEncoder();
const SYSTEM = address('11111111111111111111111111111111');
const PUMPSWAP = address('pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA');
const WHIRLPOOL = address('whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc');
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
const amountOf = (s: AccountState) => new DataView(s.data.buffer).getBigUint64(64, true);

/** A fake RPC whose reads report `programs` as executable, in full reads and flag reads alike. */
const fakeRpc = (before: Map<Address, AccountState>, after: Map<Address, AccountState>, programs: ReadonlySet<string>) => {
  const b64 = getBase64Decoder();
  const encoded = (a: Address, s: AccountState | undefined) =>
    s?.exists ? { data: [b64.decode(s.data), 'base64'] as const, owner: s.owner!, lamports: s.lamports, executable: programs.has(a), rentEpoch: 0n, space: BigInt(s.data.length) } : null;
  return {
    getMultipleAccounts: (addresses: Address[], cfg?: { dataSlice?: unknown }) => ({
      send: async () => ({
        context: { slot: 1n },
        value: addresses.map((a) =>
          cfg?.dataSlice ? { data: ['', 'base64'], owner: SYSTEM, lamports: 1n, executable: programs.has(a), rentEpoch: 0n, space: 0n } : encoded(a, a === RENT_SYSVAR ? RENT_STATE : before.get(a)),
        ),
      }),
    }),
    simulateTransaction: (_w: string, cfg: { accounts: { addresses: Address[] } }) => ({
      send: async () => ({ context: { slot: 1n }, value: { err: null, unitsConsumed: 300_000n, logs: [], accounts: cfg.accounts.addresses.map((a) => encoded(a, after.get(a))) } }),
    }),
  } as unknown as PreflightRpc;
};

/**
 * A recorded USDC-in build (output not SOL) composed for a fresh buyer, with an honest state before
 * and after: the buyer pays the fee and the rent of every account created; `extraAfter` adds
 * accounts and returns lamports he loses beyond that.
 */
const honest = async (name: string, extraAfter: (m: Map<Address, AccountState>, buyer: Address) => bigint = () => 0n) => {
  const buyer = (await generateKeyPairSigner()).address;
  const s = await scenario(name, buyer);
  const c = await compose(s.input);
  const jup = readJupiterSwap(new Uint8Array(s.build.swap.data!))!;
  const body = recorded(name);
  const outputMint = address(body.outputMint);
  const { integrator, entry } = await selfIntegratedAddresses(buyer, 0n, PROGRAM);
  const before = new Map<Address, AccountState>([
    [buyer, plain(10_000_000_000n)],
    [s.buyerUsdc, tokenAccount(USDC, buyer, 1_000_000_000n)],
  ]);
  const after = new Map(before);
  after.set(s.buyerUsdc, tokenAccount(USDC, buyer, 1_000_000_000n - jup.amountIn - s.input.cost));
  if (outputMint !== SOL) after.set(await findAta(buyer, outputMint), tokenAccount(outputMint, buyer, jup.minOut));
  for (const a of [integrator, entry]) after.set(a, plain(2_000_000n, PROGRAM, 100));
  const extra = extraAfter(after, buyer);
  const rentPaid = [...after].filter(([a]) => !before.has(a)).reduce((t, [, st]) => t + st.lamports, 0n);
  after.set(buyer, plain(10_000_000_000n - 5_000n - rentPaid - extra));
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

describe('finding 0 (and 2): a program handed to the route as a writable account', () => {
  // a listed AMM in a writable slot passes since the mainnet fork run (3 December 2026): Meteora
  // DLMM's real builds name DLMM's own id writable for an absent optional account (fork.test.ts B3)
  for (const [label, program, refused] of [
    ['an unknown program', addr(42), true],
    ['a listed AMM', WHIRLPOOL, false],
  ] as const)
    it(`${refused ? 'refuses' : 'passes'} ${label} passed writable`, async () => {
      const h = await honest('build-usdc-jup-v1');
      const at = h.c.instructions.findIndex((i) => i.programAddress === JUPITER_PROGRAM);
      const instructions = h.c.instructions.map((x, j) => (j === at ? { ...x, accounts: [...x.accounts!, { address: program, role: AccountRole.WRITABLE }] } : x));
      // the program exists and keeps its lamports: the effects check alone does not see it
      h.before.set(program, plain(1_141_440n, address('BPFLoaderUpgradeab1e11111111111111111111111'), 36));
      h.after.set(program, h.before.get(program)!);
      const rpc = fakeRpc(h.before, h.after, new Set([...RECORDED_PROGRAMS, program]));
      const pf = await preflight(rpc, { ...h.input, composed: { ...h.c, instructions } });
      if (refused) expect(pf).toMatchObject({ ok: false, reason: expect.stringMatching(/does not know as a writable account/) });
      else expect(pf.ok ? null : pf.reason).toBeNull();
      // the same composition without it passes
      const clean = await preflight(fakeRpc(h.before, h.after, new Set([...RECORDED_PROGRAMS, program])), h.input);
      expect(clean.ok ? null : clean.reason).toBeNull();
    });
});

describe('finding 1: PumpSwap and Raydium CLMM routes (recorded through Jupiter’s dexes filter)', () => {
  for (const name of ['build-usdc-wojak-pumpswap-v1', 'build-wojak-usdc-pumpswap-v1', 'build-usdc-sol-clmm-v1'])
    it(`${name} composes and verifies`, async () => {
      const buyer = (await generateKeyPairSigner()).address;
      const s = await scenario(name, buyer);
      expect(await verifyComposed(buyer, (await compose(s.input)).instructions, s.expected)).toEqual({ ok: true });
    });

  it('a PumpSwap buy whose user_volume_accumulator is created at the buyer’s cost passes the preflight', async () => {
    const pda = addr(77);
    const rent = rentExempt(120, MAINNET_RENT);
    const h = await honest('build-usdc-wojak-pumpswap-v1', (m) => {
      m.set(pda, plain(rent, PUMPSWAP, 120));
      return 0n;
    });
    // the accumulator is one of the route's writable accounts
    const at = h.c.instructions.findIndex((i) => i.programAddress === JUPITER_PROGRAM);
    const instructions = h.c.instructions.map((x, j) => (j === at ? { ...x, accounts: [...x.accounts!, { address: pda, role: AccountRole.WRITABLE }] } : x));
    const composed = { ...h.c, instructions };
    expect(await preflight(fakeRpc(h.before, h.after, new Set(RECORDED_PROGRAMS)), { ...h.input, composed })).toMatchObject({ ok: true });
    // the same SOL fall with no account to explain it is refused
    const leak = await honest('build-usdc-wojak-pumpswap-v1', () => rent);
    expect(await preflight(fakeRpc(leak.before, leak.after, new Set(RECORDED_PROGRAMS)), leak.input)).toMatchObject({ ok: false, reason: expect.stringMatching(/SOL/) });
  });
});

describe('finding 3: route rent counts only accounts the transaction creates', () => {
  it('refuses a pool account that already existed at exactly its rent, with the same fall in the buyer’s SOL', () => {
    const buyer = addr(1);
    const pool = addr(5);
    const rent = rentExempt(300, MAINNET_RENT);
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
    const addresses = [buyer, addr(4), pool];
    // (rewritten in round 6) the pool gains exactly what the buyer loses beyond the fee: an existing
    // AMM account is not route rent, whatever it gains
    const gain = 1_000_000n;
    const pre = [plain(1_000_000_000n), tokenAccount(USDC, buyer, 0n), plain(rent, PUMPSWAP, 300)];
    const grown = [plain(1_000_000_000n - 5_000n - gain), tokenAccount(USDC, buyer, 0n), plain(rent + gain, PUMPSWAP, 300)];
    expect(checkEffects(addresses, pre, grown, x)).toMatch(/SOL/);
    // the same for an existing AMM-owned account with no data, and a System-owned one with data (a nonce's 80 bytes)
    const r0 = rentExempt(0, MAINNET_RENT);
    expect(checkEffects(addresses, [pre[0], pre[1], plain(r0, PUMPSWAP, 0)], [grown[0], grown[1], plain(r0 + gain, PUMPSWAP, 0)], x)).toMatch(/SOL/);
    const r80 = rentExempt(80, MAINNET_RENT);
    expect(checkEffects(addresses, [pre[0], pre[1], plain(r80, SYSTEM, 80)], [grown[0], grown[1], plain(r80 + gain, SYSTEM, 80)], x)).toMatch(/SOL/);
    expect(checkEffects(addresses, [pre[0], pre[1], plain(r80, SYSTEM, 80)], [grown[0], grown[1], plain(r80 + gain, PUMPSWAP, 80)], x)).not.toBeNull();
    // the account created by the transaction at its rent is allowed
    const created = [plain(1_000_000_000n - 5_000n - rent), tokenAccount(USDC, buyer, 0n), plain(rent, PUMPSWAP, 300)];
    // and the same account created by the transaction is allowed
    const fresh = [pre[0], pre[1], { exists: false, owner: null, lamports: 0n, data: new Uint8Array() }];
    expect(checkEffects(addresses, fresh, created, x)).toBeNull();
    expect(amountOf(created[1])).toBe(0n);
  });
});
