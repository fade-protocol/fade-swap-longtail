// The states a mainnet swap can end in before it lands (docs/architecture.md §4, M6), each with one
// readable message: the Worker's kill switch and its busy answer, a network outage, a token the
// swap cannot carry, Fade's program refusing the entry in the pre-sign simulation, the wallet's answers and
// the engine's own refusals. In every message here a reward is never promised and there is no em
// dash. `states.test.ts` holds each one to the
// bundle check's rules, and `ui/SwapScreen.states.test.tsx` renders each state from the engine's
// answer.
import {
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  isSolanaError,
} from '@solana/kit';
import {
  FADE_ERROR__ACCOUNT_NOT_ENOUGH_KEYS,
  FADE_ERROR__ALREADY_FULFILLED,
  FADE_ERROR__APP_SHARE_TOO_HIGH,
  FADE_ERROR__BELOW_MINIMUM,
  FADE_ERROR__CHAIN_ACTIVATION_PENDING,
  FADE_ERROR__CHAIN_EXHAUSTED,
  FADE_ERROR__CHAIN_HALTED,
  FADE_ERROR__CHAIN_LENGTH_OUT_OF_RANGE,
  FADE_ERROR__CHAIN_NOT_ACTIVE,
  FADE_ERROR__CHAIN_OUTSTANDING,
  FADE_ERROR__CHAIN_QUEUE_FULL,
  FADE_ERROR__CHANGE_NOT_DUE,
  FADE_ERROR__CONFIG_VERSION,
  FADE_ERROR__COST_BOUNDS,
  FADE_ERROR__COUNCIL_TRANSFER_NOT_DUE,
  FADE_ERROR__CRANK_FEE_ABOVE_MAX,
  FADE_ERROR__CR_HALTS_UNACKNOWLEDGED,
  FADE_ERROR__CR_HALT_OUTSTANDING,
  FADE_ERROR__CR_REOPEN_NOT_DUE,
  FADE_ERROR__CR_REOPEN_NO_CHAIN,
  FADE_ERROR__CR_REOPEN_PENDING,
  FADE_ERROR__CR_ROUTE_CLOSED,
  FADE_ERROR__CR_ROUTE_OPEN,
  FADE_ERROR__DEPOSIT_CAP_REACHED,
  FADE_ERROR__DESTINATION_UNUSABLE,
  FADE_ERROR__DRAWDOWN_BREAKER,
  FADE_ERROR__ENTROPY_STILL_PROVEN,
  FADE_ERROR__ENTROPY_UNAVAILABLE,
  FADE_ERROR__ENTROPY_UNRECORDED,
  FADE_ERROR__ENTRY_SETTLEABLE,
  FADE_ERROR__EPOCH_NOT_CLOSED,
  FADE_ERROR__FIRST_DEPOSIT_TOO_SMALL,
  FADE_ERROR__FORBIDDEN_COMPOSITION,
  FADE_ERROR__GLOBAL_EXPOSURE,
  FADE_ERROR__GUARDIAN_CANNOT_UNPAUSE,
  FADE_ERROR__INSOLVENT,
  FADE_ERROR__INTEGRATOR_CAP,
  FADE_ERROR__INVALID_PARAMS,
  FADE_ERROR__INVALID_REVEAL,
  FADE_ERROR__INVALID_REVEALER,
  FADE_ERROR__LEVEL_COUNT,
  FADE_ERROR__MALFORMED_CHUNK,
  FADE_ERROR__MARGIN_FLOOR,
  FADE_ERROR__MATH_OVERFLOW,
  FADE_ERROR__MISSING_ROUTE_ACCOUNTS,
  FADE_ERROR__NETWORK_STATE_UNREADABLE,
  FADE_ERROR__NOTHING_TO_CLAIM,
  FADE_ERROR__NOT_COUNCIL,
  FADE_ERROR__NOT_EXPIRED,
  FADE_ERROR__NOT_FULFILLED,
  FADE_ERROR__NOT_GUARDIAN,
  FADE_ERROR__NOT_PENDING_COUNCIL,
  FADE_ERROR__NOT_REVEALER,
  FADE_ERROR__NOT_REVEAL_DEADLINE,
  FADE_ERROR__NOT_STRUCK,
  FADE_ERROR__NOT_UPGRADE_AUTHORITY,
  FADE_ERROR__NO_LEVEL_SELECTED,
  FADE_ERROR__NO_LIVE_EPOCH,
  FADE_ERROR__NO_PENDING_CHANGE,
  FADE_ERROR__NO_PENDING_COUNCIL_TRANSFER,
  FADE_ERROR__PAUSED,
  FADE_ERROR__PER_ENTRY_CAP,
  FADE_ERROR__PROBABILITY_RANGE,
  FADE_ERROR__PROBABILITY_SUM,
  FADE_ERROR__RECIPIENT_MISMATCH,
  FADE_ERROR__REMAINING_ACCOUNTS,
  FADE_ERROR__RENT_RECEIVER_REQUIRED,
  FADE_ERROR__REQUEST_PREEMPTED,
  FADE_ERROR__REQUEST_WINDOW,
  FADE_ERROR__REVEALER_COOLDOWN,
  FADE_ERROR__REVEALER_NOT_SET,
  FADE_ERROR__REVEALER_PENDING,
  FADE_ERROR__REVEAL_BACKLOG,
  FADE_ERROR__REVEAL_DEADLINE_PASSED,
  FADE_ERROR__REVEAL_TOO_FAR,
  FADE_ERROR__REWARD_CEILING,
  FADE_ERROR__REWARD_TABLE_OVERPAYS,
  FADE_ERROR__ROUTE_MISMATCH,
  FADE_ERROR__ROUTE_UNAVAILABLE,
  FADE_ERROR__SHARE_ACCOUNT_MISMATCH,
  FADE_ERROR__START_RECORD_REQUIRED,
  FADE_ERROR__STRIKE_NOT_CLEAN,
  FADE_ERROR__TREASURY_MISMATCH,
  FADE_ERROR__TRYING_TO_INIT_PAYER_AS_PROGRAM_ACCOUNT,
  FADE_ERROR__UTILISATION_BREAKER,
  FADE_ERROR__VAULT_OWNED_RECIPIENT,
  FADE_ERROR__VAULT_OWNED_SHARE_ACCOUNT,
  FADE_ERROR__WRONG_CHAIN,
  FADE_ERROR__WRONG_CHAIN_ID,
  FADE_ERROR__WRONG_CHAIN_INDEX,
  FADE_ERROR__WRONG_ENTRY_STATUS,
  FADE_ERROR__WRONG_MINT,
  FADE_ERROR__WRONG_NONCE,
  FADE_ERROR__WRONG_OWNER,
  FADE_ERROR__WRONG_RANDOMNESS_ACCOUNT,
  FADE_ERROR__WRONG_RECORD,
  FADE_ERROR__WRONG_ROUTE,
  FADE_ERROR__ZERO_AMOUNT,
} from '@swapback/fade';
import { LIMITS_MOVED, PAUSED, SENT_UNKNOWN, SwapRefused, type NoticeKind, type Why } from './fade/results';
import type { Token } from './types';

