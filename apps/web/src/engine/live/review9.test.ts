// Rounds 9 and 10 of the funds review (30 November 2026): input an order book leaves with T (refused),
// the sweep amount signed, the destination pin on every recorded layout, the one funding transfer.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  AccountRole,
  address,
  generateKeyPairSigner,
  getAddressEncoder,
  getBase64Decoder,
  getTransactionDecoder,
  getTransactionEncoder,
  partiallySignTransaction,
  decompileTransactionMessage,
  getCompiledTransactionMessageDecoder,
  type Address,
  type Instruction,
} from '@solana/kit';
import { TOKEN_PROGRAM, selfIntegratedAddresses } from '@swapback/fade';
import { compose } from '../compose';
import { findAta } from '../fade/state';
import { verifyComposed, verifyWalletFirst, type WalletChecked } from '../verify';
import { RENT_SYSVAR, type AccountState } from './effects';
import { signAsAuthority } from '../authority';
import { finalAuthorityComposition } from './engine';
import { JUPITER_PROGRAM, readJupiterSwap, systemTransfer } from './jupiterCheck';
import { preflight, type PreflightRpc } from './preflight';
import { KNOWN_MINTS, MAINNET_RENT, PROGRAM, RECORDED_AUTHORITY_BUILDS, RENT_STATE, SOL, USDC, authorityScenario, recorded } from './testing';

const enc = getAddressEncoder();
const SYSTEM = address('11111111111111111111111111111111');
const ATTACKER = address('7aDTsspkQNGKmrexAN7FLx9oxU3iPczSSvHNggyuqYkR');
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




const twoSignatureFee = (c: { config: { priorityFeeLamports?: bigint } | null }) => 2n * 5_000n + (c.config?.priorityFeeLamports ?? 0n);
const keys = async () => ({ buyer: await generateKeyPairSigner(), T: await generateKeyPairSigner() });

/**
 * The probe of a USDC-in recorded authority build through the preflight, as the engine runs it: T's
 * input account and closes passed, `left` units of input left in T's input account (an order book's
 * whole lots), and optionally a T account other than its input holding some.
 */
const probeWorld = async (name: string, left: bigint, strayToken = false) => {
  const k = await keys();
  const b = k.buyer.address;
  const T = k.T.address;
  const s = await authorityScenario(name, b, T, { probe: true });
  names.set(s, name);
  const c = await compose(s.input);
  const plan = s.side.authority!;
  const body = recorded(name);
  const out = address(body.outputMint);
  const jup = readJupiterSwap(new Uint8Array(s.build.swap.data!))!;
  const { integrator, entry } = await selfIntegratedAddresses(b, 0n, PROGRAM);
  const before = new Map<Address, AccountState>([
    [b, plain(10_000_000_000n)],
    [s.buyerUsdc, tokenAccount(USDC, b, 1_000_000_000n)],
  ]);
  const after = new Map(before);
  after.set(s.buyerUsdc, tokenAccount(USDC, b, 1_000_000_000n - jup.amountIn - s.input.cost));
  // T's accounts still open in the probe: its input account holding what the route left
  for (const a of plan.closes) after.set(a, tokenAccount(a === plan.moveIn!.to ? USDC : out, T, a === plan.moveIn!.to ? left : 0n));
  if (strayToken) after.set(plan.closes.find((a) => a !== plan.moveIn!.to)!, tokenAccount(out, T, 3n));
  let buyerSol = 10_000_000_000n - plan.fundLamports - twoSignatureFee(c) - 4_000_000n;
  if (out === SOL) buyerSol += jup.minOut;
  else {
    after.set(s.destination, tokenAccount(out, b, jup.minOut));
    buyerSol -= 2_039_280n;
  }
  for (const a of [integrator, entry]) after.set(a, plain(2_000_000n, PROGRAM, 100));
  const rents = BigInt(plan.closes.length) * 2_039_280n;
  after.set(T, plain(plan.fundLamports - rents));
  after.set(b, plain(buyerSol));
  const r = await preflight(fakeRpc(before, after, new Set(RECORDED_PROGRAMS)).rpc, {
    buyer: b,
    program: PROGRAM,
    usdcMint: USDC,
    buyerUsdc: s.buyerUsdc,
    composed: c,
    leg: 'usdcIn',
    inputMint: USDC,
    outputMint: out,
    intermediates: s.build.routeMints.filter((m) => m !== USDC && m !== out),
    amountIn: jup.amountIn,
    minOut: jup.minOut,
    cost: s.input.cost,
    authority: T,
    authorityFund: plan.fundLamports,
    authorityCloses: plan.closes,
  });
  return { r, s, c, k, plan, rents };
};

