// Round 13 of the funds review (30 November 2026): T's closes are the plan's, and the sweep the
// buyer signs is the preflight's measured rest, through the engine's own step.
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

} from '@solana/kit';
import { TOKEN_PROGRAM, selfIntegratedAddresses } from '@swapback/fade';
import { compose, createAtaIdempotent } from '../compose';
import { findAta } from '../fade/state';
import { verifyComposed, verifySigned } from '../verify';
import { RENT_SYSVAR, type AccountState } from './effects';
import { preflightAndFinal } from './engine';
import { TRACE_MARGIN, writableCountOf } from './trace';
import { JUPITER_PROGRAM, readJupiterSwap, systemTransfer } from './jupiterCheck';
import type { PreflightRpc } from './preflight';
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
    simulateTransaction: (_w: string, cfg: { accounts: { addresses: Address[] }; innerInstructions?: boolean }) => ({
      send: async () => ({
        context: { slot: 1n },
        value: {
          err: null,
          unitsConsumed: 300_000n,
          logs: [],
          accounts: cfg.accounts.addresses.map((a) => encoded(a, after.get(a))),
          // the CPIs a two-hop route makes, reported only when asked (live/trace.ts)
          innerInstructions: cfg.innerInstructions ? [{ index: 6, instructions: Array(SIMULATED_CPIS).fill({ programIdIndex: 0, accounts: [], data: '' }) }] : null,
        },
      }),
    }),
  } as unknown as PreflightRpc;
  return { rpc, flagReads };
};




/** The CPIs the fake simulation reports. */
const SIMULATED_CPIS = 25;

const twoSignatureFee = (c: { config: { priorityFeeLamports?: bigint } | null }) => 2n * 5_000n + (c.config?.priorityFeeLamports ?? 0n);
const keys = async () => ({ buyer: await generateKeyPairSigner(), T: await generateKeyPairSigner() });


describe('0: T’s closes are exactly the plan’s', () => {
  for (const name of RECORDED_AUTHORITY_BUILDS)
    it(`${name}: dropping any one of T’s closes is refused, and so is an account opened for T and never closed`, async () => {
      const k = await keys();
      const s = await authorityScenario(name, k.buyer.address, k.T.address);
      const ixs = [...(await compose(s.input)).instructions];
      expect(await verifyComposed(k.buyer.address, ixs, s.expected)).toEqual({ ok: true });
      const closes = ixs.map((x, i) => (x.programAddress === TOKEN_PROGRAM && x.data?.[0] === 9 && x.accounts![2].address === k.T.address && x.accounts![1].address === k.buyer.address ? i : -1)).filter((i) => i >= 0);
      expect(closes.length).toBe(s.side.authority!.closes.length);
      expect(closes.length).toBeGreaterThan(0);
      for (const i of closes)
        expect(await verifyComposed(k.buyer.address, ixs.filter((_, j) => j !== i), s.expected)).toMatchObject({ ok: false, reason: expect.stringMatching(/not all closed back/) });
      // a second close of the same account
      expect(await verifyComposed(k.buyer.address, [...ixs.slice(0, closes[0] + 1), ixs[closes[0]], ...ixs.slice(closes[0] + 1)], s.expected)).toMatchObject({ ok: false });
      // an account opened for T that the plan does not close
      const mints = s.expected.ataMints ?? [];
      const T = k.T.address;
      for (const m of mints) {
        const a = await findAta(T, m);
        if (s.side.authority!.closes.includes(a) || m === SOL) continue;
        const open = createAtaIdempotent(T, a, T, m);
        const at = ixs.findIndex((x) => x.programAddress === JUPITER_PROGRAM);
        expect(await verifyComposed(k.buyer.address, [...ixs.slice(0, at), open, ...ixs.slice(at)], s.expected)).toMatchObject({ ok: false, reason: expect.stringMatching(/never closed/) });
        break;
      }
    });
});

describe('1: the engine’s preflight-to-final step', () => {
  it('signs a sweep equal to the rest the preflight measured, not zero', async () => {
    const name = 'build-usdc-bonk-authority-v1';
    const k = await keys();
    const b = k.buyer.address;
    const T = k.T.address;
    const s = await authorityScenario(name, b, T, { probe: true });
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
    for (const a of plan.closes) after.set(a, tokenAccount(a === plan.moveIn!.to ? USDC : out, T, 0n));
    after.set(s.destination, tokenAccount(out, b, jup.minOut));
    for (const a of [integrator, entry]) after.set(a, plain(2_000_000n, PROGRAM, 100));
    const rents = BigInt(plan.closes.length) * 2_039_280n;
    after.set(T, plain(plan.fundLamports - rents));
    after.set(b, plain(10_000_000_000n - plan.fundLamports - twoSignatureFee(c) - 4_000_000n - 2_039_280n));
    const p = { ok: true, expected: s.expected, state: { buyerUsdc: s.buyerUsdc }, composed: c, plan: { cost: s.input.cost, odds: s.expected.odds }, input: s.input } as unknown as Parameters<typeof preflightAndFinal>[1];
    const options = {
      leg: 'usdcIn' as const,
      buyer: b,
      authority: T,
      inputMint: USDC,
      outputMint: out,
      amountIn: jup.amountIn,
      shownMinOut: jup.minOut,
      usdcMint: USDC,
      knownMints: KNOWN_MINTS,
      rent: MAINNET_RENT,
    };
    const done = await preflightAndFinal(fakeRpc(before, after, new Set(RECORDED_PROGRAMS)).rpc, p, s.build, options, {
      program: PROGRAM,
      usdcMint: USDC,
      leg: 'usdcIn',
      inputMint: USDC,
      outputMint: out,
      intermediates: s.build.routeMints.filter((m) => m !== USDC && m !== out),
      amountIn: jup.amountIn,
      minOut: jup.minOut,
    });
    expect(done).toMatchObject({ ok: true });
    if (!done.ok) return;
    expect(done.pf.sweepLamports).toBe(plan.fundLamports - rents);
    expect(done.pf.sweepLamports).toBeGreaterThan(0n);
    const sweep = done.final.composed.instructions.find((i) => i.programAddress === SYSTEM && i.accounts![0].address === T)!;
    expect(new DataView(new Uint8Array(sweep.data!).buffer).getBigUint64(4, true)).toBe(done.pf.sweepLamports);
    expect(await verifyComposed(b, done.final.composed.instructions, done.final.expected)).toEqual({ ok: true });
    // the trace predicted with Phantom's assertions: the final transaction's instructions, the
    // probe's CPIs, its writable accounts plus one, and the margin
    expect(done.pf.innerInstructions).toBe(SIMULATED_CPIS);
    expect(done.trace).toBe(done.final.composed.instructions.length + SIMULATED_CPIS + writableCountOf(done.final.composed.messageBytes) + 1 + TRACE_MARGIN);
  });
});

void getTransactionDecoder;
void getTransactionEncoder;
void partiallySignTransaction;
void decompileTransactionMessage;
void getCompiledTransactionMessageDecoder;
void verifySigned;
void systemTransfer;
void ATTACKER;
void RENT_SYSVAR;
void RENT_STATE;
void enc;
void AccountRole;