// ---- the Worker and the network ----

/** The Worker's kill switch (`SWAP_PAUSED`), from a quote, a build or the RPC proxy: no swap button. */
export const SWAP_PAUSED = 'Fade Swap is paused. Your funds stay in your wallet, untouched, and nothing is sent until it is back.';
/** The RPC proxy is switched off or misconfigured (503): the same screen as the kill switch. */
export const SWAPS_UNAVAILABLE = 'Swaps are not available right now. Your funds stay in your wallet, untouched.';
/** The Worker's 429, from Jupiter's budget or the RPC proxy's caps. */
export const BUSY = 'Fade Swap is busy. Nothing has been sent from your wallet.';
/** The network or the RPC does not answer (a failed fetch, a timeout, a 5xx). */
export const OFFLINE = 'Fade Swap cannot reach the network right now. Nothing has been sent from your wallet.';
/** Prices failed for a reason the app does not know. */
export const QUOTE_FAILED = 'Prices are not available right now. Nothing has been sent from your wallet.';
/** Shown under a busy or offline quote while it is retried, then once the retries stop. */
export const RETRYING = 'Trying again in a moment.';
export const RETRY_LATER = 'Try again in a few minutes.';
/** Shown after a swap refused as busy or offline: the swap is never retried without the buyer. */
export const SWAP_AGAIN_SOON = 'Swap again in a moment.';
/**
 * The send itself failed without an answer: the transaction may have reached the network, so the
 * buyer checks before swapping again (never "nothing was sent").
 */
export { SENT_UNKNOWN };

// ---- the pair ----

/**
 * A pair without USDC whose buyer holds too little USDC for the entry, in a wallet that does not
 * sign v1 transactions: the swap and its USDC conversion only fit together in v1 (D-4). The "Why?"
 * sheet says the rest (ui/WhySheet.tsx).
 */
export const NO_USDC_CONVERSION = 'Your wallet can’t sign this swap.';
/**
 * The wallets that sign v1. Measured on a Seeker on 13 December 2026 (docs/architecture.md, the
 * no-v1 row; first run in docs/spikes/2026-12-12-wallet-v1.md): Solflare mobile 2.34.0 and the
 * Seeker's built-in wallet 1.23.0 swapped, Phantom mobile 26.46.0 does not sign v1. Phantom's desktop
 * extension signs v1 per Phantom's public issue (extension 26.42.0), not measured here. Name only a
 * wallet measured or publicly documented to sign v1. Ends NO_V1 and the "Why?" sheets of a wallet that
 * cannot sign v1 (ui/WhySheet.tsx).
 */
