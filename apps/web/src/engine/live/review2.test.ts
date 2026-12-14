// The second funds review of the live engine (30 November 2026): one regression per confirmed
// finding, each failing on e7d9003.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  AccountRole,
  address,
  generateKeyPairSigner,
  getAddressDecoder,
  getAddressEncoder,
  getBase64Decoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Address,
  type Instruction,
} from '@solana/kit';
import { TOKEN_PROGRAM, isOpenEntry, selfIntegratedAddresses } from '@swapback/fade';
import { compose, createAtaIdempotent } from '../compose';
import { findAta } from '../fade/state';
import { verifyComposed } from '../verify';
import { ApiError, parseBuild } from './api';
import { MAX_ROUTE_RENT_LAMPORTS, checkEffects, rentExempt, type AccountState, type EffectsExpect, RENT_SYSVAR } from './effects';
import { JUPITER_PROGRAM, readJupiterSwap } from './jupiterCheck';
import { JUPITER_AMMS, ROUTE_PROGRAMS } from './jupiterPrograms';
import { preflight, unknownRouteProgram, type PreflightRpc } from './preflight';
import { PROGRAM, SOL, USDC, forBuyer, recorded, scenario, workerBuild, type Scenario, MAINNET_RENT, RENT_STATE } from './testing';

const enc = getAddressEncoder();
const USDT = address('Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB');
const JUP_MINT = address('JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN');
const ATTACKER = address('7aDTsspkQNGKmrexAN7FLx9oxU3iPczSSvHNggyuqYkR');
const STAKE = address('Stake11111111111111111111111111111111111111');
const SYSTEM = address('11111111111111111111111111111111');
const TOKEN_2022 = address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
const addr = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));

const tokenAccount = (mint: Address, owner: Address, amount: bigint, o: { delegate?: Address; delegated?: bigint; lamports?: bigint } = {}): AccountState => {
  const d = new Uint8Array(165);
  const v = new DataView(d.buffer);
  d.set(enc.encode(mint), 0);
  d.set(enc.encode(owner), 32);
  v.setBigUint64(64, amount, true);
  if (o.delegate) {
    v.setUint32(72, 1, true);
    d.set(enc.encode(o.delegate), 76);
    v.setBigUint64(121, o.delegated ?? 0n, true);
  }
  d[108] = 1;
  return { exists: true, owner: TOKEN_PROGRAM, lamports: o.lamports ?? 2_039_280n, data: d };
};
const plain = (lamports: bigint, owner: Address = SYSTEM, size = 0): AccountState => ({ exists: true, owner, lamports, data: new Uint8Array(size) });
const none: AccountState = { exists: false, owner: null, lamports: 0n, data: new Uint8Array() };

/** USDC in, 100 USDC for at least 290 JUP units, entry 1 USDC; his USDT account, a stake account of his and an attacker are writable. */
const world = async () => {
  const buyer = addr(1);
  const usdc = await findAta(buyer, USDC);
  const jup = await findAta(buyer, JUP_MINT);
  const usdt = await findAta(buyer, USDT);
  const stake = addr(7);
  const entry = addr(9);
  const addresses = [buyer, usdc, jup, usdt, stake, entry, ATTACKER];
  const pre = [plain(1_000_000_000n), tokenAccount(USDC, buyer, 500_000_000n, { delegate: addr(3), delegated: 1n }), none, tokenAccount(USDT, buyer, 0n), plain(50_000_000_000n, STAKE, 200), none, plain(1n)];
  const post = [
    plain(1_000_000_000n - 5_000n - 2_039_280n - 3_000_000n),
    tokenAccount(USDC, buyer, 399_000_000n, { delegate: addr(3), delegated: 1n }),
    tokenAccount(JUP_MINT, buyer, 300_000_000n),
    tokenAccount(USDT, buyer, 0n),
    plain(50_000_000_000n, STAKE, 200),
    plain(3_000_000n, PROGRAM),
    plain(1n),
  ];
  const x: EffectsExpect = {
    buyer,
    buyerUsdc: usdc,
    wsol: await findAta(buyer, SOL),
    source: usdc,
    destination: jup,
    inputIsSol: false,
    outputIsSol: false,
    leg: 'usdcIn',
    amountIn: 100_000_000n,
    minOut: 290_000_000n,
    cost: 1_000_000n,
    maxFeeLamports: 5_000n,
    rentAccounts: new Set([jup, entry]),
    fadeAccounts: new Set([entry]),
    ammPrograms: new Set(Object.keys(JUPITER_AMMS)),
    rent: MAINNET_RENT,
  };
  return { addresses, pre, post, x, buyer, usdc, usdt, stake };
};

