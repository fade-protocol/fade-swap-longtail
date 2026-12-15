// The live (mainnet) engine (docs/architecture.md §2, §3): tokens, prices, quote and build through
// Fade Swap's Worker, one transaction per swap carrying Jupiter's instructions and the buyer's Fade
// entry (`open_entry` built here from Fade's published IDL, commit-reveal route, the buyer his own
// integrator, Fade Swap's share account at his first entry), checked by the verifier, its probe simulated
// unsigned to fix its compute budget, signed by the wallet first (the swap authority's slot empty),
// the wallet's bytes held to what was built with an explicit allowlist of wallet changes, then
// signed by the swap authority as they are, sent with the RPC's preflight on (Phantom's order,
// docs/architecture.md §5), and its result followed through Fade's wallet history. USDC in, USDC
// out, and a pair with no USDC side (D-4, founders 7 December 2026): its entry paid from USDC the
// buyer holds, or, when he holds too little, by a second, small Jupiter route converting about
// 1.005 % of the input into his own USDC account in the same v1 transaction
// (`engine/conversion.ts`). Always v1, whatever versions the wallet declares (a hint only: Solflare
// signs v1 without declaring it); a wallet that fails to sign it is told NO_V1 (A4). RPC (§8):
// Fade's state for quotes read at most once a minute per wallet, read ahead at the wallet's connect
// and as the buyer types (`warmQuote`), and again for the quote's own refresh (its retries take the
// one kept while it is valid); while a quote is shown to a connected
// wallet, the swap's live read and a blockhash at most every 20 s for two minutes (`prefetch`,
// engine/warm.ts), so that the press of Swap waits on neither; then per swap a blockhash (and, no
// USDC side, one read of his USDC account; the live read and a blockhash again when the route's
// build comes over 5 s after the press), the lookup tables in v0, one simulation (a second when the
// route is built again for its instruction trace, live/trace.ts), one send with
// preflight (a second only when the RPC does not know the wallet's blockhash yet, live/send.ts),
// sent again at most three times while it is not seen, and status reads every 0.4 s until it
// lands, at most 30 (fade/results.ts).
import {
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  address,
  createDefaultRpcTransport,
  createSolanaRpcFromTransport,
  fetchEncodedAccounts,
  getAddressDecoder,
  getBase64Encoder,
  isSolanaError,
  generateKeyPairSigner,
  type Address,
} from '@solana/kit';
import { TOKEN_PROGRAM } from '@swapback/fade';
import { signAsAuthority } from '../authority';
import { loadedAccountsDataLimit } from '../compose';
import { planEntry, usdc } from '../entryPlan';
import { INITIAL_RECEIVE, PINNED_MINTS, SOL_MINT, toToken } from '../jupiterTokens';
import { shapeById } from '../rewards';
import type { Balances, HeldTokens, Quote, SwapEngine, SwapPhase, SwapResult, Token } from '../types';
import type { Unsupported } from '../fade/results';
import { MAX_COMPUTE_UNITS, MAX_MICRO_LAMPORTS, networkFeeOf, verifyWalletFirst, type BudgetFloors } from '../verify';
import { MICRO_LAMPORTS, composeChecked, expectationsOf, freshReads, prepareOpen, startReads, type Prepared, type PrepareOptions } from '../fade/prepare';
import { LIMITS_MOVED, PAUSED, SwapRefused, prepareRefusal, planMoved, followResult, historyPage, legsStore, sendChecked, signedRefusal } from '../fade/results';
import { findAta, readOpenState, readQuoteState, tokenAmount, type QuoteState } from '../fade/state';
import { TWO_ROUTE_TRIES, conversionFor, conversionProbe, probeReference, probeWithinReference, referenceAmount, valueFromProbe } from '../conversion';
import { AUTHORITY_FAILED, BUSY, CANNOT_ATTACH, TOKEN_FEE_CHANGED, tokenFeeTakesAll, tokenFeeTooHigh, NOT_ENOUGH_SOL, NOT_ENOUGH_SOL_TO_SWAP, NOT_ENOUGH_USDC, OFFLINE, PRICE_MOVED, PRICE_UNCHECKED, USDC_MOVED, QUOTE_GONE, ROUTE_UNCHECKED, SENT_UNKNOWN, SWAP_PAUSED, TOO_MANY_STEPS, WALLET_STEPS_FULL, WALLET_STEPS_FULL_AT_SIMPLEST, busyOrOffline, fadeRefusal, notEnoughSol, unsupportedRefusal, routeRefusal, signRefusal, walletVersionRefusal } from '../states';
import { ApiError, INSTRUCTION_ACCOUNT_LIMIT, fetchBuild, isRouteTooLarge, fetchPrices, fetchQuote, fetchTokenSearch, fetchTopTokens, type ApiToken, type QuoteAnswer, type SwapAsk } from './api';
import { JUPITER_PROGRAM, authoritySide, belowShownMinimum, intermediatesOf, readJupiterSwap, shownMinimumOf, token2022OpenedFor } from './jupiterCheck';
import { preflight, solNeededAtQuote, type Preflight, type PreflightInput, type PreflightRpc, type QuoteAccountSizes } from './preflight';
import { RENT_SYSVAR, decodeRent } from './effects';
import { sendFirst, sendRefusal, traceFull } from './send';
import { INSTRUCTION_TRACE_LIMIT, overTrace, predictedTrace, signedTrace, walletAdded, walletSeenOf, writableCountOf, type WalletSeen } from './trace';
import { WARM_REFRESH_MS, hiddenSince } from '../warm';
import { CLOCK_SYSVAR, MAX_ROUTE_TRANSFER_FEE_BPS, TOKEN_2022_PROGRAM, TOKEN_ACCOUNT_SIZE, epochOfClock, feeOf, grossFor, grossTooLarge, hasPermanentDelegate, mintPolicy, scheduledFeeKey, netOf, parseMint, programOf, tokenAccountSize, tokenProgramsOf, transferFeeAt, transferFeeFixed, transferFeeNext, transferFeeSettings, uiMultiplier, type MintInfo, type MintRefusal, type TokenPrograms, type TransferFee } from '../token2022';
import type { LiveNetwork } from './network';

export const SLIPPAGE_BPS = 50;
/**
 * Jupiter's `maxAccounts`, then one lower retry when the composed transaction names too many, or
 * when its predicted instruction trace with the wallet's assertions would not fit (§3 "Size",
 * "Instruction trace"; `fitTrace`): at most two build calls per signature. M4 measured the same two
 * values for every main pair.
 */
export const MAX_ACCOUNTS_TRIES = [40, 30] as const;
/** The compute limit of the unsigned simulation that measures what the swap uses. */
const SIMULATION_UNITS = MAX_COMPUTE_UNITS;
/** Head room over the units the simulation used. */
const UNITS_MARGIN_BPS = 12_000n;
/**
 * Fade's state a quote reads (Config, the vault, the revealer, the buyer's record) is kept this
 * long: what it prices moves with the epoch (600 s) and the vault, and the swap reads its own at
 * the press of Swap. The quote's own refresh reads it again (`fresh`); a retry takes the one kept
 * (a read the proxy refused as busy or switched off leaves none, nor does a swap).
 */
export const QUOTE_STATE_TTL_MS = 60_000;
/** A read ahead (`warmQuote`) reads again a kept state older than this, so the quote after it finds one under a minute old. */
export const QUOTE_STATE_WARM_MS = 50_000;
/**
 * A read that settled this recently answers a quote whatever its outcome: a fresh quote takes it as
 * fresh, and one that failed answers the quote it was read ahead for instead of a second read.
 */
export const QUOTE_STATE_RECENT_MS = 2_000;
/** A sign token is not used in its last seconds: the build would arrive after it expired. */
const SIGN_TOKEN_MARGIN_SECS = 5;
const NETWORK_FEE_SOL = 0.00002;
/**
 * The highest unit price taken from Jupiter's build, micro-lamports: a twentieth of the verifier's
 * hard bound, at most 0.00014 SOL of priority fee at the 1.4M unit ceiling.
 */
export const MAX_BUILD_MICRO_LAMPORTS = MAX_MICRO_LAMPORTS / 20n;

const units = (amount: number, decimals: number) => BigInt(Math.floor(amount * 10 ** decimals));
/** The Worker's answer as the buyer reads it (engine/states.ts): busy, paused, no route, or a network failure. */
export const apiRefusal = (e: unknown): SwapRefused | null => {
  if (e instanceof ApiError) {
    // a build too large for its maxAccounts: the retry loop's to read (prepareWithinLimits)
    if (isRouteTooLarge(e)) return null;
    if (e.status === 429) return new SwapRefused(BUSY, 'busy', e.retryAfterSecs);
    if (e.code === 'paused') return new SwapRefused(SWAP_PAUSED, 'paused');
    if (e.code === 'no_route') return new SwapRefused(NO_ROUTE, 'refused', null, { kind: 'noRoute' });
    return e.status >= 500 ? new SwapRefused(OFFLINE, 'offline') : null;
  }
  return busyOrOffline(e, null);
};
export const NO_ROUTE = 'No route for this pair at this amount.';
/**
 * The RPC through Fade Swap's proxy (`net.rpcUrl`, the Worker's /rpc): its caps answer 429 (busy)
 * and its kill switch 503, which the buyer reads as Fade Swap's own words, not as an error; a
 * provider or network failure reads as an outage.
 */
export const RPC_BUSY = BUSY;
/**
 * The page's own deadline per method, half a second past the Worker's (apps/api src/rpc.ts: a read
 * 6 s, a second ask beside the first from 2 s within its retry budget; a status read 2 s), so that
 * the Worker's answer comes first when it has one; past it the call reads as an outage (OFFLINE),
 * never a wait without end. None for the simulation and the send: nothing shorter than the
 * Worker's own 10 s.
 */
export const RPC_DEADLINE_MS: Readonly<Record<string, number>> = { getMultipleAccounts: 6_500, getTokenAccountsByOwner: 6_500, getLatestBlockhash: 6_500, getSignatureStatuses: 2_500 };

/** The most held tokens not served so far that the picker asks the Worker to describe: one search (its mint list's cap). */
export const HELD_DESCRIBED_MAX = 100;