export const V1_WALLETS = 'Solflare and the Seeker wallet can, and so can Phantom on a computer.';
/**
 * A wallet that cannot sign a v1 transaction: a swap, its entry and the swap authority's closes fit
 * in one v1 transaction only (docs/m4-measurements.md, "v0 never fits"), at any amount. What a wallet
 * declares (`supportedTransactionVersions`) is a hint only: Solflare declares legacy and 0 and signs
 * v1 (docs/spikes/2026-12-12-wallet-v1.md), so the live engine asks every wallet to sign its v1
 * swap, and says this when one that did not declare v1 fails to (`signRefusal`). A wallet without
 * `solana:signTransaction` gets SIGN_ONLY.
 */
export const NO_V1 = `Your wallet can’t sign this kind of transaction yet, so nothing was sent. ${V1_WALLETS}`;
/**
 * A pair without USDC whose value, priced by the conversion's quote, stands more than 5 % above the
 * input at its USD price: the entry's cost would rest on a figure nothing checks (D-4).
 */
export const PRICE_UNCHECKED = 'Can’t check this token’s price right now.';
/**
 * The buyer's USDC changed between the quote and the signature, so the entry would be paid another
 * way than the screen showed (from his USDC, or by a conversion): he checks the new quote.
 */
export const USDC_MOVED = 'Your USDC balance changed, so the reward entry would be paid another way than shown. Check the quote and swap again.';
/** A token the swap cannot move (a technical impossibility, engine/live/engine.ts `unsupportedOf`). */
export const notEligible = (symbol: string) => `${symbol} isn’t supported on Fade Swap.`;
/** The refusal of a token that cannot carry an entry, on the side it is on, with its reason for the "Why?" sheet. */
export const unsupportedRefusal = (t: Token, side: 'pay' | 'receive'): SwapRefused =>
  new SwapRefused(notEligible(t.symbol), 'refused', null, { kind: 'unsupported', symbol: t.symbol, side, reason: t.unsupported ?? null });

// ---- the engine's own refusals, before the wallet sees anything ----

export const QUOTE_GONE = 'Check the quote and swap again.';
export const PRICE_MOVED = 'The price moved, so nothing was sent. Check the new quote and swap again.';
/** A token's transfer fee in force changed between the quote shown and the swap (engine/live/engine.ts). */
export const TOKEN_FEE_CHANGED = 'The token’s transfer fee changed, so nothing was sent. Check the new quote and swap again.';
/**
 * A token's own transfer fee so high on this amount that the move into the swap, with its fee,
 * passes what one token instruction can carry (engine/live/engine.ts, token2022.ts `grossTooLarge`).
 */
export const tokenFeeTooHigh = (symbol: string): string => `${symbol}’s own transfer fee is too high to move this amount in one swap. Try a smaller amount.`;
/** A received token's own transfer fee takes all the swap would deliver (a rate near 100 %): the quote is not offered. */
export const tokenFeeTakesAll = (symbol: string): string => `${symbol}’s own transfer fee would take all of what this swap delivers, so it is not offered. Try another token.`;
export const ROUTE_UNCHECKED = 'Fade Swap could not check this route, so nothing was sent. Try again in a moment, or another amount.';
export const ROUTE_UNAVAILABLE = 'This route is not available right now, so nothing was sent. Try again in a moment.';
export const TOO_LARGE = 'This route is too large to carry its reward chance in one transaction, so nothing was sent. Try another amount.';
export const NOT_ENOUGH_USDC = 'Not enough USDC for the swap and its reward chance.';
/**
 * The route takes too many steps for one transaction once the wallet adds its safety checks
 * (Phantom's Lighthouse assertions, one per account the swap writes, plus one): the runtime's
 * instruction trace (64, live/trace.ts) would be full. Refused before the wallet is asked, when the
 * route built at the lowest `maxAccounts` tried does not fit (built there after a higher one did
 * not fit, or first there after a size retry or the pair's simpler-route memory). Also the words of
 * a send refused for its trace when the wallet added nothing: the route's own length. Routes change
 * from one moment to the next.
 */
export const TOO_MANY_STEPS = 'This route takes too many steps to carry its reward chance in one transaction, so nothing was sent. Try again in a moment, or another amount.';
/**
 * The same, found once the wallet had signed: the checks it added make the transaction too long
 * (live/trace.ts `signedTrace`), or the first send's preflight said so (`MaxInstructionTraceLengthExceeded`)
 * with the wallet's checks in the transaction. Said only when the route was built above the lowest
 * `maxAccounts` tried: the next swap of the pair asks Jupiter for that simpler route (live/engine.ts).
 */