describe('0: input an order book leaves with T', () => {
  it('refuses 1 unit left in T’s input account (the book moves before landing: the closes would fail)', async () => {
    for (const name of ['build-usdc-sol-authority-v1', 'build-usdc-bonk-authority-v1']) {
      const { r } = await probeWorld(name, 1n);
      expect(r, name).toMatchObject({ ok: false, reason: expect.stringMatching(/part of the input unspent/) });
    }
  });

  it('refuses input left in another account of T', async () => {
    const { r } = await probeWorld('build-usdc-bonk-authority-v1', 0n, true);
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/part of the input unspent/) });
  });

  it('refuses SOL paid in that comes back unspent to T (its wSOL closed to it with dust)', async () => {
    const { r } = await solInProbe(1n);
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/part of the input unspent/) });
    expect((await solInProbe(0n)).r).toMatchObject({ ok: true });
  });

  it('the honest probe, nothing left with T, passes and sweeps T’s fixed rest', async () => {
    const { r, plan, rents } = await probeWorld('build-usdc-bonk-authority-v1', 0n);
    expect(r).toMatchObject({ ok: true, sweepLamports: plan.fundLamports - rents });
  });
});

/** The SOL-in probe of the recorded SOL to USDC authority build, `dust` lamports of wrapped input back with T. */
const solInProbe = async (dust: bigint) => {
  const k = await keys();
  const b = k.buyer.address;
  const T = k.T.address;
  const name = 'build-sol-usdc-authority-v1';
  const s = await authorityScenario(name, b, T, { probe: true });
  const c = await compose(s.input);
  const plan = s.side.authority!;
  const jup = readJupiterSwap(new Uint8Array(s.build.swap.data!))!;
  const { integrator, entry } = await selfIntegratedAddresses(b, 0n, PROGRAM);
  const before = new Map<Address, AccountState>([[b, plain(10_000_000_000n)]]);
  const after = new Map(before);
  after.set(s.buyerUsdc, tokenAccount(USDC, b, jup.minOut - s.input.cost));
  // T's USDC account (opened by Jupiter) still open in the probe; T's wSOL closed to T by Jupiter
  for (const a of plan.closes) after.set(a, tokenAccount(USDC, T, 0n));
  for (const a of [integrator, entry]) after.set(a, plain(2_000_000n, PROGRAM, 100));
  const rents = BigInt(plan.closes.length) * 2_039_280n;
  after.set(T, plain(plan.fundLamports - jup.amountIn - rents + dust));
  after.set(b, plain(10_000_000_000n - plan.fundLamports - twoSignatureFee(c) - 4_000_000n - 2_039_280n));
  const r = await preflight(fakeRpc(before, after, new Set(RECORDED_PROGRAMS)).rpc, {
    buyer: b,
    program: PROGRAM,
    usdcMint: USDC,
    buyerUsdc: s.buyerUsdc,
    composed: c,
    leg: 'usdcOut',
    inputMint: SOL,
    outputMint: USDC,
    intermediates: s.build.routeMints.filter((m) => m !== SOL && m !== USDC),
    amountIn: jup.amountIn,
    minOut: jup.minOut,
    cost: s.input.cost,
    authority: T,
    authorityFund: plan.fundLamports,
    authorityCloses: plan.closes,
  });
  return { r };
};

const optionsOf = (s: Awaited<ReturnType<typeof authorityScenario>>, k: Awaited<ReturnType<typeof keys>>): Parameters<typeof finalAuthorityComposition>[1] => {
  const body = recorded(nameOf(s));
  return {
    leg: s.input.leg as 'usdcIn' | 'usdcOut',
    buyer: k.buyer.address,
    authority: k.T.address,
    inputMint: address(body.inputMint),
    outputMint: address(body.outputMint),
    amountIn: BigInt(body.inAmount),
    shownMinOut: readJupiterSwap(new Uint8Array(s.build.swap.data!))!.minOut,
    usdcMint: USDC,
    knownMints: KNOWN_MINTS,
    rent: MAINNET_RENT,
  };
};
const names = new Map<unknown, string>();
const nameOf = (s: unknown) => names.get(s)!;