/**
 * A held token the picker may list unasked: verified on Jupiter and not flagged. An unverified one,
 * priced or not, is left out of that list: its name and symbol are its minter's (an airdrop's "claim
 * at …", a fake "USDC") and its price may be one thin pool's. It is not refused (D18): a search
 * finds it, and picking it opens its risks first (ui/RiskSheet.tsx).
 */
export const heldShown = (t: Token): Token | null => (t.verified && !t.flagged ? t : null);

/** Thrown when a call ran past its deadline: a network failure for the copy (engine/states.ts). */
const timedOut = () => Object.assign(new Error('The RPC call took too long'), { name: 'TimeoutError' });

export const proxiedRpc = (rpcUrl: string) => {
  const transport = createDefaultRpcTransport({ url: rpcUrl });
  const own: typeof transport = async (request) => {
    const method = (request.payload as { method?: unknown } | null)?.method;
    const limit = typeof method === 'string' ? RPC_DEADLINE_MS[method] : undefined;
    // a timer, not AbortSignal.timeout: the page's own clock (a test's paused one) moves it
    const ctl = limit === undefined ? null : new AbortController();
    const outer = request.signal;
    const onAbort = () => ctl?.abort(outer?.reason);
    if (ctl && outer) {
      if (outer.aborted) ctl.abort(outer.reason);
      else outer.addEventListener('abort', onAbort, { once: true });
    }
    const timer = ctl ? setTimeout(() => ctl.abort(timedOut()), limit) : undefined;
    try {
      return await transport(ctl ? { ...request, signal: ctl.signal } : request);
    } catch (e) {
      if (ctl?.signal.aborted && !outer?.aborted) throw new SwapRefused(OFFLINE, 'offline');
      const retry = isSolanaError(e, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR) ? Number(e.context.headers?.get?.('retry-after')) : NaN;
      throw busyOrOffline(e, Number.isFinite(retry) && retry > 0 ? retry : null) ?? e;
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onAbort);
    }
  };
  return createSolanaRpcFromTransport(own);
};

/** The preflight's refusal (or the final composition's) as shown: the wallet's SOL first, then Fade's error code. */
export const swapRefusal = (done: { reason: string; fadeError?: number | null; solShort?: boolean; solNeeded?: bigint; solIn?: boolean }): string => {
  if (done.solNeeded !== undefined) return notEnoughSol(done.solNeeded, !!done.solIn);
  if (done.solShort) return done.solIn ? NOT_ENOUGH_SOL_TO_SWAP : NOT_ENOUGH_SOL;
  return done.fadeError !== undefined && done.fadeError !== null ? fadeRefusal(done.fadeError) : routeRefusal(done.reason);
};

const refusedFrom = (e: unknown): never => {
  throw apiRefusal(e) ?? e;
};

/** A busy answer during a swap is waited out this many times before the buyer reads it. */
export const SWAP_BUSY_RETRIES = 2;
/** Only a short wait: a longer Retry-After (the per-IP limit's minute) is the buyer's to wait. */
export const SWAP_BUSY_MAX_WAIT_SECS = 5;
const SWAP_BUSY_DEFAULT_WAIT_SECS = 2;

/**
 * One Worker call of the swap itself (its sign quotes and builds, after the buyer pressed Swap):
 * a 429 with a short Retry-After (the Gate's global budget, or Jupiter's own limit, for a second or
 * two) is waited out and asked again, at most SWAP_BUSY_RETRIES times, instead of ending the swap on
 * "Fade Swap is busy". Nothing is signed before these calls, and each retry is one more call, never a burst.
 */