export const WALLET_STEPS_FULL = 'Your wallet added safety checks that make this route too long for one transaction, so nothing was sent. Swap again and Fade Swap will use a simpler route.';
/**
 * The same, for a route already built at the lowest `maxAccounts` tried: there is no simpler route
 * to promise. The engine remembers what the wallet added, so the next swap of the same route is
 * refused before the wallet is asked (`TOO_MANY_STEPS`) unless the route changed.
 */
export const WALLET_STEPS_FULL_AT_SIMPLEST = 'Your wallet added safety checks that make this route too long for one transaction, so nothing was sent. Try again in a moment, or another amount.';
/**
 * The entry's account is closed to the buyer when its result lands (Fade: `close_to_payer`), so its
 * rent, the largest single part of the SOL a small swap needs, comes back: said wherever the SOL needed is.
 */
export const ENTRY_SOL_BACK = 'The SOL held for your reward entry comes back to your wallet with the result.';
/**
 * The wallet holds too little SOL for what the swap takes before anything comes back: the accounts
 * it opens (his output account, the entry, his Fade record at his first entry, the swap
 * authority's), the reveal fee and the network fee. Read from a failed simulation, the amount unknown.
 */
export const NOT_ENOUGH_SOL = 'Your wallet does not hold enough SOL for the accounts this swap opens and its network fee, so nothing was sent. Add a little SOL and swap again. ' + ENTRY_SOL_BACK;
/** The same when the swap pays in SOL: the amount swapped is part of what the wallet lacks. */
export const NOT_ENOUGH_SOL_TO_SWAP = 'Your wallet does not hold enough SOL for this amount, the accounts this swap opens and its network fee, so nothing was sent. Try a smaller amount. ' + ENTRY_SOL_BACK;
/**
 * The same, with the SOL the preflight counted, rounded up to the thousandth. `solIn`: the swap pays
 * in SOL, so that count includes the amount swapped, and the way out is a smaller amount.
 */
export const notEnoughSol = (lamports: bigint, solIn = false): string => {
  const thousandths = (lamports + 999_999n) / 1_000_000n;
  const sol = `${thousandths / 1000n}.${String(thousandths % 1000n).padStart(3, '0')}`;
  return solIn
    ? `This swap needs about ${sol} SOL in your wallet for this amount, the accounts it opens and its network fee, so nothing was sent. Try a smaller amount. ${ENTRY_SOL_BACK}`
    : `This swap needs about ${sol} SOL in your wallet for the accounts it opens and its network fee, so nothing was sent. Add a little SOL and swap again. ${ENTRY_SOL_BACK}`;
};
export const WOULD_FAIL = 'The swap would fail on chain, so nothing was sent. Try again.';
/** The first send's blockhash unknown to the RPC, asked twice (live/send.ts `send-blockhash-not-found`): the approval outlasted it. */
export const SEND_EXPIRED = 'The swap took too long to reach the network, so nothing was sent. Swap again, and approve it in your wallet a little sooner.';
/**
 * The first send refused by the preflight at Jupiter's slippage check (its `SlippageToleranceExceeded`)
 * or at an assertion the wallet added (Lighthouse): the market moved between the wallet's preview
 * and the send (live/send.ts). A new quote needs a new signature, so the buyer swaps again; nothing
 * is sent again without him.
 */
export const PRICE_MOVED_WHILE_APPROVING = 'The price moved while the swap was being approved, so nothing was sent. Check the new quote and swap again.';
export const UNSPENT_INPUT = 'This route leaves part of the amount unspent, so nothing was sent. Try again, or another amount.';
export const AUTHORITY_FAILED = 'Fade Swap could not finish signing the swap, so nothing was sent. Try again.';
export const CANNOT_ATTACH = 'This swap cannot carry a reward chance right now, so nothing was sent. Try again in a moment.';

/** The verifier's or the preflight's reason, in plain copy: their own words name accounts and programs. */
export const routeRefusal = (reason: string): string => {
  if (/accounts|bytes/.test(reason)) return TOO_LARGE;
  if (reason === 'the swap would fail on chain') return WOULD_FAIL;
  if (reason === 'the route leaves part of the input unspent') return UNSPENT_INPUT;
  return ROUTE_UNCHECKED;
};

// ---- the wallet ----