describe('finding 0: the effects check’s blind spots (the reviewer’s three probes)', () => {
  it('the honest world passes', async () => {
    const w = await world();
    expect(checkEffects(w.addresses, w.pre, w.post, w.x)).toBeNull();
  });

  it('refuses the buyer’s empty USDT account closed, its rent sent to someone else', async () => {
    const w = await world();
    w.post[3] = none;
    w.post[6] = plain(1n + 2_039_280n);
    expect(checkEffects(w.addresses, w.pre, w.post, w.x)).toMatch(/closes one of the buyer’s token accounts/);
  });

  it('refuses a larger allowance for the delegate already set on his USDC', async () => {
    const w = await world();
    w.post[1] = tokenAccount(USDC, w.buyer, 399_000_000n, { delegate: addr(3), delegated: 0xffff_ffff_ffff_ffffn });
    expect(checkEffects(w.addresses, w.pre, w.post, w.x)).toMatch(/delegate/);
  });

  it('refuses a stake account (or any account that holds no token) whose lamports fall', async () => {
    const w = await world();
    w.post[4] = plain(0n, STAKE, 200);
    w.post[6] = plain(1n + 50_000_000_000n);
    expect(checkEffects(w.addresses, w.pre, w.post, w.x)).toMatch(/holds no token/);
  });

  it('refuses the Stake program among a route’s accounts, and any program outside the published lists', async () => {
    const buyer = (await generateKeyPairSigner()).address;
    const s = await scenario('build-sol-usdc-v1', buyer);
    const ixs = [...(await compose(s.input)).instructions];
    const at = ixs.findIndex((i) => i.programAddress === JUPITER_PROGRAM);
    const withStake = ixs.map((x, j) => (j === at ? { ...x, accounts: [...x.accounts!, { address: STAKE, role: AccountRole.READONLY }] } : x));
    expect(await verifyComposed(buyer, withStake, s.expected)).toMatchObject({ ok: false, reason: expect.stringMatching(/program no swap needs/) });
    expect(unknownRouteProgram([STAKE, TOKEN_2022, ATTACKER], [true, true, true])).toBe(STAKE);
    expect(unknownRouteProgram([ATTACKER], [false])).toBeNull();
  });

  it('allows every program the recorded routes invoke (read on mainnet), Token-2022 aside', () => {
    const { executable } = JSON.parse(readFileSync(new URL('./fixtures/route-programs.json', import.meta.url), 'utf8')) as { executable: string[] };
    for (const p of executable) expect(ROUTE_PROGRAMS.has(p), p).toBe(p !== TOKEN_2022);
    for (const p of [STAKE, TOKEN_2022, address('BPFLoaderUpgradeab1e11111111111111111111111')]) expect(ROUTE_PROGRAMS.has(p)).toBe(false);
  });
});

describe('finding 1: rent for an AMM’s own per-user account', () => {
  const amm = address('pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA');
  const withAccount = async (state: AccountState, lamports: bigint) => {
    const w = await world();
    const pda = addr(11);
    return checkEffects([...w.addresses, pda], [...w.pre, none], [...w.post.slice(0, 0), plain(w.post[0].lamports - lamports), ...w.post.slice(1), state], w.x);
  };

  it('allows a new account owned by a listed AMM holding exactly its rent (PumpSwap’s user_volume_accumulator)', async () => {
    expect(JUPITER_AMMS[amm]).toBeDefined();
    const rent = rentExempt(120, MAINNET_RENT);
    expect(await withAccount(plain(rent, amm, 120), rent)).toBeNull();
  });

  it('refuses it when the account holds less than its rent, its owner is not a listed AMM, or the budget is exceeded', async () => {
    const rent = rentExempt(120, MAINNET_RENT);
    // above the rent is allowed since the rule stopped asking an exact amount (review5.test.ts)
    expect(await withAccount(plain(rent + 1n, amm, 120), rent + 1n)).toBeNull();
    expect(await withAccount(plain(rent - 1n, amm, 120), rent - 1n)).not.toBeNull();
    expect(await withAccount(plain(rent, ATTACKER, 120), rent)).not.toBeNull();
    const big = 10_000_000;
    expect(rentExempt(big, MAINNET_RENT)).toBeGreaterThan(MAX_ROUTE_RENT_LAMPORTS);
    expect(await withAccount(plain(rentExempt(big, MAINNET_RENT), amm, big), rentExempt(big, MAINNET_RENT))).not.toBeNull();
  });
});