describe('1: the sweep the buyer signs is the measured rest, last', () => {
  it('the final composition sweeps exactly the preflight’s rest after every close, and the signed bytes carry it', async () => {
    // (the shared USDC to JUP build names 63 accounts with T's cleanup: over the limit, the engine's lower maxAccounts retry)
    const name = 'build-usdc-bonk-authority-v1';
    const k = await keys();
    const s = await authorityScenario(name, k.buyer.address, k.T.address, { probe: true });
    names.set(s, name);
    const p = { input: s.input, plan: { odds: s.expected.odds } } as unknown as Parameters<typeof finalAuthorityComposition>[2];
    const pf = { unitsConsumed: 300_000n, sweepLamports: 1_234_567n };
    const final = await finalAuthorityComposition(s.build, optionsOf(s, k), p, pf);
    expect(final.ok ? null : final.detail).toBeNull();
    if (!final.ok) return;
    const ixs = [...final.composed.instructions];
    const sweepAt = ixs.findIndex((i) => i.programAddress === SYSTEM && i.accounts![0].address === k.T.address);
    const lastClose = ixs.map((i, j) => (i.programAddress === TOKEN_PROGRAM && i.data?.[0] === 9 && i.accounts![2].address === k.T.address ? j : -1)).reduce((a, b) => Math.max(a, b), -1);
    expect(sweepAt).toBeGreaterThan(lastClose);
    // a fake wallet signs first, then T over what it returned: the sweep in the signed message is the measured rest
    const walletSigned = new Uint8Array(getTransactionEncoder().encode(await partiallySignTransaction([k.buyer.keyPair], getTransactionDecoder().decode(final.composed.wire))));
    const check = await verifyWalletFirst(walletSigned, final.composed, { buyer: k.buyer.address, authority: k.T.address }, { computeUnits: 300_000, loadedAccountsData: 0 });
    expect(check.ok ? null : check.code).toBeNull();
    const both = (await signAsAuthority((check as { checked: WalletChecked }).checked, k.T.keyPair, k.T.address))!;
    expect(both).not.toBeNull();
    const msg = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(both).messageBytes));
    const signedSweep = msg.instructions.find((i) => i.programAddress === SYSTEM && i.accounts![0].address === k.T.address)!;
    expect(new DataView(new Uint8Array(signedSweep.data!).buffer).getBigUint64(4, true)).toBe(1_234_567n);
    // another amount, or the sweep before a close, is refused
    const other = ixs.map((x, j) => (j === sweepAt ? systemTransfer(k.T.address, k.buyer.address, 1_234_568n) : x));
    expect(await verifyComposed(k.buyer.address, other, final.expected)).toMatchObject({ ok: false, reason: expect.stringMatching(/measured rest/) });
    const early = [...ixs];
    const [sw] = early.splice(sweepAt, 1);
    early.splice(lastClose, 0, sw);
    expect(await verifyComposed(k.buyer.address, early, final.expected)).toMatchObject({ ok: false, reason: expect.stringMatching(/last instruction/) });
  });
});

describe('2: the destination pin on every recorded layout', () => {
  for (const name of RECORDED_AUTHORITY_BUILDS)
    it(`${name}: the output may go only to the buyer’s own account`, async () => {
      const k = await keys();
      const s = await authorityScenario(name, k.buyer.address, k.T.address);
      const ixs = [...(await compose(s.input)).instructions];
      const swap = ixs.find((i) => i.programAddress === JUPITER_PROGRAM)!;
      const slot = new Uint8Array(swap.data!)[0] === 0xd1 ? 5 : 7;
      expect(swap.accounts![slot].address).toBe(s.destination);
      const tOut = await findAta(k.T.address, address(recorded(name).outputMint));
      for (const other of [ATTACKER, tOut, JUPITER_PROGRAM]) {
        const v = ixs.map((x) => (x === swap ? { ...x, accounts: x.accounts!.map((m, i) => (i === slot ? { ...m, address: other } : m)) } : x));
        expect(await verifyComposed(k.buyer.address, v, s.expected)).toMatchObject({ ok: false, reason: expect.stringMatching(/delivers to/) });
      }
    });
});

describe('4: one funding transfer to T', () => {
  it('refuses a second buyer-to-T transfer, of 1 lamport or of the whole funding', async () => {
    const k = await keys();
    const s = await authorityScenario('build-usdc-jup-authority-v1', k.buyer.address, k.T.address);
    const ixs = [...(await compose(s.input)).instructions];
    const fund = s.side.authority!.fundLamports;
    for (const x of [1n, fund]) {
      const at = ixs.findIndex((i) => i.programAddress === SYSTEM && i.accounts![0].address === k.buyer.address);
      const v = [...ixs.slice(0, at + 1), systemTransfer(k.buyer.address, k.T.address, x), ...ixs.slice(at + 1)];
      expect(await verifyComposed(k.buyer.address, v, s.expected)).toMatchObject({ ok: false, reason: expect.stringMatching(/more SOL sent to the swap authority/) });
    }
  });
});

void RENT_SYSVAR;
void RENT_STATE;
void enc;
void AccountRole;
void ({} as Instruction | undefined);