export const WALLET_DECLINED = 'The wallet did not approve, so nothing was sent.';
/** A wallet that will not sign a transaction another key (the swap authority) signs too. */
export const TWO_SIGNERS = 'Your wallet does not sign a swap that Fade Swap signs too, so nothing was sent. Use another wallet.';
/** A wallet without `solana:signTransaction`: Fade Swap never lets a wallet send. */
export const SIGN_ONLY = 'This wallet only signs and sends in one step, which Fade Swap does not use. Nothing was sent. Use another wallet.';
/**
 * The refusal of a wallet before it is asked anything: one that declares no version it signs (no
 * `solana:signTransaction`), null for any other. Not declaring v1 refuses nothing: the wallet is
 * asked, and its failure to sign reads as `NO_V1` (`signRefusal`).
 */
export const walletVersionRefusal = (versions: readonly ('legacy' | 0 | 1)[]): SwapRefused | null => (versions.length === 0 ? new SwapRefused(SIGN_ONLY) : null);
/**
 * A wallet's error from `signTransaction` on the swap's v1 transaction: from one that did not declare
 * v1, any error but the buyer's own no is `NO_V1` (Phantom 26.46 answers "Unexpected error"), never
 * its raw words; from one that did, `walletRefusal`.
 */
export const signRefusal = (e: unknown, versions: readonly ('legacy' | 0 | 1)[]): SwapRefused => {
  const said = walletRefusal(e);
  return versions.includes(1) || said === WALLET_DECLINED ? new SwapRefused(said) : new SwapRefused(NO_V1, 'refused', null, { kind: 'walletVersion' });
};
/** A swap that failed after it was sent, for a reason the app does not know: it may have landed. */
/** A swap refused before the wallet was asked, for a reason the app does not know. */
export const PREPARE_FAILED = 'Fade Swap could not prepare the swap, so nothing was sent. Try again.';
/** While the kill switch is on, the quote is asked again this often, so the screen comes back by itself. */
export const PAUSED_RECHECK_MS = 60_000;
export const SWAP_FAILED = 'The swap did not go through. Check your wallet’s activity before you swap again.';
export const WALLET_FAILED = 'Your wallet did not sign the swap, so nothing was sent. Try again, or use another wallet.';

const messageOf = (e: unknown): string =>
  e instanceof Error ? e.message : e && typeof e === 'object' && typeof (e as { message?: unknown }).message === 'string' ? (e as { message: string }).message : String(e);

/** Mobile Wallet Adapter's protocol code for a signature the user declined (`ERROR_NOT_SIGNED`). */
const MWA_NOT_SIGNED = -3;
/**
 * What a wallet's error from `signTransaction` means, from its code (EIP-1193's 4001; Mobile Wallet
 * Adapter's -3, which its Wallet Standard wrapper carries on the error's `cause`) or its words.
 */
export const walletRefusal = (e: unknown): string => {
  const code = e && typeof e === 'object' ? (e as { code?: unknown }).code : undefined;
  const cause = e && typeof e === 'object' ? (e as { cause?: unknown }).cause : undefined;
  const causeCode = cause && typeof cause === 'object' ? (cause as { code?: unknown }).code : undefined;
  const text = messageOf(e);
  if (code === 4001 || code === MWA_NOT_SIGNED || causeCode === MWA_NOT_SIGNED || /reject|denied|declin|cancel|dismiss|closed|abort/i.test(text)) return WALLET_DECLINED;
  if (/sign and send|without sending/i.test(text)) return SIGN_ONLY;
  if (/signer|signatures?\b/i.test(text) && /missing|required|requires|additional|unknown|another|other|partial|second|expected/i.test(text)) return TWO_SIGNERS;
  return WALLET_FAILED;
};

// ---- Fade's program, from its IDL's error codes ----

/** Fade's own refusal of the entry, read from the pre-sign simulation (nothing was signed). */
export const SHARE_ACCOUNT_MISMATCH = 'Fade refused this reward chance: this wallet’s Fade record was set up for another app. Nothing was sent. You can swap from another wallet.';
export const ROUTE_MOVED = 'Fade’s reward route moved on since the quote, so nothing was sent. Swap again.';
export const NONCE_MOVED = 'Another swap from this wallet landed first, so nothing was sent. Swap again.';
export const VAULT_FULL = 'Fade’s vault is not taking new reward chances right now, so nothing was sent. Your funds stay in your wallet. Try again later.';
export const CATCHING_UP = 'Fade is catching up on results and takes no new reward chance for a few minutes. Nothing was sent. Try again shortly.';
export const FADE_REFUSED = 'Fade refused this reward chance, so nothing was sent. Your funds stay in your wallet.';