describe('finding 2: the engine’s preflight wiring on recorded builds', () => {
  /** A fake RPC: the state before, and the simulation's state after built by `after` from it. */
  const fakeRpc = (before: Map<Address, AccountState>, after: (b: Map<Address, AccountState>) => Map<Address, AccountState>, executables: ReadonlySet<string>) => {
    const b64 = getBase64Decoder();
    const encoded = (s: AccountState | undefined) =>
      s?.exists ? { data: [b64.decode(s.data), 'base64'] as const, owner: s.owner!, lamports: s.lamports, executable: false, rentEpoch: 0n, space: BigInt(s.data.length) } : null;
    const seen: { reads: Address[][]; simulated: Address[] } = { reads: [], simulated: [] };
    const rpc = {
      getMultipleAccounts: (addresses: Address[], cfg?: { dataSlice?: unknown }) => ({
        send: async () => {
          seen.reads.push(addresses);
          if (cfg?.dataSlice) return { context: { slot: 1n }, value: addresses.map((a) => ({ data: ['', 'base64'], owner: SYSTEM, lamports: 1n, executable: executables.has(a), rentEpoch: 0n, space: 0n })) };
          return { context: { slot: 1n }, value: addresses.map((a) => encoded(a === RENT_SYSVAR ? RENT_STATE : before.get(a))) };
        },
      }),
      simulateTransaction: (_wire: string, cfg: { accounts: { addresses: Address[] } }) => ({
        send: async () => {
          seen.simulated = cfg.accounts.addresses;
          const post = after(before);
          return { context: { slot: 1n }, value: { err: null, unitsConsumed: 300_000n, logs: [], accounts: cfg.accounts.addresses.map((a) => encoded(post.get(a))) } };
        },
      }),
    } as unknown as PreflightRpc;
    return { rpc, seen };
  };
  const { executable } = JSON.parse(readFileSync(new URL('./fixtures/route-programs.json', import.meta.url), 'utf8')) as { executable: string[] };
  const programs = new Set(executable);

  const honest = async (name: string) => {
    const buyer = (await generateKeyPairSigner()).address;
    const s: Scenario = await scenario(name, buyer);
    const c = await compose(s.input);
    const jup = readJupiterSwap(new Uint8Array(s.build.swap.data!))!;
    const out = s.input.leg === 'usdcIn' ? s.build.swap.accounts![2].address : s.buyerUsdc;
    const mint = address(recorded(name).outputMint);
    const { integrator, entry } = await selfIntegratedAddresses(buyer, 0n, PROGRAM);
    const before = new Map<Address, AccountState>([
      [buyer, plain(10_000_000_000n)],
      [s.buyerUsdc, tokenAccount(USDC, buyer, s.input.leg === 'usdcIn' ? 1_000_000_000n : 0n)],
    ]);
    if (s.input.leg === 'usdcOut') before.set(await findAta(buyer, address(recorded(name).inputMint)), tokenAccount(address(recorded(name).inputMint), buyer, jup.amountIn));
    const created = [integrator, entry];
    const after = (b: Map<Address, AccountState>) => {
      const m = new Map(b);
      const usdcBefore = tokenAccountAmount(b.get(s.buyerUsdc)!);
      if (s.input.leg === 'usdcIn') {
        m.set(s.buyerUsdc, tokenAccount(USDC, buyer, usdcBefore - jup.amountIn - s.input.cost));
        if (mint !== SOL) m.set(out, tokenAccount(mint, buyer, jup.minOut));
      } else {
        m.set(s.buyerUsdc, tokenAccount(USDC, buyer, usdcBefore + jup.minOut - s.input.cost));
        m.set(c.instructions.find((i) => i.programAddress === JUPITER_PROGRAM)!.accounts![1].address, tokenAccount(address(recorded(name).inputMint), buyer, 0n));
      }
      for (const a of created) m.set(a, plain(2_000_000n, PROGRAM, 100));
      const solGain = mint === SOL ? jup.minOut : 0n;
      const solSpent = (recorded(name).inputMint === SOL ? jup.amountIn : 0n) + 5_000n + 4_000_000n;
      m.set(buyer, plain(10_000_000_000n - solSpent + solGain));
      return m;
    };
    return { buyer, s, c, jup, before, after, integrator, entry, out };
  };
  const input = (h: Awaited<ReturnType<typeof honest>>, name: string) => ({
    buyer: h.buyer,
    program: PROGRAM,
    usdcMint: USDC,
    buyerUsdc: h.s.buyerUsdc,
    composed: h.c,
    leg: h.s.input.leg as 'usdcIn' | 'usdcOut',
    inputMint: address(recorded(name).inputMint),
    outputMint: address(recorded(name).outputMint),
    intermediates: h.s.build.routeMints.filter((m) => m !== recorded(name).inputMint && m !== recorded(name).outputMint),
    amountIn: h.jup.amountIn,
    minOut: h.jup.minOut,
    cost: h.s.input.cost,
  });

  for (const name of ['build-usdc-jup-v1', 'build-jup-usdc-v1', 'build-usdc-sol-v0'])
    it(`accepts the honest outcome of ${name} and refuses each probe on it`, async () => {
      const h = await honest(name);
      const ok = fakeRpc(h.before, h.after, programs);
      const r = await preflight(ok.rpc, input(h, name));
      expect(r).toMatchObject({ ok: true });
      if (!r.ok) return;
      // the read set is the compiled message's writable set, lookup tables included
      const msg = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(h.c.wire).messageBytes) as unknown as {
        header: { numSignerAccounts: number; numReadonlySignerAccounts: number; numReadonlyNonSignerAccounts: number };
        staticAccounts: Address[];
        addressTableLookups?: { lookupTableAddress: Address; writableIndexes: number[] }[];
      };
      const hd = msg.header;
      const statics = msg.staticAccounts.filter(
        (_, i) => (i < hd.numSignerAccounts && i < hd.numSignerAccounts - hd.numReadonlySignerAccounts) || (i >= hd.numSignerAccounts && i < msg.staticAccounts.length - hd.numReadonlyNonSignerAccounts),
      );
      const looked = (msg.addressTableLookups ?? []).flatMap((l) => l.writableIndexes.map((k) => h.s.input.lookupTables![l.lookupTableAddress][k]));
      expect(new Set(r.writable)).toEqual(new Set([...statics, ...looked]));
      expect(ok.seen.simulated).toEqual(r.writable);
      // the expectations: the entry's accounts pay rent, the buyer's USDC is not one of Fade's
      expect(r.expect.rentAccounts.has(h.integrator) && r.expect.rentAccounts.has(h.entry)).toBe(true);
      expect(r.expect.fadeAccounts.has(h.s.buyerUsdc)).toBe(false);
      expect(r.expect.destination).toBe(name.endsWith('usdc-v1') ? h.s.buyerUsdc : await findAta(h.buyer, address(recorded(name).outputMint)));

      // probes: an extra USDT debit, his USDC account closed, a raised allowance, an unknown program
      const usdt = await findAta(h.buyer, USDT);
      const probes: ((m: Map<Address, AccountState>) => void)[] = [
        (m) => m.set(h.s.buyerUsdc, tokenAccount(USDC, h.buyer, tokenAccountAmount(m.get(h.s.buyerUsdc)!) - 1n)),
        (m) => m.set(h.s.buyerUsdc, none),
        (m) => m.set(h.s.buyerUsdc, tokenAccount(USDC, h.buyer, tokenAccountAmount(m.get(h.s.buyerUsdc)!), { delegate: ATTACKER, delegated: 1n })),
        (m) => m.set(h.buyer, plain(m.get(h.buyer)!.lamports - 10_000_000n)),
      ];
      if (r.writable.includes(usdt)) {
        h.before.set(usdt, tokenAccount(USDT, h.buyer, 5_000_000n));
        probes.push((m) => m.set(usdt, tokenAccount(USDT, h.buyer, 0n)));
      }
      for (const probe of probes) {
        const bad = fakeRpc(h.before, (b) => {
          const m = h.after(b);
          probe(m);
          return m;
        }, programs);
        expect((await preflight(bad.rpc, input(h, name))).ok).toBe(false);
      }
      const unknown = fakeRpc(h.before, h.after, new Set([...programs, ...(h.c.instructions.find((i) => i.programAddress === JUPITER_PROGRAM)!.accounts ?? []).map((a) => a.address)]));
      // every route account reported executable: the non-program ones are outside the lists
      expect(await preflight(unknown.rpc, input(h, name))).toMatchObject({ ok: false, reason: expect.stringMatching(/does not know/) });
    });
});