export const afterBusy = async <T>(call: () => Promise<T>, sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<T> => {
  for (let tries = 0; ; tries++) {
    try {
      return await call();
    } catch (e) {
      const wait = e instanceof ApiError && e.status === 429 ? (e.retryAfterSecs ?? SWAP_BUSY_DEFAULT_WAIT_SECS) : null;
      if (wait === null || wait > SWAP_BUSY_MAX_WAIT_SECS || tries >= SWAP_BUSY_RETRIES) throw e;
      await sleep(Math.max(1, wait) * 1_000);
    }
  }
};

/**
 * Why a Worker token cannot be swapped here, or null: only a technical impossibility (founders, 15
 * December 2026, D18), a Token-2022 mint whose extensions the policy refuses as the Worker read them
 * (engine/token2022.ts `mintPolicy`: an active transfer hook, a fee whose setting in force cannot be
 * told, non-transferable, frozen by default, paused, an unknown extension). A token flagged by
 * Jupiter, not verified on it or with little liquidity is swapped, its risks said (ui/tokenRisk.ts);
 * before, each was refused. A Token-2022 mint the Worker did not read, or one it lists under no
 * program (null), is listed: the quote reads the mint on chain and refuses it there, and the swap
 * reads it again before anything is built (`readsMint`). A token with no program field at all
 * (undefined, never a Worker token) is not read: it is held to SPL Token, and a Token-2022 mint there
 * fails closed at its slot with a route refusal, not the policy's reason.
 */
export const unsupportedOf = (t: ApiToken): Unsupported | null =>
  t.tokenProgram !== TOKEN_PROGRAM && t.extensions?.refusal ? t.extensions.refusal : null;

/**
 * A Worker token as the app shows it: eligible unless a technical impossibility refuses it
 * (`unsupportedOf`); Jupiter's flag and audit kept for the risks the screen says.
 */
export const liveToken = (t: ApiToken, usdcMint: string): Token | null => {
  const base = toToken({ id: t.id, symbol: t.symbol, name: t.name, decimals: t.decimals, usdPrice: t.usdPrice, liquidity: t.liquidity, isVerified: t.isVerified, tags: t.tags, icon: t.icon });
  if (!base) return null;
  if (t.id === usdcMint) return { ...base, eligible: true, unsupported: null, tokenProgram: TOKEN_PROGRAM };
  const unsupported = unsupportedOf(t);
  const t22 = t.tokenProgram !== TOKEN_PROGRAM ? (t.extensions ?? null) : null;
  return {
    ...base,
    eligible: unsupported === null,
    unsupported,
    flagged: t.isSus,
    audit: t.audit ?? null,
    tokenProgram: t.tokenProgram,
    ...(t22 ? { extensions: t22, uiMultiplier: t22.uiMultiplier } : {}),
  };
};

/** Whether the swap reads a token's mint on chain: Jupiter lists it under another program than SPL Token, or under none. */
export const readsMint = (t: Pick<Token, 'tokenProgram'>): boolean => t.tokenProgram !== undefined && t.tokenProgram !== TOKEN_PROGRAM;

/** A mint read on chain is kept this long for quotes; the swap always reads it again. */
export const MINT_TTL_MS = 30_000;

/** The mints read, and the epoch of the Clock read with them (null when the Clock could not be read). */
export interface MintsRead {
  mints: Map<Address, MintInfo | null>;
  epoch: bigint | null;
}

/**
 * The mints of `tokens` the swap reads on chain (`readsMint`), in one getMultipleAccounts with the
 * Clock sysvar (its epoch decides which transfer fee is in force): each parsed (engine/token2022.ts),
 * null when it is no mint of either token program.
 */
export const readMints = async (rpc: Parameters<typeof fetchEncodedAccounts>[0], mints: readonly Address[]): Promise<MintsRead> => {
  const out = new Map<Address, MintInfo | null>();
  if (!mints.length) return { mints: out, epoch: null };
  const accounts = await fetchEncodedAccounts(rpc, [...mints, CLOCK_SYSVAR]);
  for (const [i, a] of accounts.slice(0, mints.length).entries()) out.set(mints[i], a.exists ? parseMint(mints[i], a.programAddress, new Uint8Array(a.data)) : null);
  const clock = accounts[mints.length];
  return { mints: out, epoch: clock?.exists ? epochOfClock(new Uint8Array(clock.data)) : null };
};

/** Why a mint read on chain cannot be swapped at `epoch`: the policy's reason, or `unknownExtension` for an account that is no mint. */
export const mintRefusalOf = (m: MintInfo | null, epoch: bigint | null): MintRefusal | null => (m ? mintPolicy(m, epoch) : 'unknownExtension');

/** A mint's transfer fee in force at `epoch`, for a mint with the extension; null otherwise (or the epoch unknown). */
export const feeInForce = (m: MintInfo | null | undefined, epoch: bigint | null): TransferFee | null =>
  m && m.program === TOKEN_2022_PROGRAM && epoch !== null && transferFeeSettings(m) ? transferFeeAt(m, epoch) : null;

/**
 * A transfer fee as the swap compares it with the quote's: its rate and per-transfer cap; a rate of
 * 0 (or no fee, or none readable) charges nothing whatever the cap, so they compare equal.
 */
export const feeKey = (f: TransferFee | null | undefined): string => (f && f.bps > 0 ? `${f.bps}/${f.max}` : 'none');

/**
 * The raw amount a quote asks: `amount` as computed from the amount typed, or, when what leaves the
 * wallet for it (the amount grossed up by the token's transfer fee) passes the holding by float
 * rounding alone (a scaled token's UI amount, MAX), the most the holding pays for (its net, at
 * most 1 ppm off), never more than the wallet holds for that reason.
 */
export const heldRawOf = (held: bigint | undefined, amount: bigint, fee: TransferFee | null): bigint => {
  if (held === undefined) return amount;
  const out = fee ? grossFor(amount, fee) : amount;
  if (out <= held || (out - held) * 1_000_000n > held) return amount;
  return fee ? netOf(held, fee) : held;
};

const askKey = (a: SwapAsk) => `${a.inputMint}|${a.outputMint}|${a.amount}|${a.slippageBps}`;

/**
 * The least budget a wallet may set in place of the page's (verify.ts `BudgetFloors`): what the
 * pre-sign simulation measured on the probe, which runs less than the transaction signed. T's
 * cleanup the probe leaves out (its closes and its sweep) is not added: `AUTHORITY_CLEANUP_UNITS`
 * is the page's own margin for it, not the least it takes, and a floor counting it would refuse a
 * wallet limit that runs. Its loaded data as measured: T's closes and sweep load nothing the probe
 * did not. verifyWalletFirst adds what the wallet's Lighthouse instructions take (verify.ts
 * `walletFloors`).
 */
export const budgetFloorsOf = (pf: { unitsConsumed: bigint; loadedAccountsDataSize: number | null }): BudgetFloors => ({
  computeUnits: Number(pf.unitsConsumed < BigInt(MAX_COMPUTE_UNITS) ? pf.unitsConsumed : BigInt(MAX_COMPUTE_UNITS)),
  loadedAccountsData: pf.loadedAccountsDataSize ?? 0,
});

/** Why a build refused for its size alone (`isRouteTooLarge`) is not used: a size refusal, retried lower. */
export const ROUTE_TOO_LARGE_DETAIL = `Jupiter's route lists more than ${INSTRUCTION_ACCOUNT_LIMIT} accounts in one instruction`;

/**
 * The first build whose final transaction fits the format: an attempt's probe is checked by
 * `prepareOpen`, and its final shape (T's closes and the sweep, a few dozen bytes more) by `final`,
 * both before any simulation; too many accounts or bytes in either moves to the next, lower
 * `maxAccounts`, and so does a build the Worker or the parser refuses for its size alone (an
 * instruction listing more than 64 account entries; the cap is not raised). Any other refusal is
 * final.
 */
export const prepareWithinLimits = async (
  tries: readonly number[],
  attempt: (maxAccounts: number) => Promise<{ prepared: Prepared; final?: () => Promise<{ ok: true } | { ok: false; detail: string }> }>,
): Promise<Prepared> => {
  const tooLarge = (detail: string) => /accounts|bytes/.test(detail);
  let last: Prepared | null = null;
  for (const [i, maxAccounts] of tries.entries()) {
    const lower = i < tries.length - 1;
    const answer = await attempt(maxAccounts).catch((e: unknown) => {
      if (!isRouteTooLarge(e)) throw e;
      return { prepared: { ok: false, refusal: 'verifier', detail: ROUTE_TOO_LARGE_DETAIL } as Prepared, final: undefined };
    });
    const { prepared, final } = answer;
    last = prepared;
    if (!prepared.ok) {
      if (prepared.refusal === 'verifier' && tooLarge(prepared.detail) && lower) continue;
      return prepared;
    }
    const f = final ? await final() : { ok: true as const };
    if (f.ok) return prepared;
    last = { ok: false, refusal: 'verifier', detail: f.detail, plan: prepared.plan };
    if (tooLarge(f.detail) && lower) continue;
    return last;
  }
  return last!;
};

/** The preflight's input for a prepared swap under its authority: T, its funding and its closes always carried. */
export const authorityPreflightInput = (
  p: Extract<Prepared, { ok: true }>,
  o: Pick<PreflightInput, 'program' | 'usdcMint' | 'leg' | 'inputMint' | 'outputMint' | 'intermediates' | 'amountIn' | 'minOut' | 'conversion' | 'tokenPrograms'>,
): PreflightInput => {
  const a = p.expected.authority;
  if (!a) throw new Error('not a swap under an authority');
  return {
    ...o,
    buyer: p.expected.buyer,
    buyerUsdc: p.state.buyerUsdc,
    composed: p.composed,
    cost: p.plan.cost,
    authority: a.address,
    authorityFund: a.fundLamports,
    authorityCloses: a.closes,
    // a Token-2022 input with a transfer fee: its fee into T leaves the buyer's source too
    ...(a.moveIn?.fee ? { sourceFee: a.moveIn.fee } : {}),
  };
};

/**
 * The pre-sign simulation of the probe, then the transaction the buyer signs, built from what it
 * measured: T's rest swept exactly, the compute limit from its units. Refused with the preflight's
 * reason, or the final's.
 */
export const preflightAndFinal = async (
  rpc: PreflightRpc,
  p: Extract<Prepared, { ok: true }>,
  build: Parameters<typeof authoritySide>[0],
  options: Parameters<typeof authoritySide>[1],
  o: Parameters<typeof authorityPreflightInput>[1],
  wallet: WalletSeen | null = null,
): Promise<
  | {
      ok: true;
      final: Extract<Awaited<ReturnType<typeof finalAuthorityComposition>>, { ok: true }>;
      pf: Extract<Preflight, { ok: true }>;
      /** The instruction trace the transaction would reach once the wallet adds its assertions (live/trace.ts; `wallet`, what this buyer's wallet was seen adding, else Phantom's full mode); null when the simulation did not report its CPIs. */
      trace: number | null;
    }
  | Extract<Preflight, { ok: false }>
> => {
  const pf = await preflight(rpc, authorityPreflightInput(p, o));
  if (!pf.ok) return pf;
  const final = await finalAuthorityComposition(build, options, p, pf);
  if (!final.ok) return { ok: false, reason: final.detail };
  const trace = pf.innerInstructions === null ? null : predictedTrace({ topLevel: final.composed.instructions.length, inner: pf.innerInstructions, writable: writableCountOf(final.composed.messageBytes), wallet });
  return { ok: true, final, pf, trace };
};

/**
 * The words of a trace found full once the wallet signed (`signedTrace`, or the send's preflight):
 * the wallet's checks when it added any, else the route's own length (`TOO_MANY_STEPS`); a simpler
 * route promised only when the route was built above the lowest `maxAccounts` tried, so that the
 * pair's next swap does start lower (`WALLET_STEPS_FULL`), never when it was built there already.
 */
export const traceOverMessage = (seen: WalletSeen, simplerNext: boolean): string =>
  !walletAdded(seen) ? TOO_MANY_STEPS : simplerNext ? WALLET_STEPS_FULL : WALLET_STEPS_FULL_AT_SIMPLEST;

/** The refusal of a route whose trace would not fit even at the lowest `maxAccounts` tried, before the wallet is asked. */
export const traceRefusal = (trace: number): SwapRefused => new SwapRefused(TOO_MANY_STEPS, 'refused', null, null, `trace-over-limit (${trace} of ${INSTRUCTION_TRACE_LIMIT})`);

/**
 * A swap prepared and simulated (`run`, from the `maxAccounts` values it is given), kept only when
 * its predicted instruction trace fits (live/trace.ts): one that does not, built at a `maxAccounts`
 * above the lowest of `tries`, is built again from the next lower value, which a size retry left
 * unused (still at most `tries.length` build calls per signature, never another wallet prompt);
 * built at the lowest already, it is refused before the wallet is asked (`traceRefusal`). An
 * unknown trace (null) is not refused here: the check after signing (`signedTrace`) and the send's
 * own refusal (`traceFull`) still stand.
 */
export const fitTrace = async <R extends { trace: number | null }>(tries: readonly number[], run: (from: readonly number[]) => Promise<{ maxAccounts: number; done: R }>): Promise<R> => {
  let from = tries;
  for (;;) {
    const { maxAccounts, done } = await run(from);
    if (done.trace === null || !overTrace(done.trace)) return done;
    const lower = tries.filter((t) => t < maxAccounts);
    if (!lower.length) throw traceRefusal(done.trace);
    from = lower;
  }
};

/** After a swap refused for its trace once signed, the pair's next swaps ask Jupiter for the simpler route first, this long. */
export const SIMPLER_ROUTE_MS = 10 * 60_000;

/** Compute for T's closes, the return and the sweep, which the probe the simulation ran leaves out. */
export const AUTHORITY_CLEANUP_UNITS = 40_000n;

/**
 * The transaction the buyer signs: the probe's, with T's cleanup the simulation measured: what the
 * route left in T's input account sent back to his source, T's accounts closed to him, and T's rest
 * swept to him, exactly; the compute limit from the units the probe used. Checked whole again.
 */
export const finalAuthorityComposition = async (
  build: Parameters<typeof authoritySide>[0],
  options: Parameters<typeof authoritySide>[1],
  p: Extract<Awaited<ReturnType<typeof prepareOpen>>, { ok: true }>,
  pf: { unitsConsumed: bigint; sweepLamports: bigint; loadedAccountsDataSize?: number | null },
) => {
  const side = await authoritySide(build, { ...options, probe: false, sweepLamports: pf.sweepLamports });
  const { swap } = await side.build(options.buyer);
  const measured = ((pf.unitsConsumed + AUTHORITY_CLEANUP_UNITS) * UNITS_MARGIN_BPS) / 10_000n + 1_000n;
  const computeUnits = Number(measured < BigInt(MAX_COMPUTE_UNITS) ? measured : BigInt(MAX_COMPUTE_UNITS));
  // the account data the probe loaded, with its margin: T's closes and sweep load nothing new (the
  // token and System programs, T's accounts and the buyer are all in the probe)
  const input = { ...p.input, computeUnits, loadedAccountsDataSize: loadedAccountsDataLimit(pf.loadedAccountsDataSize), swap };
  const expected = expectationsOf(input, { odds: p.plan.odds, side });
  const checked = await composeChecked(input, expected);
  return checked.ok ? { ok: true as const, composed: checked.composed, expected } : { ok: false as const, detail: checked.detail };
};

/** Reads older than this at the press of Swap are not used: the swap reads again, as without them. */
export const WARM_MAX_AGE_MS = 25_000;

/**
 * The blockhash read with the quote stands in for the one asked at the press only while it is at
 * most this old when the transaction is composed: a blockhash lives about 30 s on mainnet today
 * (one read on 10 December 2026 still valid 24 s later, gone at 36 s), and the wallet's approval
 * comes out of what is left. Older, the composition waits for the one asked at the press.
 */
export const WARM_BLOCKHASH_MAX_AGE_MS = 10_000;

type SwapReads = NonNullable<PrepareOptions['reads']>;
type Blockhash = Awaited<SwapReads['blockhash']>;

/**
 * The reads a swap starts from at the press of Swap, from those sent while the quote was shown
 * (`warm.at`, when they were sent): their live read (read again now if it failed), and a blockhash
 * asked now, used when it is in by the time the transaction is composed (the latest, so the wallet
 * has the most of its validity); the one read with the quote otherwise, only while it is at most
 * WARM_BLOCKHASH_MAX_AGE_MS old then, else the composition waits for the one asked now. Taken at
 * the press (`at`): a build that comes over READS_FRESH_MS after it (fade/prepare.ts `freshReads`)
 * sends both again, as for reads sent at the press.
 */
export const readsFromWarm = (
  warm: SwapReads,
  readAgain: () => SwapReads['state'],
  blockhashNow: () => Promise<Blockhash>,
  now: () => number = Date.now,
): SwapReads => {
  const state = warm.state.catch(readAgain);
  state.catch(() => undefined);
  const fresh = blockhashNow();
  let got: Blockhash | null = null;
  fresh.then(
    (b) => (got = b),
    () => undefined,
  );
  const earlier = Promise.resolve(warm.blockhash).catch(() => fresh);
  earlier.catch(() => undefined);
  // decided when the composition asks for it, not now
  const blockhash: PromiseLike<Blockhash> = {
    then: (ok, ko) => (got ? Promise.resolve(got) : now() - warm.at <= WARM_BLOCKHASH_MAX_AGE_MS ? earlier : fresh).then(ok, ko),
  };
  return { state, blockhash, at: now() };
};

export const createJupiterEngine = (net: LiveNetwork): SwapEngine => {
  const rpc = proxiedRpc(net.rpcUrl);
  const legs = legsStore('swapback.mainnet.legs');
  /** Every token served, by mint: what balances are read for. */
  const known = new Map<string, Token>();
  /** The sign token of the latest quote of each swap (pair, amount, slippage). */
  const signTokens = new Map<string, { token: string; expiresAt: number }>();
  let quoteState: QuoteState | null = null;
  /** The Rent sysvar, as last read with Fade's state: it does not move, so it outlives the state kept. */
  let rent: ReturnType<typeof decodeRent> = null;
  const rentOf = (s: QuoteState) => {
    const d = s.extra[0];
    return (d ? decodeRent(d) : null) ?? rent;
  };
  const rentData = () => rent;
  /**
   * The SOL the swap needs in the wallet, estimated with the quote from the Rent sysvar and Config
   * it reads (preflight.ts `solNeededAtQuote`), SOL rounded up to the thousandth; null when the
   * sysvar is not readable. The pre-sign check counts the exact amount on the transaction itself.
   */
  const solNeededOf = (s: QuoteState, sizes?: QuoteAccountSizes): number | null => {
    const r = rentOf(s);
    if (!r || s.crankLamports === undefined) return null;
    const lamports = solNeededAtQuote({ rent: r, crankLamports: s.crankLamports, hasRecord: !!s.hasRecord, networkFeeLamports: BigInt(Math.round(NETWORK_FEE_SOL * 1e9)), ...(sizes ? { sizes } : {}) });
    return Number((lamports + 999_999n) / 1_000_000n) / 1000;
  };
  /** The minimum out of each quote shown, exact: the least the build may promise. */
  const shownMinOuts = new WeakMap<Quote, bigint>();
  /** No USDC side: the input the quote's conversion probe was for, exact. */
  const probes = new WeakMap<Quote, bigint>();
  /**
   * The transfer fees in force each quote shown was priced with, rate and cap (`feeKey`), and the
   * scheduled rate it warned of (`scheduledFeeKey`): the swap refuses a change of any.
   */
  const feesShown = new WeakMap<Quote, { pay: string; receive: string }>();
  /** The amount in of each quote shown, raw: the swap asks for exactly that (a scaled token's UI amount does not round-trip). */
  const amountsIn = new WeakMap<Quote, bigint>();
  /** Mints read on chain for quotes, by mint, with when (`MINT_TTL_MS`). */
  const mintsRead = new Map<string, { at: number; info: MintInfo | null }>();
  /** The epoch of the Clock last read with mints, and when. */
  let epochRead: { at: number; epoch: bigint } | null = null;
  /**
   * The pair's mints the swap reads (`readsMint`), from the chain, with the epoch read beside them:
   * `fresh` always reads (the swap), otherwise one read within MINT_TTL_MS answers (quotes), its
   * epoch with it. Each one the policy refuses at that epoch is refused here, on the side it is on,
   * with its reason.
   */
  const pairMints = async (sides: readonly [Token, 'pay' | 'receive'][], fresh: boolean): Promise<MintsRead> => {
    const now = Date.now();
    const wanted = [...new Set(sides.filter(([t]) => t.mint !== net.usdcMint && readsMint(t)).map(([t]) => t.mint))];
    const kept = (m: string) => mintsRead.has(m) && now - mintsRead.get(m)!.at <= MINT_TTL_MS;
    // the mints kept are kept with an epoch read with them: without one, they are read again
    const stale = wanted.filter((m) => fresh || !kept(m) || !epochRead || now - epochRead.at > MINT_TTL_MS);
    const read = await readMints(rpc, stale.map((m) => address(m)));
    for (const [m, info] of read.mints) mintsRead.set(m, { at: now, info });
    if (read.epoch !== null) epochRead = { at: now, epoch: read.epoch };
    const epoch = read.mints.size ? read.epoch : (epochRead?.epoch ?? null);
    const out = new Map<Address, MintInfo | null>(wanted.map((m) => [address(m), mintsRead.get(m)!.info]));
    for (const [t, side] of sides) {
      if (!out.has(address(t.mint))) continue;
      const why = mintRefusalOf(out.get(address(t.mint))!, epoch);
      if (why) throw unsupportedRefusal({ ...t, unsupported: why }, side);
    }
    return { mints: out, epoch };
  };
  /** A side's UI multiplier from its mint as read (1 for a legacy mint or one not read). */
  const multiplierOf = (mints: ReadonlyMap<Address, MintInfo | null>, mint: string): number => {
    const m = mints.get(address(mint));
    return m && m.program === TOKEN_2022_PROGRAM ? uiMultiplier(m, Math.floor(Date.now() / 1000)) : 1;
  };
  /** The raw amount of each holding read by `balances`, by owner and mint. */
  const heldRaw = new Map<string, bigint>();
  /** The raw amount a quote asks for `owner`'s holding of `mint` (`heldRawOf`), its transfer fee counted. */
  const heldRawFor = (owner: string | null, mint: string, amount: bigint, fee: TransferFee | null): bigint =>
    heldRawOf(owner ? heldRaw.get(`${owner}|${mint}`) : undefined, amount, fee);
  /** The sizes of the accounts a quote counts SOL for: the buyer's output account and T's two, each at its mint's size as read. */
  const quoteAccountSizes = (mints: ReadonlyMap<Address, MintInfo | null>, payMint: string, receiveMint: string): QuoteAccountSizes => {
    const size = (m: string) => {
      const info = mints.get(address(m));
      return info ? tokenAccountSize(info) : TOKEN_ACCOUNT_SIZE;
    };
    return { output: size(receiveMint), authorityIn: size(payMint), authorityOut: size(receiveMint) };
  };
  /** Pairs whose swap was refused for its trace once signed, until when their next swaps start at the lowest `maxAccounts`. */
  const simpler = new Map<string, number>();
  /** What each buyer's wallet added to the last swap it signed (live/trace.ts `walletSeenOf`): the next prediction counts it. */
  const walletsSeen = new Map<string, WalletSeen>();
  const pairKey = (a: Address, b: Address) => `${a}|${b}`;

  const USDC: Token = {
    mint: net.usdcMint,
    symbol: 'USDC',
    name: 'USD Coin',
    decimals: 6,
    displayDecimals: 2,
    logo: '/tokens/usdc.webp',
    usdPrice: 1,
    liquidityUsd: null,
    verified: true,
    eligible: true,
  };
  known.set(USDC.mint, USDC);

  const remember = (tokens: Token[]) => {
    for (const t of tokens) known.set(t.mint, t);
    return tokens;
  };
  const fromApi = (list: ApiToken[]) => remember(list.map((t) => liveToken(t, net.usdcMint)).filter((t): t is Token => t !== null));

  /**
   * The last read of Fade's state for quotes, by wallet: in flight, or settled at `settledAt`. Quotes
   * asked meanwhile share it; the state it brings is kept (`quoteState`) unless a newer read started.
   */
  let quoteStateLoad: { owner: string | null; read: Promise<QuoteState>; pending: boolean; settledAt: number } | null = null;
  const loadQuoteState = (owner: string | null) => {
    const load = { owner, read: readQuoteState(rpc, net.program, owner, [RENT_SYSVAR]), pending: true, settledAt: 0 };
    quoteStateLoad = load;
    load.read.then(
      (s) => {
        load.pending = false;
        load.settledAt = Date.now();
        rent = rentOf(s);
        if (quoteStateLoad === load) quoteState = s;
      },
      (e: unknown) => {
        load.pending = false;
        load.settledAt = Date.now();
        // the proxy busy or switched off: nothing kept is quoted past it, the next quote reads and says so
        if (e instanceof SwapRefused && (e.kind === 'busy' || e.kind === 'paused')) quoteState = null;
      },
    );
    return load;
  };
  /** A read for `owner` in flight, or settled within QUOTE_STATE_RECENT_MS: it answers the next quote. */
  const recentLoad = (owner: string | null) => {
    const l = quoteStateLoad;
    return l && l.owner === owner && (l.pending || Date.now() - l.settledAt <= QUOTE_STATE_RECENT_MS) ? l : null;
  };
  /** Whether the kept state is `owner`'s and younger than `ms`. */
  const keptFor = (owner: string | null, ms: number) => !!quoteState && quoteState.owner === owner && Date.now() - quoteState.at <= ms;
  /** Fade's state for a quote to `owner`: the one kept (unless `fresh`), else the read in flight or just made, else a new read. */
  const quoteStateFor = (owner: string | null, fresh: boolean): Promise<QuoteState> => {
    if (!fresh && keptFor(owner, QUOTE_STATE_TTL_MS)) return Promise.resolve(quoteState!);
    return (recentLoad(owner) ?? loadQuoteState(owner)).read;
  };

  /** The swap's reads sent while a quote is shown to `owner` (`prefetch`), used once by his next swap. */
  let warm: { owner: string; at: number; reads: SwapReads; failed: boolean } | null = null;
  /** Swaps under way: no reads are sent ahead while one is, they would predate its entry. */
  let swapping = 0;
  const chainHint = () => quoteState?.activeChainId ?? null;
  const blockhashNow = () =>
    rpc
      .getLatestBlockhash({ commitment: 'confirmed' })
      .send()
      .then((r) => r.value);
  /** The reads a swap of `owner` starts from: those sent ahead when recent enough, else sent now. */
  const swapReads = (owner: string, buyer: Address): SwapReads => {
    const w = warm;
    warm = null;
    // never reads from before the tab was last hidden: the buyer may have funded his wallet meanwhile
    if (!w || w.failed || w.owner !== owner || Date.now() - w.at > WARM_MAX_AGE_MS || hiddenSince(w.at)) return startReads(rpc, net, buyer, chainHint());
    return readsFromWarm(w.reads, () => readOpenState(rpc, buyer, net, chainHint()), blockhashNow);
  };

  const legOf = (pay: Token, receive: Token) => (pay.mint === net.usdcMint ? 'usdcIn' : receive.mint === net.usdcMint ? 'usdcOut' : 'none');

  const keepToken = (ask: SwapAsk, token: string | null, stage: string | null, expiresAt: number | null) => {
    if (token && stage === 'quote' && expiresAt) signTokens.set(askKey(ask), { token, expiresAt });
  };

  /** A quote-stage token for this swap: the latest refresh quote's while it is valid, otherwise a new refresh's. */
  const quoteTokenFor = async (ask: SwapAsk): Promise<string> => {
    const kept = signTokens.get(askKey(ask));
    if (kept && kept.expiresAt - SIGN_TOKEN_MARGIN_SECS > Date.now() / 1000) return kept.token;
    const a = await afterBusy(() => fetchQuote(net.swapApiUrl, ask)).catch(refusedFrom);
    if (a.paused) throw new SwapRefused(SWAP_PAUSED, 'paused');
    keepToken(ask, a.signToken, a.signTokenStage, a.signTokenExpiresAt);
    if (!a.signToken || a.signTokenStage !== 'quote') throw new SwapRefused(BUSY, 'busy');
    return a.signToken;
  };

  /**
   * The build-stage token for this buyer: the fresh quote taken right before a signature, with the
   * quote-stage token. A fresh quote the Worker served from its cache issues none: refused as busy.
   */
  const buildTokenFor = async (ask: SwapAsk, taker: Address): Promise<string> => {
    const signToken = await quoteTokenFor(ask);
    const a = await afterBusy(() => fetchQuote(net.swapApiUrl, ask, { signToken, taker })).catch(refusedFrom);
    if (a.paused) throw new SwapRefused(SWAP_PAUSED, 'paused');
    if (!a.signToken || a.signTokenStage !== 'build') throw new SwapRefused(BUSY, 'busy');
    return a.signToken;
  };

  const engine: SwapEngine = {
    kind: 'live',
    needsV1: true,

    usdcMint: net.usdcMint,

    initialPair: [USDC, INITIAL_RECEIVE],

    popularTokens: async () => {
      const [pinned, top] = await Promise.all([fetchTokenSearch(net.swapApiUrl, PINNED_MINTS.join(',')), fetchTopTokens(net.swapApiUrl)]);
      const p = fromApi(pinned);
      const inOrder = PINNED_MINTS.map((m) => (m === net.usdcMint ? USDC : p.find((t) => t.mint === m))).filter((t): t is Token => !!t);
      const seen = new Set<string>();
      return [...inOrder, ...fromApi(top)].filter((t) => !seen.has(t.mint) && !!seen.add(t.mint));
    },

    searchTokens: async (query) => fromApi(await fetchTokenSearch(net.swapApiUrl, query.trim().slice(0, 64))),

    refreshTokens: async (tokens) => {
      const prices = await fetchPrices(net.swapApiUrl, tokens.map((t) => t.mint));
      return tokens.map((t) => (prices[t.mint] !== undefined && t.mint !== net.usdcMint ? { ...t, usdPrice: prices[t.mint] } : t));
    },

    // read on connect, after each swap, when the page comes back stale and when a token on screen
    // was never read (App), retried after a failure, never on a timer: the buyer's lamports and his
    // associated accounts of the tokens served so far, those on screen first
    balances: async (owner, first = []) => {
      const buyer = address(owner);
      // each under the program Jupiter lists the token under: a Token-2022 holding is that program's
      // account, and its mint is read in the same call (its UI multiplier from the chain, the one the
      // quote divides by, never the Worker's summary); at most 100 accounts in all
      const isT22 = (m: string) => known.get(m)?.tokenProgram === TOKEN_2022_PROGRAM;
      const mints: string[] = [];
      // the buyer, and the Clock with any Token-2022 mint (its epoch: the transfer fee in force)
      let room = 98;
      for (const m of new Set([...first.filter((x) => known.has(x)), ...known.keys()])) {
        if (m === SOL_MINT) continue;
        const cost = isT22(m) ? 2 : 1;
        if (cost > room) break;
        room -= cost;
        mints.push(m);
      }
      const programs = mints.map((m) => (isT22(m) ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM));
      const t22 = mints.filter(isT22);
      const atas = await Promise.all(mints.map((m, i) => findAta(buyer, address(m), programs[i])));
      const [lamports, ...rest] = await fetchEncodedAccounts(rpc, [buyer, ...atas, ...t22.map((m) => address(m)), ...(t22.length ? [CLOCK_SYSVAR] : [])]);
      const accounts = rest.slice(0, atas.length);
      const now = Date.now();
      const k = new Map<string, number>();
      const clock = t22.length ? rest[atas.length + t22.length] : null;
      const epoch = clock?.exists ? epochOfClock(new Uint8Array(clock.data)) : null;
      if (epoch !== null) epochRead = { at: now, epoch };
      for (const [i, a] of rest.slice(atas.length, atas.length + t22.length).entries()) {
        const info = a.exists ? parseMint(address(t22[i]), a.programAddress, new Uint8Array(a.data)) : null;
        mintsRead.set(t22[i], { at: now, info });
        k.set(t22[i], multiplierOf(new Map([[address(t22[i]), info]]), t22[i]));
      }
      const out: Balances = { [SOL_MINT]: lamports.exists ? Number(lamports.lamports) / 1e9 : 0 };
      for (const [i, a] of accounts.entries()) {
        const amount = a.exists && a.programAddress === programs[i] ? tokenAmount(new Uint8Array(a.data)) : null;
        const t = known.get(mints[i])!;
        out[mints[i]] = amount === null ? 0 : (Number(amount) / 10 ** t.decimals) * (k.get(mints[i]) ?? 1);
        if (amount === null) heldRaw.delete(`${owner}|${mints[i]}`);
        else heldRaw.set(`${owner}|${mints[i]}`, amount);
      }
      return out;
    },

    // read as the token picker opens (App), at most once per balances read: the buyer's SPL Token
    // accounts, their mint and amount only, each counted only when it is his associated account (the
    // one a swap pays from, as `balances` reads it); the tokens not served so far described by one
    // Worker search of their mints. Token-2022 accounts are not read yet (the Worker's RPC pins
    // getTokenAccountsByOwner to SPL Token): a held Token-2022 token is found by search, not listed first.
    heldTokens: async (owner): Promise<HeldTokens> => {
      const buyer = address(owner);
      const { value } = await rpc.getTokenAccountsByOwner(buyer, { programId: TOKEN_PROGRAM }, { encoding: 'base64', dataSlice: { offset: 0, length: 72 } }).send();
      const b64 = getBase64Encoder();
      const mintOf = getAddressDecoder();
      const held = value.flatMap(({ pubkey, account }) => {
        const data = new Uint8Array(b64.encode(account.data[0]));
        const amount = tokenAmount(data);
        const mint = data.length >= 32 ? mintOf.decode(data.subarray(0, 32)) : null;
        return amount && mint && mint !== SOL_MINT ? [{ pubkey, mint, amount }] : [];
      });
      const atas = await Promise.all(held.map((h) => findAta(buyer, h.mint)));
      const amounts = new Map<string, bigint>();
      for (const [i, h] of held.entries()) if (h.pubkey === atas[i]) amounts.set(h.mint, h.amount);
      const unknown = [...amounts.keys()].filter((m) => !known.has(m)).sort().slice(0, HELD_DESCRIBED_MAX);
      const described = new Map<string, Token>();
      if (unknown.length) {
        const found = await fetchTokenSearch(net.swapApiUrl, unknown.join(',')).catch(() => [] as ApiToken[]);
        for (const t of found) {
          const token = amounts.has(t.id) ? liveToken(t, net.usdcMint) : null;
          if (token) described.set(token.mint, token);
        }
      }
      const tokens: Token[] = [];
      const balances: Balances = {};
      for (const [mint, amount] of amounts) {
        const seen = known.get(mint) ?? described.get(mint);
        const shown = seen ? heldShown(seen) : null;
        if (!shown) continue;
        if (!known.has(mint)) known.set(mint, shown);
        tokens.push(shown);
        balances[mint] = Number(amount) / 10 ** shown.decimals;
      }
      return { tokens, balances };
    },

    quote: async (pay, receive, inAmount, owner, options): Promise<Quote | null> => {
      const leg = legOf(pay, receive);
      for (const t of leg === 'usdcIn' ? [receive] : leg === 'usdcOut' ? [pay] : [pay, receive]) if (!t.eligible) throw unsupportedRefusal(t, t === pay ? 'pay' : 'receive');
      if (units(inAmount, pay.decimals) <= 0n) return null;
      // the kill switch shows at once, whatever the RPC answers
      const paused = (a: QuoteAnswer): Extract<QuoteAnswer, { paused: false }> => {
        if (a.paused) throw new SwapRefused(SWAP_PAUSED, 'paused');
        return a;
      };
      const askFor = (amount: bigint): SwapAsk => ({ inputMint: address(pay.mint), outputMint: address(receive.mint), amount, slippageBps: SLIPPAGE_BPS, maxAccounts: MAX_ACCOUNTS_TRIES[0] });
      // a Token-2022 side's mint, from the chain (kept MINT_TTL_MS): refused here by the policy,
      // and its UI multiplier for the amounts shown; nothing read for a legacy pair. A read that
      // fails (the RPC busy, off or failing) waits for the Worker's answer to the same pair, at the
      // multiplier the Worker served: the kill switch wins over it, as over the state read below
      const { mints, epoch } = await pairMints([[pay, 'pay'], [receive, 'receive']], false).catch(async (e: unknown) => {
        if (e instanceof SwapRefused && e.why?.kind === 'unsupported') throw e;
        const raw = units(inAmount / (pay.uiMultiplier ?? 1), pay.decimals);
        const a = raw > 0n ? await fetchQuote(net.swapApiUrl, askFor(raw)).catch(refusedFrom).then(paused).catch((x: unknown) => x) : null;
        throw a instanceof SwapRefused && a.kind === 'paused' && a.userMessage === SWAP_PAUSED ? a : e;
      });
      const kIn = multiplierOf(mints, pay.mint);
      const kOut = multiplierOf(mints, receive.mint);
      // a side's transfer fee in force (a Token-2022 mint with the extension): what leaves the
      // wallet is the amount grossed up, and what arrives is already net of it in Jupiter's quote
      const payFee = feeInForce(mints.get(address(pay.mint)), epoch);
      const receiveFee = feeInForce(mints.get(address(receive.mint)), epoch);
      const amount = heldRawFor(owner ?? null, pay.mint, units(inAmount / kIn, pay.decimals), payFee);
      if (amount <= 0n) return null;
      const ask = askFor(amount);
      const answer = fetchQuote(net.swapApiUrl, ask).catch(refusedFrom).then(paused);
      // no USDC side: the conversion that would pay an entry of 1 % (the probe, D-4), which also
      // values the swap: the least USDC its 1.005 % of the input brings, scaled to the whole
      const probeAsk: SwapAsk | null = leg === 'none' ? { inputMint: address(pay.mint), outputMint: address(net.usdcMint), amount: conversionProbe(amount), slippageBps: SLIPPAGE_BPS, maxAccounts: TWO_ROUTE_TRIES[0].conversion } : null;
      const probe = probeAsk ? fetchQuote(net.swapApiUrl, probeAsk).catch(refusedFrom).then(paused) : null;
      // an RPC failure waits for the Worker's answer (8 s at most): the kill switch wins over it
      const read = quoteStateFor(owner ?? null, options?.fresh === true).catch(async (e: unknown) => {
        const a = await answer.catch((x: unknown) => x);
        throw a instanceof SwapRefused && a.kind === 'paused' ? a : e;
      });
      const [s, a, c] = await Promise.all([read, answer, probe]);
      keepToken(ask, a.signToken, a.signTokenStage, a.signTokenExpiresAt);
      if (probeAsk && c) keepToken(probeAsk, c.signToken, c.signTokenStage, c.signTokenExpiresAt);
      const q = a.quote;
      const outAmount = (Number(q.outAmount) / 10 ** receive.decimals) * kOut;
      // the minimum shown: the quote's own less a tenth of a percent, the most a build asked seconds
      // later may fall under the quote's own (jupiterCheck.ts `MIN_OUT_TOLERANCE_BPS`)
      const minOut = shownMinimumOf(q.otherAmountThreshold);
      // a received token whose own fee leaves nothing to receive (a rate near 100 %): the buyer would
      // pay the entry for no output, so the quote is not offered
      if (receiveFee && receiveFee.bps > 0 && minOut <= 0n) throw new SwapRefused(tokenFeeTakesAll(receive.symbol), 'refused', null, null, 'token-fee-takes-all');
      // the swap's value: the USDC paid in at face, or the least USDC it delivers (the minimum shown),
      // or (no USDC side) the least USDC the probe's share of the input brings, scaled to the whole
      const value = leg === 'usdcIn' ? amount : leg === 'usdcOut' ? minOut : valueFromProbe(c!.quote.otherAmountThreshold);
      // the probe is never executed when the buyer pays the entry from USDC he holds: its value is
      // held to an independent figure (the input at its USD price, or the main route's minimum out
      // at the output's), at most 5 % above it, or the quote is refused (finding 1, PR #28)
      // a scaled side (UI multiplier k other than 1): whether Jupiter's USD price is per UI unit or
      // per unscaled unit is not confirmed (no recording of such a mint yet), so the reference takes
      // the smaller of the two amounts: the bound is never looser than 5 %, whichever it is
      // a received token with a transfer fee: its minimum is net of the fee, so the reference takes
      // it gross, and the 5 % bound measures the market, not the token's fee; grossed up exactly
      // (`grossFor`, the per-transfer cap counted), never by the rate alone, which a high rate with a
      // low cap would turn into a reference far above what the route delivers (review of PR #82)
      const minOutGross = receiveFee ? grossFor(BigInt(q.otherAmountThreshold), receiveFee) : BigInt(q.otherAmountThreshold);
      if (leg === 'none' && !probeWithinReference(value, probeReference(referenceAmount(inAmount, kIn), pay.usdPrice, referenceAmount((Number(minOutGross) / 10 ** receive.decimals) * kOut, kOut), receive.usdPrice))) throw new SwapRefused(PRICE_UNCHECKED, 'refused', null, { kind: 'priceUnchecked' });
      // the fees shown: into the swap authority on top of the amount (the buyer's own, on top of a
      // direct swap), and what the received token withheld before delivery (already deducted)
      // a fee so high on so large an amount that no instruction can carry the move with its fee
      // (the gross past u64), with the conversion's part on top (no USDC side, about 1 %)
      if (payFee && payFee.bps > 0 && grossTooLarge(amount + amount / 50n, payFee)) throw new SwapRefused(tokenFeeTooHigh(pay.symbol), 'refused', null, null, 'token-fee-too-high');
      const debit = payFee ? grossFor(amount, payFee) : amount;
      const receivedGross = receiveFee ? grossFor(BigInt(q.outAmount), receiveFee) : 0n;
      // the setting a side's issuer scheduled for a later epoch, when its rate differs (display only:
      // the swap is priced and pinned at the fee in force)
      // and whether no one can change the fee any more (no fee authority: the sheet says so)
      const scheduled = (mint: string): { nextBps?: number; fixed?: true } => {
        const m = mints.get(address(mint));
        const next = m && epoch !== null ? transferFeeNext(m, epoch) : null;
        const now = m && epoch !== null ? transferFeeAt(m, epoch) : null;
        return { ...(next && now && next.bps !== now.bps ? { nextBps: next.bps } : {}), ...(m && transferFeeFixed(m) ? { fixed: true as const } : {}) };
      };
      // a side whose issuer can move or burn the token in any account (display only)
      const delegated = (mint: string) => {
        const m = mints.get(address(mint));
        return !!m && m.program === TOKEN_2022_PROGRAM && hasPermanentDelegate(m);
      };
      const permanentDelegate = { pay: delegated(pay.mint), receive: delegated(receive.mint) };
      const transferFee =
        payFee || receiveFee
          ? {
              ...(payFee ? { pay: { bps: payFee.bps, max: payFee.max, maxAmount: (Number(payFee.max) / 10 ** pay.decimals) * kIn, amount: (Number(feeOf(debit, payFee)) / 10 ** pay.decimals) * kIn, ...scheduled(pay.mint) } } : {}),
              ...(receiveFee ? { receive: { bps: receiveFee.bps, maxAmount: (Number(receiveFee.max) / 10 ** receive.decimals) * kOut, amount: (Number(receivedGross - BigInt(q.outAmount)) / 10 ** receive.decimals) * kOut, ...scheduled(receive.mint) } } : {}),
            }
          : null;
      const shown: Quote = {
        pay,
        receive,
        inAmount,
        outAmount,
        outUsd: leg === 'usdcOut' ? outAmount : receive.usdPrice !== null ? outAmount * receive.usdPrice : null,
        minOut: (Number(minOut) / 10 ** receive.decimals) * kOut,
        slippageBps: SLIPPAGE_BPS,
        priceImpactPct: q.priceImpactPct,
        networkFeeSol: NETWORK_FEE_SOL,
        solNeededSol: solNeededOf(s, quoteAccountSizes(mints, pay.mint, receive.mint)),
        usd: usdc(value),
        rate: outAmount / inAmount,
        route: [...new Set(q.labels)].slice(0, 3).join(' · ') || 'Jupiter',
        value,
        limits: s.limits,
        refusal: s.closed ? PAUSED : null,
        conversion: c
          ? { inAmount: (Number(c.quote.inAmount) / 10 ** pay.decimals) * kIn, priceImpactPct: c.quote.priceImpactPct, route: [...new Set(c.quote.labels)].slice(0, 3).join(' · ') || 'Jupiter' }
          : null,
        ...(transferFee ? { transferFee, debit: (Number(debit) / 10 ** pay.decimals) * kIn } : {}),
        ...(permanentDelegate.pay || permanentDelegate.receive ? { permanentDelegate } : {}),
      };
      shownMinOuts.set(shown, minOut);
      feesShown.set(shown, {
        pay: `${feeKey(payFee)}|${scheduledFeeKey(mints.get(address(pay.mint)), epoch)}`,
        receive: `${feeKey(receiveFee)}|${scheduledFeeKey(mints.get(address(receive.mint)), epoch)}`,
      });
      amountsIn.set(shown, amount);
      if (c) probes.set(shown, c.quote.inAmount);
      return shown;
    },

    swap: async (request, onPhase: (phase: SwapPhase) => void): Promise<SwapResult> => {
      // a wallet without signTransaction is refused before any Worker call; one that does not declare
      // v1 is asked all the same (a declaration is a hint: Solflare signs v1 without declaring it),
      // and its failure to sign reads as NO_V1 (`signRefusal`), never as a route too large
      const versionRefused = walletVersionRefusal(request.versions);
      if (versionRefused) throw versionRefused;
      const q = request.quote;
      const buyer = address(request.owner);
      const leg = legOf(q.pay, q.receive);
      const inputMint = address(q.pay.mint);
      const outputMint = address(q.receive.mint);
      const amountIn = amountsIn.get(q) ?? units(q.inAmount, q.pay.decimals);
      // the least the screen promised: the minimum received it showed
      const shownMinOut = shownMinOuts.get(q);
      if (shownMinOut === undefined) throw new SwapRefused(QUOTE_GONE);
      const probeIn = probes.get(q);
      if (leg === 'none' && probeIn === undefined) throw new SwapRefused(QUOTE_GONE);

      onPhase('signing');
      // v1 whatever the wallet declares (SIMD-0385, no lookup table of ours ever): a swap with its
      // entry and the swap authority's closes fits in no other (M4: "v0 never fits")
      const version = 1;
      // the ephemeral swap authority (docs/architecture.md §5): a fresh Ed25519 key per swap,
      // non-extractable, in this page's memory only; Jupiter's only user, so no route ever holds
      // the buyer's signature
      const authority = await generateKeyPairSigner();
      const T = authority.address;
      // sent at once, not one after the other: the live read and a blockhash (what prepareOpen needs
      // once the route is built) while the swap's build-stage token and Jupiter's route are fetched;
      // sent while the quote was shown when they are recent (`prefetch`), so the route waits on neither
      let reads = swapReads(request.owner, buyer);
      const mainAsk: SwapAsk = { inputMint, outputMint, amount: amountIn, slippageBps: SLIPPAGE_BPS, maxAccounts: MAX_ACCOUNTS_TRIES[0] };
      // a USDC side: the token now; no USDC side, once the entry's payment is known (a refusal there spends none)
      let mainToken: Promise<string> | null = leg === 'none' ? null : buildTokenFor(mainAsk, T);
      mainToken?.catch(() => undefined);
      // a Token-2022 side's mint read again from the chain, whatever the quote read, sent now beside
      // the build token and the USDC read (awaited below, before anything is built)
      const pairRead = pairMints([[q.pay, 'pay'], [q.receive, 'receive']], true);
      pairRead.catch(() => undefined);
      // no USDC side (D-4): the entry paid from the USDC he holds when it covers the cost (today's
      // shape, the entry first), otherwise by a conversion of part of the input into his own USDC
      // account, a second route in the same transaction, sized for the entry the screen shows
      let conversionIn: bigint | null = null;
      if (leg === 'none') {
        const shown = planEntry(q.value, request.shape, q.limits);
        if (!shown.ok) throw new SwapRefused(CANNOT_ATTACH);
        const [held] = await fetchEncodedAccounts(rpc, [await findAta(buyer, address(net.usdcMint))]);
        const usdcHeld = held.exists && held.programAddress === TOKEN_PROGRAM ? (tokenAmount(new Uint8Array(held.data)) ?? 0n) : 0n;
        const paidBy = usdcHeld < shown.cost ? 'conversion' : 'usdc';
        // what he signs is what the screen showed: his USDC read at connect may have moved since
        if (request.entryPaidBy !== undefined && request.entryPaidBy !== paidBy) throw new SwapRefused(USDC_MOVED);
        if (paidBy === 'conversion') {
          conversionIn = conversionFor(probeIn!, q.value, shown.cost);
        }
      }
      // a Token-2022 side's mint read again from the chain, whatever the quote read: refused by the
      // policy now (a hook set, a fee raised, a pause since the quote), and the program each side's
      // accounts are derived under, the verifier's and the preflight's too. A side the swap does
      // not read is held to the legacy SPL Token program: a Token-2022 mint there is refused at its slot
      const sidesRead = await pairRead;
      const tokenPrograms = tokenProgramsOf([...sidesRead.mints.values()].filter((m): m is MintInfo => m !== null), sidesRead.epoch);
      // a transfer fee changed since the quote shown (a new setting in force): its amounts are no
      // longer what the screen shows, so the screen quotes again
      // the rate and the per-transfer cap both: a new setting at the same rate but another cap
      // changes the fee charged on the amount shown
      // and a fee above 5 % scheduled since (or changed): the screen quotes again, so its warning shows
      const shownFees = feesShown.get(q) ?? { pay: `${feeKey(null)}|none`, receive: `${feeKey(null)}|none` };
      const feeNow = (mint: Address) => `${feeKey(tokenPrograms.get(mint)?.transferFee ?? null)}|${scheduledFeeKey(sidesRead.mints.get(mint), sidesRead.epoch)}`;
      if (feeNow(inputMint) !== shownFees.pay || feeNow(outputMint) !== shownFees.receive) throw new SwapRefused(TOKEN_FEE_CHANGED, 'refused', null, null, 'token-fee-changed');
      // the move into the swap with its fee past what an instruction carries: refused with its reason
      const inFee = tokenPrograms.get(inputMint)?.transferFee ?? null;
      if (inFee && inFee.bps > 0 && grossTooLarge(amountIn + (conversionIn ?? 0n), inFee)) throw new SwapRefused(tokenFeeTooHigh(q.pay.symbol), 'refused', null, null, 'token-fee-too-high');
      // the output straight to the buyer's own account: his account of the output mint (under its
      // program), or his wSOL account
      const destination = await findAta(buyer, outputMint, programOf(tokenPrograms, outputMint));
      const buyerUsdc = await findAta(buyer, address(net.usdcMint));
      let prepared: Awaited<ReturnType<typeof prepareOpen>> | null = null;
      let microLamports = MICRO_LAMPORTS;
      // the build-stage tokens bind the pair, amount, slippage, caller and taker, not maxAccounts:
      // the lower retry reuses them (the swap's, and the conversion's)
      let signToken: string | null = null;
      let conversionToken: string | null = null;
      let intermediates: Address[] = [];
      let conversionMinOut = 0n;
      let sideOptions: Parameters<typeof authoritySide>[1] | null = null;
      /** The last build's token programs: the pair's, and those of the Token-2022 intermediates it opens for T. */
      let attemptPrograms: TokenPrograms = tokenPrograms;
      let lastBuild: Parameters<typeof authoritySide>[0] | null = null;
      const attempt = async (maxAccounts: number) => {
        const ask: SwapAsk = { inputMint, outputMint, amount: amountIn, slippageBps: SLIPPAGE_BPS, maxAccounts };
        signToken ??= await (mainToken ??= buildTokenFor(ask, T));
        const build = await afterBusy(() => fetchBuild(net.swapApiUrl, { ...ask, taker: T, transactionVersion: version, signToken: signToken!, destinationTokenAccount: destination })).catch(refusedFrom);
        const jup = readJupiterSwap(new Uint8Array(build.swap.data ?? []));
        if (!jup || build.swap.programAddress !== JUPITER_PROGRAM) throw new SwapRefused(ROUTE_UNCHECKED);
        // "the price moved" only when the build guarantees less than the minimum shown, never on its
        // quoted amount alone; both minimums rounded as Jupiter rounds them (`minOutOf`). The minimum
        // shown already sits a tenth of a percent under the quote's own (`shownMinimumOf`), so a
        // build re-quoted seconds later within that margin goes ahead; one beyond it is refused, and
        // the screen quotes again and shows the new quote: the minimum shown is a promise
        if (belowShownMinimum(jup, shownMinOut)) throw new SwapRefused(PRICE_MOVED);
        // the conversion's build, under the same T, its output the buyer's own USDC account
        let conversion: NonNullable<Parameters<typeof authoritySide>[1]['conversion']> | undefined;
        let conversionIntermediates: Address[] = [];
        if (conversionIn !== null) {
          const convAsk: SwapAsk = { inputMint, outputMint: address(net.usdcMint), amount: conversionIn, slippageBps: SLIPPAGE_BPS, maxAccounts: TWO_ROUTE_TRIES.find((t) => t.main === maxAccounts)!.conversion };
          conversionToken ??= await buildTokenFor(convAsk, T);
          const cb = await afterBusy(() => fetchBuild(net.swapApiUrl, { ...convAsk, taker: T, transactionVersion: version, signToken: conversionToken!, destinationTokenAccount: buyerUsdc })).catch(refusedFrom);
          const cj = readJupiterSwap(new Uint8Array(cb.swap.data ?? []));
          if (!cj || cb.swap.programAddress !== JUPITER_PROGRAM) throw new SwapRefused(ROUTE_UNCHECKED);
          conversionMinOut = cj.minOut;
          // the conversion's minimum the verifier holds it to: the entry's cost, checked there
          conversion = { build: cb, amountIn: conversionIn, shownMinOut: 0n };
          conversionIntermediates = intermediatesOf(cb, { inputMint, outputMint: address(net.usdcMint) });
        }
        // USDC out: the entry is sized on the least USDC the swap delivers, never above what was
        // shown; no USDC side: on the value shown
        const value = leg === 'usdcIn' ? amountIn : leg === 'usdcOut' ? (jup.minOut < q.value ? jup.minOut : q.value) : q.value;
        // Jupiter's unit price, capped well below the verifier's hard bound
        if (build.computeUnitPrice !== null) microLamports = build.computeUnitPrice < MAX_BUILD_MICRO_LAMPORTS ? build.computeUnitPrice : MAX_BUILD_MICRO_LAMPORTS;
        intermediates = [...new Set([...intermediatesOf(build, { inputMint, outputMint }), ...conversionIntermediates])];
        // a route through a Token-2022 token (an intermediate, such as PYUSD between two others,
        // whose account Jupiter opens for T under Token-2022): its mint read from the chain now and
        // held to the same policy; allowed, added to this build's programs, so T's account of it is
        // created, funded at its size and closed under Token-2022. One the chain does not confirm
        // (an SPL mint, or none) stays SPL Token's, and the verifier refuses its account
        const extra = token2022OpenedFor([build, ...(conversion ? [conversion.build] : [])], T).filter((m) => m !== inputMint && m !== outputMint && !tokenPrograms.has(m));
        attemptPrograms = tokenPrograms;
        if (extra.length) {
          const read = await readMints(rpc, extra);
          for (const info of read.mints.values()) {
            // held to the route cap: the buyer never picked this token and the screen names neither it nor its fee
            const why = info && info.program === TOKEN_2022_PROGRAM ? mintPolicy(info, read.epoch, MAX_ROUTE_TRANSFER_FEE_BPS) : null;
            if (why) return { prepared: { ok: false, refusal: 'verifier', detail: `the route goes through a Token-2022 token the policy refuses (${why})` } as Prepared, final: undefined };
          }
          attemptPrograms = new Map([...tokenPrograms, ...tokenProgramsOf([...read.mints.values()].filter((m): m is MintInfo => m !== null), read.epoch, MAX_ROUTE_TRANSFER_FEE_BPS)]);
        }
        const routePrograms = attemptPrograms;
        const options: Parameters<typeof authoritySide>[1] = {
          rent: rentData(),
          leg,
          buyer,
          authority: T,
          inputMint,
          outputMint,
          amountIn,
          shownMinOut,
          usdcMint: net.usdcMint,
          knownMints: [...known.keys()].map((m) => address(m)),
          ...(conversion ? { conversion } : {}),
          ...(routePrograms.size ? { tokenPrograms: routePrograms } : {}),
        };
        sideOptions = options;
        lastBuild = build;
        // the probe: what the pre-sign simulation runs, to measure T's rest and the input left in it
        const side = await authoritySide(build, { ...options, probe: true });
        // the reads taken at the tap (sent then, or ahead while the quote was shown), unless a busy
        // Worker or a retry has held the build back over READS_FRESH_MS since the tap: then sent again
        reads = freshReads(reads, rpc, net, buyer, chainHint());
        const p = await prepareOpen(rpc, net, buyer, { value, shape: request.shape, version, side, computeUnits: SIMULATION_UNITS, microLamports, reads });
        // the final shape (T's closes and a sweep, a fixed size whatever its amount), before any simulation
        return { prepared: p, final: p.ok ? () => finalAuthorityComposition(build, options, p, { unitsConsumed: BigInt(SIMULATION_UNITS), sweepLamports: 0n }) : undefined };
      };
      const allTries: readonly number[] = conversionIn !== null ? TWO_ROUTE_TRIES.map((t) => t.main) : MAX_ACCOUNTS_TRIES;
      // a pair just refused for its trace once signed starts at the simpler route
      const pair = pairKey(inputMint, outputMint);
      const tries = (simpler.get(pair) ?? 0) > Date.now() ? allTries.slice(-1) : allTries;
      // the build, its checks and the pre-sign simulation; built again lower when the trace it
      // predicts would not fit with the wallet's assertions (`fitTrace`, live/trace.ts)
      let builtAt = tries[0];
      const tracked = async (maxAccounts: number) => {
        builtAt = maxAccounts;
        return attempt(maxAccounts);
      };
      const run = async (from: readonly number[]) => {
        prepared = await prepareWithinLimits(from, tracked);
        const p = prepared!;
        if (!p.ok) throw prepareRefusal(p.refusal, p.refusal === 'verifier' ? routeRefusal(p.detail) : CANNOT_ATTACH);
        if (planMoved(planEntry(q.value, request.shape, q.limits), p.plan)) throw new SwapRefused(LIMITS_MOVED);
        const usdcHeld = p.state.buyerUsdcAmount ?? 0n;
        if (leg === 'usdcIn' && usdcHeld < amountIn + p.plan.cost) throw new SwapRefused(NOT_ENOUGH_USDC);
        if (leg === 'none' && conversionIn === null && usdcHeld < p.plan.cost) throw new SwapRefused(NOT_ENOUGH_USDC);

        // the probe simulated once, unsigned (the transaction without T's closes and sweep, which
        // `final` adds with the amount it measures): it invokes only known programs, it must succeed,
        // it moves only what the screen shows, and it sets the compute limit signed
        // (live/preflight.ts); the bytes signed are first run by the RPC's preflight at the send
        const done = await preflightAndFinal(rpc, p, lastBuild!, sideOptions!, {
          program: net.program,
          usdcMint: net.usdcMint,
          leg,
          inputMint,
          outputMint,
          intermediates,
          amountIn,
          minOut: shownMinOut,
          ...(conversionIn !== null ? { conversion: { amountIn: conversionIn, minOut: conversionMinOut } } : {}),
          ...(attemptPrograms.size ? { tokenPrograms: attemptPrograms } : {}),
        }, walletsSeen.get(request.owner) ?? null);
        // Fade's own refusal of the entry, from the simulation, in its words; nothing is signed
        if (!done.ok) throw new SwapRefused(swapRefusal(done));
        return { maxAccounts: builtAt, done: { ...done, p } };
      };
      const done = await fitTrace(tries, run);
      const p = done.p;
      const final = done.final;

      request.onNetworkFee?.(Number(networkFeeOf(final.composed)) / 1e9);
      // the wallet signs first (signTransaction only), T's slot empty: the order Phantom documents
      // for a transaction with several signers, and the one it simulates. Asked to sign a message T
      // had signed first (10 December 2026), Phantom blocked every swap as "This dApp could be
      // malicious" (docs/architecture.md §5)
      const signed = await request.signTransaction(final.composed.wire).catch((e: unknown) => {
        throw signRefusal(e, request.versions);
      });
      // what the wallet returned, held to what was built: only the changes of an explicit allowlist
      // (a refreshed blockhash, its own budget within bounds, Lighthouse assertions), its budget no
      // lower than the simulation measured; anything else is refused, nothing signed by T or sent
      const check = await verifyWalletFirst(signed, final.composed, { buyer, authority: T }, budgetFloorsOf(done.pf));
      if (!check.ok) throw signedRefusal(check.code);
      // what this wallet added, remembered for its next prediction (an assertion more than Phantom's
      // full mode, or none at all)
      const seen = walletSeenOf({ built: final.composed.instructions.length, returned: check.checked.instructions, writable: writableCountOf(final.composed.messageBytes) });
      walletsSeen.set(request.owner, seen);
      // a trace found full from here on: the pair's next swaps start at the simpler route only when
      // this one was built above it (`traceOverMessage` says so, or does not promise it)
      const simplerNext = builtAt > allTries[allTries.length - 1];
      const traceOver = () => {
        if (simplerNext) simpler.set(pair, Date.now() + SIMPLER_ROUTE_MS);
        return traceOverMessage(seen, simplerNext);
      };
      // the trace of the bytes the wallet returned, its assertions counted exactly: over the limit,
      // the transaction would fail, so T does not sign it and nothing is sent
      if (done.pf.innerInstructions !== null) {
        const trace = signedTrace({ instructions: check.checked.instructions.length, inner: done.pf.innerInstructions });
        if (overTrace(trace)) throw new SwapRefused(traceOver(), 'refused', null, null, `trace-over-limit-signed (${trace} of ${INSTRUCTION_TRACE_LIMIT})`);
      }
      // then T, over the message the wallet returned, as it is: the bytes sent are the wallet's with T's signature
      const both = await signAsAuthority(check.checked, authority.keyPair, T);
      if (!both) throw new SwapRefused(AUTHORITY_FAILED);
      // the network fee the bytes sent pay: the wallet's priority fee when it set its own
      request.onNetworkFee?.(Number(check.checked.networkFeeLamports) / 1e9);

      onPhase('confirming');
      // the first send, with the RPC's preflight on (live/send.ts): a refusal forwarded nothing. The
      // proxy's busy or kill switch answer forwarded nothing either; any other failure may have
      const first = await sendFirst(rpc, both, { instructions: check.checked.instructions, program: net.program }).catch((e: unknown) => {
        throw e instanceof SwapRefused && e.kind !== 'offline' ? e : new SwapRefused(SENT_UNKNOWN);
      });
      if (!first.sent) throw sendRefusal(first, inputMint === SOL_MINT, leg === 'usdcIn', traceFull(first) ? traceOver() : undefined);
      // the transaction's id is the buyer's signature in the bytes sent, whatever blockhash they carry:
      // every status read, resend and result below follows those bytes, never the blockhash built
      const signature = check.checked.signature;
      const shape = shapeById(p.plan.shape);
      legs.add(request.owner, p.entry, {
        paySymbol: q.pay.symbol,
        payDecimals: q.pay.displayDecimals,
        inAmount: q.inAmount,
        receiveSymbol: q.receive.symbol,
        receiveDecimals: q.receive.displayDecimals,
        outAmount: q.outAmount,
        shape: shape.id,
        odds: p.plan.odds,
      });
      const base = {
        id: p.entry,
        quote: q,
        shape: shape.id,
        odds: p.plan.odds,
        costUsdc: usdc(p.plan.cost),
        // no points on mainnet until Fade launches them there (src/features.ts)
        points: null,
        proofUrl: net.explorer(signature),
      };
      // the same bytes, the wallet's blockhash in them, sent again while the swap is not seen landed
      // (results.ts RESENDS), without preflight: the first send's ran on these very bytes
      return followResult(rpc, net, request.owner, p.entry, signature, base, onPhase, () => sendChecked(rpc, both));
    },

    // no Fade Swap figures until the index serves swap entries (gap G3): nothing invented
    stats: async () => null,

    history: (owner, cursor, filter) => historyPage(net, legs.read(owner), owner, cursor, filter),

    // at the wallet's connect and as the buyer types (App): the read the quote after the typing
    // delay would wait for, started now; nothing when the kept one is recent or a read is under way
    warmQuote: (owner) => {
      if (keptFor(owner, QUOTE_STATE_WARM_MS) || recentLoad(owner)) return;
      loadQuoteState(owner).read.catch(() => undefined);
    },

    prefetch: (owner) => {
      if (swapping > 0) return;
      if (warm && !warm.failed && warm.owner === owner && Date.now() - warm.at < WARM_REFRESH_MS - 2_000 && !hiddenSince(warm.at)) return;
      const entry = { owner, at: Date.now(), reads: startReads(rpc, net, address(owner), chainHint()), failed: false };
      const failed = () => {
        entry.failed = true;
      };
      entry.reads.state.catch(failed);
      entry.reads.blockhash.catch(failed);
      warm = entry;
    },
  };
  // reads sent ahead never span a swap: none while one is under way, and those sent before it are its
  // own; after it, the next quote reads Fade's state again (the entry may have changed the buyer's
  // record, a refusal says the state moved)
  const swapOnce = engine.swap;
  engine.swap = async (request, onPhase) => {
    swapping++;
    try {
      return await swapOnce(request, onPhase);
    } finally {
      swapping--;
      warm = null;
      quoteState = null;
      quoteStateLoad = null;
    }
  };
  return engine;
};