const FADE_COPY: ReadonlyMap<number, string> = new Map([
  [FADE_ERROR__PAUSED, PAUSED],
  [FADE_ERROR__ROUTE_UNAVAILABLE, PAUSED],
  [FADE_ERROR__CR_ROUTE_CLOSED, PAUSED],
  [FADE_ERROR__CHAIN_HALTED, PAUSED],
  [FADE_ERROR__REVEALER_NOT_SET, PAUSED],
  [FADE_ERROR__REVEAL_BACKLOG, CATCHING_UP],
  [FADE_ERROR__REVEALER_COOLDOWN, CATCHING_UP],
  [FADE_ERROR__COST_BOUNDS, LIMITS_MOVED],
  [FADE_ERROR__PER_ENTRY_CAP, LIMITS_MOVED],
  [FADE_ERROR__INTEGRATOR_CAP, LIMITS_MOVED],
  [FADE_ERROR__MARGIN_FLOOR, LIMITS_MOVED],
  [FADE_ERROR__CRANK_FEE_ABOVE_MAX, LIMITS_MOVED],
  [FADE_ERROR__CONFIG_VERSION, LIMITS_MOVED],
  [FADE_ERROR__UTILISATION_BREAKER, VAULT_FULL],
  [FADE_ERROR__GLOBAL_EXPOSURE, VAULT_FULL],
  [FADE_ERROR__INSOLVENT, VAULT_FULL],
  [FADE_ERROR__DRAWDOWN_BREAKER, VAULT_FULL],
  [FADE_ERROR__WRONG_NONCE, NONCE_MOVED],
  [FADE_ERROR__CHAIN_EXHAUSTED, ROUTE_MOVED],
  [FADE_ERROR__CHAIN_NOT_ACTIVE, ROUTE_MOVED],
  [FADE_ERROR__WRONG_CHAIN_ID, ROUTE_MOVED],
  [FADE_ERROR__WRONG_CHAIN, ROUTE_MOVED],
  [FADE_ERROR__ROUTE_MISMATCH, ROUTE_MOVED],
  [FADE_ERROR__MISSING_ROUTE_ACCOUNTS, ROUTE_MOVED],
  [FADE_ERROR__SHARE_ACCOUNT_MISMATCH, SHARE_ACCOUNT_MISMATCH],
]);

/** The copy for Fade's error code `code` on the entry, any other code being a plain refusal. */
export const fadeRefusal = (code: number): string => FADE_COPY.get(code) ?? FADE_REFUSED;
/** The Fade codes with their own copy, for the tests and the PR's table. */
export const FADE_CODES_WORDED: readonly number[] = [...FADE_COPY.keys()];
/**
 * Every other code of Fade's IDL, deliberately read as the plain FADE_REFUSED: instructions a swap
 * never runs (the council's, the guardian's, the revealer's, deposits, claims, settlement, ORAO's
 * route), and refusals of a composition the verifier already holds to Fade's rules (a wrong mint,
 * account or table, an overflow), which no copy could tell the buyer how to fix. `states.test.ts`
 * holds the two lists to the IDL, each code in exactly one: a code the IDL adds fails it until it
 * is put in one.
 */