const tokenAccountAmount = (s: AccountState) => new DataView(s.data.buffer).getBigUint64(64, true);

describe('finding 3: the signer flag on route accounts is hygiene, not a protection', () => {
  it('the buyer named again without the flag passes the static check: what protects him is the effects check', async () => {
    const buyer = (await generateKeyPairSigner()).address;
    const s = await scenario('build-usdc-sol-v1', buyer);
    const ixs = [...(await compose(s.input)).instructions];
    const at = ixs.findIndex((i) => i.programAddress === JUPITER_PROGRAM);
    const again = ixs.map((x, j) => (j === at ? { ...x, accounts: [...x.accounts!, { address: buyer, role: AccountRole.READONLY }] } : x));
    expect(await verifyComposed(buyer, again, s.expected)).toEqual({ ok: true });
  });
});

describe('finding 4: intermediates come from the route plan', () => {
  const ask = (body: ReturnType<typeof recorded>) => ({
    inputMint: address(body.inputMint),
    outputMint: address(body.outputMint),
    amount: BigInt(body.inAmount),
    slippageBps: body.slippageBps,
    maxAccounts: 40,
    transactionVersion: body.transactionVersion,
  });

  it('reads the route plan’s mints, and refuses one that does not join the sides or passes through too many tokens', async () => {
    const body = recorded('build-usdc-jup-v1');
    expect(new Set(parseBuild(workerBuild(body), ask(body)).routeMints)).toEqual(new Set([USDC, USDT, SOL, JUP_MINT]));
    const w = workerBuild(body);
    const steps = w.build.routePlan;
    expect(() => parseBuild({ ...w, build: { ...w.build, routePlan: steps.slice(0, 1) } }, ask(body))).toThrow(ApiError);
    const many = [...steps, { label: 'x', inputMint: JUP_MINT, outputMint: addr(4) }];
    expect(() => parseBuild({ ...w, build: { ...w.build, routePlan: many } }, ask(body))).toThrow(ApiError);
  });

  it('allows the intermediates the plan names, and no longer a USDT account on a route that never uses USDT', async () => {
    const buyer = (await generateKeyPairSigner()).address;
    const jup = await scenario('build-usdc-jup-v1', buyer);
    expect((await verifyComposed(buyer, (await compose(jup.input)).instructions, jup.expected)).ok).toBe(true);
    const direct = await scenario('build-usdc-sol-v1', buyer);
    const ixs = (await compose(direct.input)).instructions;
    const usdt = createAtaIdempotent(buyer, await findAta(buyer, USDT), buyer, USDT);
    expect(await verifyComposed(buyer, [usdt, ...ixs], direct.expected)).toMatchObject({ ok: false, reason: expect.stringMatching(/does not use/) });
  });

  it('a route through another intermediate (an LST) is accepted when its plan names it', async () => {
    const buyer = (await generateKeyPairSigner()).address;
    const lst = address('J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn');
    const body = await forBuyer(recorded('build-usdc-sol-v1'), buyer);
    const w = workerBuild(body);
    const b = parseBuild({ ...w, build: { ...w.build, routePlan: [{ label: 'a', inputMint: USDC, outputMint: lst }, { label: 'b', inputMint: lst, outputMint: SOL }] } }, ask(body));
    expect(b.routeMints).toContain(lst);
    const s = await scenario('build-usdc-sol-v1', buyer);
    const { jupiterSide } = await import('./jupiterCheck');
    const side = jupiterSide({ ...s.build, routeMints: b.routeMints }, { leg: 'usdcIn', inputMint: USDC, outputMint: SOL, amountIn: 100_000_000n, shownMinOut: 0n, usdcMint: USDC });
    expect(side.ataMints).toContain(lst);
    const ixs: Instruction[] = [...(await compose(s.input)).instructions];
    expect(ixs.some((i) => isOpenEntry(i, PROGRAM))).toBe(true);
  });
});
