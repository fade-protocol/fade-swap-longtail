// One transaction, ready for the wallet, on any network: the live read, the entry's plan, the
// composition and the verifier's checks. The devnet engine, the wallet check and the devnet script
// reach it through `devnet/prepare.ts`; the live engine with its Jupiter leg.
import type { Address, Instruction, Rpc, SolanaRpcApi } from '@solana/kit';
import { selfIntegratedAddresses } from '@swapback/fade';
import { ASSOCIATED_TOKEN_PROGRAM, compose, createAtaIdempotent, type Composed, type ComposeInput, type LegKind, type LookupTables, type SwapLeg } from '../compose';
import { planEntry, type EntryPlan } from '../entryPlan';
import type { ShapeId } from '../rewards';
import { verifyBudget, verifyComposed, verifyLimits, type EntryContext, type Expected } from '../verify';
import type { FadeNetwork } from './network';
import type { AuthorityPlan } from '../live/jupiterCheck';
import type { TokenPrograms } from '../token2022';
import { limitsOf, readOpenState, routePlan, type OpenState, type RouteRefusal } from './state';

export const COMPUTE_UNITS = 300_000;
export const MICRO_LAMPORTS = 10_000n;

export interface SwapSide {
  leg: LegKind;
  /** The swap leg for this buyer, built from the live state, and the accounts it may need created. */
  build: (buyer: Address) => Promise<{ swap: SwapLeg; createAccounts: Instruction[] }>;
  programs: readonly Address[];
  /** The check of each swap instruction, in order: `index` 0 the swap, 1 its conversion when it has one. */
  check: (ix: Instruction, buyer: Address, entry: EntryContext, index: number) => string | null | Promise<string | null>;
  /** How many swap instructions the leg carries: 1, or 2 with a conversion (D-4). Absent: 1. */
  swaps?: 1 | 2;
  /** Lamports the leg may wrap into the buyer's own wSOL account (SOL paid in), 0 otherwise. */
  wrapLamports?: bigint;
  /** The mints the leg may create the buyer's associated accounts of (USDC is always allowed). */
  ataMints?: readonly Address[];
  /** An ephemeral swap authority, when the swap runs under one (the live engine). */
  authority?: AuthorityPlan;
  /** The swap's Token-2022 mints, read on chain (`token2022.ts`): their accounts are under that program. */
  tokenPrograms?: TokenPrograms;
}

export interface PrepareOptions {
  value: bigint;
  shape: ShapeId;
  version: 0 | 1;
  side?: SwapSide;
  computeUnits?: number;
  microLamports?: bigint;
  /** v0 only: lookup tables read from the chain, for the swap leg's accounts (never Fade's). */
  lookupTables?: LookupTables;
  /**
   * The live read and the blockhash, when the caller started them earlier (the live engine, while
   * Jupiter builds the route): the same reads, sent once, not on the build's critical path. `at`:
   * when the swap took them, its tap (`freshReads` holds the build to READS_FRESH_MS from it).
   */
  reads?: { state: Promise<OpenState>; blockhash: PromiseLike<Blockhash>; at: number };
}

type Blockhash = ComposeInput['blockhash'];

/**
 * The live read and a blockhash, both sent now: `PrepareOptions.reads` for a swap about to be built.
 * `chainHint`: the revealer's active chain as the quote read it, asked in the same read (`readOpenState`).
 */
export const startReads = (
  rpc: Rpc<SolanaRpcApi>,
  net: Pick<FadeNetwork, 'program' | 'usdcMint'>,
  buyer: Address,
  chainHint: bigint | null = null,
  now: () => number = Date.now,
): { state: Promise<OpenState>; blockhash: Promise<Blockhash>; at: number } => {
  const reads = {
    at: now(),
    state: readOpenState(rpc, buyer, net, chainHint),
    blockhash: rpc
      .getLatestBlockhash({ commitment: 'confirmed' })
      .send()
      .then((r) => r.value),
  };
  // awaited by prepareOpen; a failure before then is not an unhandled rejection
  reads.state.catch(() => undefined);
  reads.blockhash.catch(() => undefined);
  return reads;
};

/**
 * How old the reads started early may be when a transaction is built from them: the build is
 * usually under a second behind, but a busy Worker (429, `afterBusy`) or a lower-`maxAccounts`
 * retry can hold it back tens of seconds, and a blockhash that old leaves the wallet little of its
 * life (about 30 s on mainnet today: one read on 10 December 2026 was still valid 24 s later, gone
 * at 36 s), a live read that old a state the screen no longer shows. Reads sent ahead while the
 * quote was shown (`readsFromWarm`, live/engine.ts) count from the tap too: their own age is held
 * by WARM_MAX_AGE_MS, a blockhash is asked again at the tap, and the one read with the quote stands
 * in for it only while at most WARM_BLOCKHASH_MAX_AGE_MS old.
 */
export const READS_FRESH_MS = 5_000;

/** The reads started early while young enough, otherwise sent again now (`READS_FRESH_MS`). */
export const freshReads = (
  reads: NonNullable<PrepareOptions['reads']>,
  rpc: Rpc<SolanaRpcApi>,
  net: Pick<FadeNetwork, 'program' | 'usdcMint'>,
  buyer: Address,
  chainHint: bigint | null = null,
  now: () => number = Date.now,
): NonNullable<PrepareOptions['reads']> => (now() - reads.at <= READS_FRESH_MS ? reads : startReads(rpc, net, buyer, chainHint, now));