export const FADE_CODES_GENERIC: readonly number[] = [
  FADE_ERROR__NOT_UPGRADE_AUTHORITY,
  FADE_ERROR__INVALID_PARAMS,
  FADE_ERROR__NOT_COUNCIL,
  FADE_ERROR__NOT_GUARDIAN,
  FADE_ERROR__GUARDIAN_CANNOT_UNPAUSE,
  FADE_ERROR__NO_PENDING_CHANGE,
  FADE_ERROR__CHANGE_NOT_DUE,
  FADE_ERROR__WRONG_MINT,
  FADE_ERROR__MATH_OVERFLOW,
  FADE_ERROR__ZERO_AMOUNT,
  FADE_ERROR__REMAINING_ACCOUNTS,
  FADE_ERROR__LEVEL_COUNT,
  FADE_ERROR__PROBABILITY_RANGE,
  FADE_ERROR__PROBABILITY_SUM,
  FADE_ERROR__REWARD_CEILING,
  FADE_ERROR__REWARD_TABLE_OVERPAYS,
  FADE_ERROR__APP_SHARE_TOO_HIGH,
  FADE_ERROR__WRONG_ENTRY_STATUS,
  FADE_ERROR__REQUEST_WINDOW,
  FADE_ERROR__ENTROPY_UNAVAILABLE,
  FADE_ERROR__NETWORK_STATE_UNREADABLE,
  FADE_ERROR__TREASURY_MISMATCH,
  FADE_ERROR__WRONG_RANDOMNESS_ACCOUNT,
  FADE_ERROR__NOT_FULFILLED,
  FADE_ERROR__ALREADY_FULFILLED,
  FADE_ERROR__NOT_EXPIRED,
  FADE_ERROR__NO_LEVEL_SELECTED,
  FADE_ERROR__RECIPIENT_MISMATCH,
  FADE_ERROR__NO_LIVE_EPOCH,
  FADE_ERROR__EPOCH_NOT_CLOSED,
  FADE_ERROR__STRIKE_NOT_CLEAN,
  FADE_ERROR__BELOW_MINIMUM,
  FADE_ERROR__FIRST_DEPOSIT_TOO_SMALL,
  FADE_ERROR__FORBIDDEN_COMPOSITION,
  FADE_ERROR__WRONG_RECORD,
  FADE_ERROR__START_RECORD_REQUIRED,
  FADE_ERROR__RENT_RECEIVER_REQUIRED,
  FADE_ERROR__NOTHING_TO_CLAIM,
  FADE_ERROR__WRONG_OWNER,
  FADE_ERROR__NOT_STRUCK,
  FADE_ERROR__DESTINATION_UNUSABLE,
  FADE_ERROR__ENTROPY_UNRECORDED,
  FADE_ERROR__ENTROPY_STILL_PROVEN,
  FADE_ERROR__DEPOSIT_CAP_REACHED,
  FADE_ERROR__NO_PENDING_COUNCIL_TRANSFER,
  FADE_ERROR__NOT_PENDING_COUNCIL,
  FADE_ERROR__COUNCIL_TRANSFER_NOT_DUE,
  FADE_ERROR__REQUEST_PREEMPTED,
  FADE_ERROR__INVALID_REVEALER,
  FADE_ERROR__VAULT_OWNED_SHARE_ACCOUNT,
  FADE_ERROR__CHAIN_LENGTH_OUT_OF_RANGE,
  FADE_ERROR__CHAIN_QUEUE_FULL,
  FADE_ERROR__CHAIN_ACTIVATION_PENDING,
  FADE_ERROR__CHAIN_OUTSTANDING,
  FADE_ERROR__NOT_REVEALER,
  FADE_ERROR__REVEALER_PENDING,
  FADE_ERROR__WRONG_ROUTE,
  FADE_ERROR__NOT_REVEAL_DEADLINE,
  FADE_ERROR__ENTRY_SETTLEABLE,
  FADE_ERROR__MALFORMED_CHUNK,
  FADE_ERROR__CR_ROUTE_OPEN,
  FADE_ERROR__CR_REOPEN_PENDING,
  FADE_ERROR__CR_REOPEN_NOT_DUE,
  FADE_ERROR__CR_HALT_OUTSTANDING,
  FADE_ERROR__CR_HALTS_UNACKNOWLEDGED,
  FADE_ERROR__CR_REOPEN_NO_CHAIN,
  FADE_ERROR__WRONG_CHAIN_INDEX,
  FADE_ERROR__REVEAL_TOO_FAR,
  FADE_ERROR__INVALID_REVEAL,
  FADE_ERROR__REVEAL_DEADLINE_PASSED,
  FADE_ERROR__VAULT_OWNED_RECIPIENT,
  FADE_ERROR__TRYING_TO_INIT_PAYER_AS_PROGRAM_ACCOUNT,
  FADE_ERROR__ACCOUNT_NOT_ENOUGH_KEYS,
];

/** Fade's own codes start here (its IDL's first, 6000): below are the codes of the programs Fade calls. */
export const FADE_FIRST_CODE = 6000;

/** The `{ InstructionError: [index, { Custom: code }] }` of a failed simulation, or null. */
const customErrorOf = (err: unknown): { at: number; code: number } | null => {
  if (!err || typeof err !== 'object') return null;
  const ie = (err as { InstructionError?: unknown }).InstructionError;
  if (!Array.isArray(ie) || ie.length !== 2) return null;
  const at = Number(ie[0]);
  const custom = ie[1] && typeof ie[1] === 'object' ? (ie[1] as { Custom?: unknown }).Custom : undefined;
  if (!Number.isInteger(at) || (typeof custom !== 'number' && typeof custom !== 'bigint')) return null;
  return { at, code: Number(custom) };
};

/**
 * Fade's custom error code when a simulation failed in Fade's instruction with one of Fade's own
 * codes, null otherwise: a failure in another program (Jupiter's slippage) is not Fade's to word,
 * and neither is a code below 6000, which a program Fade calls raised inside Fade's instruction
 * (the System program's 1 when the wallet cannot pay the entry account's rent).
 */
export const fadeErrorOf = (err: unknown, instructions: readonly { programAddress: string }[], program: string): number | null => {
  const e = customErrorOf(err);
  if (!e || e.code < FADE_FIRST_CODE) return null;
  return instructions[e.at]?.programAddress === program ? e.code : null;
};

const SYSTEM_SHORT_LOG = 'Program 11111111111111111111111111111111 failed: custom program error: 0x1';

/**
 * Whether a simulation failed because the wallet holds too little SOL: the System program's
 * `ResultWithNegativeLamports` (custom 1, its own failure in the logs), at the top level or inside
 * Fade's or the token account program's instruction; the fee it cannot pay; or the wallet (the fee
 * payer, account 0) left below its rent-exempt balance.
 */
export const solShortOf = (err: unknown, logs: readonly string[] | null | undefined): boolean => {
  if (err === 'InsufficientFundsForFee') return true;
  if (err && typeof err === 'object') {
    const rent = (err as { InsufficientFundsForRent?: { account_index?: unknown } }).InsufficientFundsForRent;
    if (rent && Number(rent.account_index) === 0) return true;
  }
  const e = customErrorOf(err);
  return !!e && e.code === 1 && (logs ?? []).includes(SYSTEM_SHORT_LOG);
};

/** A failed pre-sign simulation as the buyer reads it: SOL short, Fade's own refusal, or a swap that would fail. */
export const simulationRefusal = (err: unknown, logs: readonly string[] | null | undefined, instructions: readonly { programAddress: string }[], program: string): string => {
  if (solShortOf(err, logs)) return NOT_ENOUGH_SOL;
  const code = fadeErrorOf(err, instructions, program);
  return code === null ? WOULD_FAIL : fadeRefusal(code);
};

// ---- what the screen shows ----

export interface Notice {
  kind: NoticeKind;
  message: string;
  retryAfterSecs: number | null;
  /** What the screen's "Why?" explains, when the refusal has more to say than its message. */
  why?: Why | null;
  /** The code of the check that refused, shown only behind the error's "Details". */
  detail?: string | null;
}

const isNetworkFailure = (e: unknown): boolean => {
  // fetch's own failure (Chrome, Firefox, Safari, Node), not any TypeError: a code bug is no outage
  if (e instanceof TypeError) return /fetch|network|load failed/i.test(e.message);
  const name = e && typeof e === 'object' ? (e as { name?: unknown }).name : undefined;
  if (name === 'TimeoutError' || name === 'AbortError') return true;
  if (isSolanaError(e, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR)) return true;
  const status = e && typeof e === 'object' ? (e as { status?: unknown }).status : undefined;
  return typeof status === 'number' && status >= 500;
};

/**
 * Any error an engine call threw, as the screen shows it; `fallback` when its meaning is unknown.
 * `afterSend`: the swap may have been sent, so a network failure never reads as "nothing sent".
 */
export const noticeOf = (e: unknown, fallback: string, afterSend = false): Notice => {
  if (e instanceof SwapRefused) return { kind: e.kind, message: e.userMessage, retryAfterSecs: e.retryAfterSecs, ...(e.why ? { why: e.why } : {}), ...(e.detail ? { detail: e.detail } : {}) };
  const shown = (e as { userMessage?: unknown })?.userMessage;
  if (typeof shown === 'string') return { kind: 'refused', message: shown, retryAfterSecs: null };
  if (isNetworkFailure(e)) return afterSend ? { kind: 'refused', message: SENT_UNKNOWN, retryAfterSecs: null } : { kind: 'offline', message: OFFLINE, retryAfterSecs: null };
  return { kind: 'refused', message: fallback, retryAfterSecs: null };
};

/** Whether a quote that failed this way is retried on its own. */
export const retried = (n: Notice): boolean => n.kind === 'busy' || n.kind === 'offline';

/** At most this many retries of a failed quote: about a minute and a half, then the buyer's "Try again". */
export const QUOTE_RETRIES = 5;
const FIRST_RETRY_MS = 3_000;
const MAX_RETRY_MS = 60_000;

/**
 * The wait before retry `attempt` (0 for the first): 3 s doubling, at most 60 s, never sooner than
 * the Worker's Retry-After; null once the retries are spent. One quote at a time, so a busy Worker
 * or provider is never pressed by the app.
 */
export const retryDelayMs = (attempt: number, retryAfterSecs: number | null): number | null => {
  if (attempt >= QUOTE_RETRIES) return null;
  const backoff = Math.min(FIRST_RETRY_MS * 2 ** attempt, MAX_RETRY_MS);
  return Math.max(backoff, Math.min((retryAfterSecs ?? 0) * 1_000, MAX_RETRY_MS));
};

/** A thrown error that is the proxy's busy or kill switch answer, a network failure, or null. */
export const busyOrOffline = (e: unknown, retryAfterSecs: number | null): SwapRefused | null => {
  if (isSolanaError(e, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR)) {
    if (e.context.statusCode === 429) return new SwapRefused(BUSY, 'busy', retryAfterSecs);
    if (e.context.statusCode === 503) return new SwapRefused(SWAPS_UNAVAILABLE, 'paused');
    return new SwapRefused(OFFLINE, 'offline');
  }
  return isNetworkFailure(e) ? new SwapRefused(OFFLINE, 'offline') : null;
};