export type Prepared =
  | {
      ok: true;
      composed: Composed;
      expected: Expected;
      /** What `composed` was built from: `recompose` changes only its compute budget. */
      input: ComposeInput;
      plan: Extract<EntryPlan, { ok: true }>;
      entry: Address;
      state: OpenState;
      /** Whether the index attributes this entry to Fade Swap (its integrator's share account is Fade Swap's). */
      attributed: boolean;
    }
  | { ok: false; refusal: RouteRefusal | 'belowMinimum' | 'noRoom' | 'verifier'; detail: string; plan?: EntryPlan };

/** What the verifier holds a composition to: the entry the screen shows, and the side's own checks. */
export const expectationsOf = (input: ComposeInput, o: { odds: number; side?: SwapSide }): Expected => ({
  programAddress: input.programAddress,
  buyer: input.buyer,
  buyerUsdc: input.buyerUsdc,
  shareAccount: input.shareAccount,
  usdcMint: input.usdcMint,
  protocolTreasury: input.protocolTreasury,
  cost: input.cost,
  table: input.table,
  odds: o.odds,
  nonce: input.nonce,
  maxCrankLamports: input.maxCrankLamports,
  memo: `fade:v1 order=${input.value}`,
  leg: input.leg,
  swapPrograms: o.side?.programs ?? [],
  checkSwap: (ix, entry, index) => (o.side ? o.side.check(ix, input.buyer, entry, index) : 'no swap expected'),
  withSwap: !!o.side,
  swaps: o.side?.swaps ?? 1,
  wrapLamports: o.side?.wrapLamports ?? 0n,
  ataMints: [...new Set([input.usdcMint, ...(o.side?.ataMints ?? [])])],
  authority: o.side?.authority,
  ...(o.side?.tokenPrograms ? { tokenPrograms: o.side.tokenPrograms } : {}),
});

/** Composes and runs every check the verifier makes before a wallet sees the transaction. */
export const composeChecked = async (input: ComposeInput, expected: Expected): Promise<{ ok: true; composed: Composed } | { ok: false; detail: string }> => {
  const composed = await compose(input);
  for (const v of [
    await verifyComposed(input.buyer, composed.instructions, expected),
    verifyBudget(composed),
    verifyLimits(composed.bytes, composed.byteLimit, composed.accounts),
  ])
    if (!v.ok) return { ok: false, detail: v.reason };
  return { ok: true, composed };
};

export const prepareOpen = async (rpc: Rpc<SolanaRpcApi>, net: Pick<FadeNetwork, 'program' | 'usdcMint' | 'shareAccount'>, buyer: Address, o: PrepareOptions): Promise<Prepared> => {
  const state = await (o.reads?.state ?? readOpenState(rpc, buyer, net));
  const route = routePlan(state);
  if (route.refusal) return { ok: false, refusal: route.refusal, detail: route.refusal };
  const plan = planEntry(o.value, o.shape, limitsOf(state));
  if (!plan.ok) return { ok: false, refusal: plan.reason, detail: plan.reason === 'noRoom' ? 'no room in the vault' : 'below the minimum cost', plan };
  const nonce = state.integrator?.nextNonce ?? 0n;
  const { entry } = await selfIntegratedAddresses(buyer, nonce, net.program);
  const leg = o.side ? await o.side.build(buyer) : null;
  // the buyer's USDC account when missing, unless the leg already creates it (no account is created twice)
  const legCreates = (leg?.swap.setup ?? []).some((i) => i.programAddress === ASSOCIATED_TOKEN_PROGRAM && i.accounts?.[1]?.address === state.buyerUsdc);
  const usdcAccount = state.buyerUsdcAmount === null && !legCreates ? [createAtaIdempotent(buyer, state.buyerUsdc, buyer, net.usdcMint)] : [];
  // the stored share account when the record exists (never overwritten), Fade Swap's at the first entry
  const shareAccount = state.integrator ? state.integrator.shareAccount : net.shareAccount;
  const blockhash = await (o.reads?.blockhash ?? rpc.getLatestBlockhash({ commitment: 'confirmed' }).send().then((r) => r.value));
  const input: ComposeInput = {
    programAddress: net.program,
    buyer,
    buyerUsdc: state.buyerUsdc,
    shareAccount,
    usdcMint: net.usdcMint,
    protocolTreasury: state.config.protocolTreasury,
    cost: plan.cost,
    table: plan.table,
    nonce,
    activeChainId: route.activeChainId,
    nextChainId: route.nextChainId,
    // the reveal fee in force as read: a raise before the landing refuses the open, never charges more
    maxCrankLamports: state.config.params.crSettleLamports,
    value: plan.covered,
    leg: o.side?.leg ?? 'usdcIn',
    swap: leg?.swap ?? null,
    createAccounts: [...usdcAccount, ...(leg?.createAccounts ?? [])],
    version: o.version,
    blockhash,
    computeUnits: o.computeUnits ?? COMPUTE_UNITS,
    microLamports: o.microLamports ?? MICRO_LAMPORTS,
    lookupTables: o.lookupTables,
  };
  const expected = expectationsOf(input, { odds: plan.odds, side: o.side });
  const checked = await composeChecked(input, expected);
  if (!checked.ok) return { ok: false, refusal: 'verifier', detail: checked.detail, plan };
  return { ok: true, composed: checked.composed, expected, input, plan, entry, state, attributed: shareAccount === net.shareAccount };
};
