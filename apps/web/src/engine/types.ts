import type { ExtensionSummary } from './token2022';
import type { EntryLimits } from './entryPlan';
import type { ShapeId } from './rewards';
import type { Unsupported } from './fade/results';

export interface Token {
  mint: string;
  symbol: string;
  name: string;
  decimals: number;
  displayDecimals: number;
  logo: string | null;
  usdPrice: number | null;
  liquidityUsd: number | null;
  verified: boolean;
  /** Whether the swap can carry this token at all: false only for a technical impossibility (`unsupported`). */
  eligible: boolean;
  /** Why the token cannot be swapped here (a technical impossibility); null or absent when it can. */
  unsupported?: Unsupported | null;
  /** Jupiter flags it as suspicious (its audit's `isSus`): swapped, with the risk said (ui/tokenRisk.ts). */
  flagged?: boolean;
  /** What Jupiter's audit says of the token, for display only (ui/tokenRisk.ts); absent when not served. */
  audit?: TokenAudit | null;
  /** Its token program as Jupiter lists it (a hint: the swap reads the mint on chain). Absent: unknown. */
  tokenProgram?: string | null;
  /**
   * A Token-2022 mint's extensions as the Worker read them, for display (the picker's reason, the
   * issuer's power over holders); the swap reads the mint again on chain and decides on that.
   */
  extensions?: ExtensionSummary | null;
  /**
   * What one raw unit is worth in the amount wallets show (a scaled UI amount or interest-bearing
   * Token-2022 mint): amounts shown are raw × this; absent or 1 for every other token.
   */
  uiMultiplier?: number;
}

/** Jupiter's audit of a token, each field null when it does not say: display only, never a refusal. */
export interface TokenAudit {
  /** No one can create more of it (Jupiter's `mintAuthorityDisabled`). */
  mintAuthorityDisabled: boolean | null;
  /** No one can freeze a holder's account (Jupiter's `freezeAuthorityDisabled`). */
  freezeAuthorityDisabled: boolean | null;
  /** The share of the supply its largest holders hold, percent (Jupiter's `topHoldersPercentage`). */
  topHoldersPct: number | null;
  /** How many wallets hold it (Jupiter's `holderCount`). */
  holders: number | null;
}

export interface Quote {
  pay: Token;
  receive: Token;
  inAmount: number;
  outAmount: number;
  outUsd: number | null;
  minOut: number;
  slippageBps: number;
  priceImpactPct: number | null;
  networkFeeSol: number;
  /**
   * The SOL the swap needs in the wallet for the accounts it opens (his output account, the swap
   * authority's, the entry, his Fade record at his first entry), the reveal fee and the network
   * fee, estimated with the quote, SOL; null or absent when not known.
   */
  solNeededSol?: number | null;
  usd: number;
  rate: number;
  route: string;
  /**
   * What sizes the Fade entry this swap carries (docs/architecture.md §3, §4): the swap's value in
   * USDC base units and the live limits; `planEntry(value, shape, limits)` gives the entry.
   */
  value: bigint;
  limits: EntryLimits;
  /** Why no entry can be attached now, so the swap is refused (route paused, token not eligible). */
  refusal: string | null;
  /**
   * A pair with no USDC side (D-4): the second route that pays the entry when the buyer does not
   * hold its cost in USDC, as quoted for an entry of 1 % of `value`: the input it converts (pay
   * token units, on top of `inAmount`), its own price impact and route. Absent on a USDC pair.
   */
  conversion?: { inAmount: number; priceImpactPct: number | null; route: string } | null;
  /**
   * A Token-2022 side with a transfer fee (the fee in force when quoted; absent without one): `pay`,
   * the fee the buyer's move into the swap withholds on the amount, on top of it (pay token units;
   * its rate and cap, raw and in pay token units, so the screen counts it on a conversion's part
   * too: SwapScreen `payTokenFeeOf`); `receive`, what the received token withheld on its last
   * transfer, the one into the buyer's account, already deducted from `outAmount` and `minOut`. A
   * route that passes the output through Jupiter's own account first withholds a second fee there
   * (also already deducted): the receive side's amount is then a lower bound (D17). `nextBps`: the
   * rate the issuer scheduled for a later epoch, when it differs from the one in force. `fixed`: the
   * mint has no fee authority, so no one can change the fee any more. The receive side's
   * `maxAmount`: its per-transfer cap, receive token units.
   */
  transferFee?: {
    pay?: { bps: number; max: bigint; maxAmount: number; amount: number; nextBps?: number; fixed?: boolean };
    receive?: { bps: number; maxAmount?: number; amount: number; nextBps?: number; fixed?: boolean };
  } | null;
  /**
   * A side's mint has a permanent delegate (read on chain with the quote): its issuer can move or
   * burn the token in any account. Display only (the swap's own accounts open and close in the same
   * transaction); absent when neither side has one.
   */
  permanentDelegate?: { pay: boolean; receive: boolean } | null;
  /** With a fee on the pay side: what leaves the wallet for the amount, its fee included (pay token units). */
  debit?: number;
}

/** Where a swap's default share came from (engine/shapeChoice.ts): the app's settings at their version, the compiled default, or a random draw. */
export type DefaultSource = `config:v${number}` | 'compiled' | 'random';

/** What `heldTokens` found: each token the wallet holds in its associated account, and that balance. */
export interface HeldTokens {
  tokens: Token[];
  balances: Balances;
}

export interface SwapRequest {
  owner: string;
  quote: Quote;
  shape: ShapeId;
  /** The share the buyer would have started with had he picked none (engine/shapeChoice.ts). */
  defaultShape: ShapeId;
  /** Where that default came from: the app's settings at their version, the compiled default, or a random draw. */
  defaultSource: DefaultSource;
  /** The simulated engine's stand-in: the wallet signs a message, nothing is sent. */
  signMessage: (message: Uint8Array) => Promise<void>;
  /** The wallet signs the wire transaction and hands it back unsent (`solana:signTransaction`). */
  signTransaction: (wire: Uint8Array) => Promise<Uint8Array>;
  /** The transaction versions the wallet declares it signs. */
  versions: readonly ('legacy' | 0 | 1)[];
  /** The network fee of the transaction about to be signed, SOL, from its final composition. */
  onNetworkFee?: (sol: number) => void;
  /**
   * No USDC side (D-4): how the screen showed the entry paid, from the USDC he holds or by a
   * conversion; the live engine refuses the swap when its own fresh read of his USDC decides otherwise.
   */
  entryPaidBy?: 'usdc' | 'conversion';
}

export type SwapPhase = 'signing' | 'confirming' | 'resolving';

/**
 * An entry's Fade Points (engine/points.ts): its protocol share at 1 point per 0.01 USDC, as Fade's
 * index counts it, 2 decimals ("2.00"). `pending` until the index counts it, once its result is known.
 */
export interface EntryPoints {
  value: string;
  pending: boolean;
}

export interface SwapResult {
  id: string;
  quote: Quote;
  shape: ShapeId;
  odds: number;
  costUsdc: number;
  /** False while the result has not arrived: it shows in the history once it does. */
  resolved: boolean;
  rewarded: boolean;
  /** The entry's cost came back (no result in time). */
  returned: boolean;
  rewardUsdc: number;
  proofUrl: string | null;
  /** Its protocol share as points, pending until Fade's index counts it; null where there are none. */
  points: EntryPoints | null;
}

export interface RecentReward {
  id: string;
  swapUsd: number;
  odds: number;
  rewardUsdc: number;
  at: number;
  proofUrl: string | null;
}

export interface SentBackStats {
  sentBackUsdc: number;
  swaps: number;
  swappedUsd: number;
  recentRewards: RecentReward[];
  proofUrl: string | null;
}

export type HistoryOutcome = 'cameBack' | 'didNotComeBack' | 'pending' | 'returned';

export interface HistoryEntry {
  id: string;
  at: number;
  /** False when only the swap's value is known (a swap made from another device). */
  legsKnown: boolean;
  paySymbol: string;
  payDecimals: number;
  inAmount: number;
  receiveSymbol: string;
  receiveDecimals: number;
  outAmount: number;
  swapUsd: number;
  shape: ShapeId;
  odds: number;
  outcome: HistoryOutcome;
  rewardUsdc: number;
  proofUrl: string | null;
  /** From Fade's index; null when it lists none for the entry (no result, not indexed yet, or no index). */
  points: EntryPoints | null;
}

export type HistoryFilter = 'all' | 'rewarded';

export interface HistorySummary {
  swaps: number;
  cameBackUsdc: number;
  swappedUsd: number;
  /** The wallet's points over every season, from Fade's index ("1240.50"); null when it did not answer. */
  points: string | null;
}

export interface HistoryPage {
  entries: HistoryEntry[];
  summary: HistorySummary;
  next: number | null;
}

export type Balances = Record<string, number>;

export interface QuoteOptions {
  /**
   * Fade's state read again for this quote (or taken from a read started within the last 2 s), never
   * the one kept: the quote's own refresh only. A retry takes the one kept while it is valid.
   */
  fresh?: boolean;
}

export interface SwapEngine {
  readonly kind: 'simulated' | 'devnet' | 'live';
  /**
   * The engine signs only v1 transactions (the live engine: a swap with its entry fits in no other).
   * A wallet that does not declare v1 is asked all the same; its failure to sign says `NO_V1`
   * (engine/states.ts `signRefusal`).
   */
  readonly needsV1?: boolean;
  /** The network's USDC: the currency of the entry, paid on top of a swap from it. */
  readonly usdcMint: string;
  readonly initialPair: readonly [Token, Token];
  popularTokens(): Promise<Token[]>;
  searchTokens(query: string): Promise<Token[]>;
  refreshTokens(tokens: Token[]): Promise<Token[]>;
  /** `first`: the mints read before any other (the tokens on screen), so a long list never leaves them out. */
  balances(owner: string, first?: readonly string[]): Promise<Balances>;
  /**
   * The tokens `owner` holds, found from his wallet rather than from the tokens served so far (the
   * live engine: one read of his SPL Token accounts as the token picker opens), with their
   * balances, for the picker to list them first. A token Jupiter flags or does not verify is left
   * out. Absent: the picker orders the tokens it has by the balances read.
   */
  heldTokens?(owner: string): Promise<HeldTokens>;
  /**
   * `owner`, when connected, prices the entry at his own protocol share tier. `options.fresh`: the
   * quote's own refresh, which reads Fade's state again rather than take the one kept (the live
   * engine keeps it a minute, `warmQuote`); a retry takes the one kept while it is valid.
   */
  quote(pay: Token, receive: Token, inAmount: number, owner?: string | null, options?: QuoteOptions): Promise<Quote | null>;
  /**
   * Fade's state a quote for `owner` reads, read now when the one kept is not recent (the live
   * engine; App calls it at the wallet's connect and as the buyer types, so that the quote asked
   * after the typing delay waits on no read of its own). Never throws.
   */
  warmQuote?(owner: string | null): void;
  swap(request: SwapRequest, onPhase: (phase: SwapPhase) => void): Promise<SwapResult>;
  stats(): Promise<SentBackStats | null>;
  history(owner: string, cursor: number | null, filter: HistoryFilter): Promise<HistoryPage>;
  /**
   * One entry's points as Fade's index has them now: undefined while it does not list the entry yet,
   * null when it counts none. Only where points are shown (src/features.ts).
   */
  entryPoints?(owner: string, entry: string): Promise<EntryPoints | null | undefined>;
  /**
   * While a quote is shown to `owner`: send the reads his swap starts from now, so that the press of
   * Swap does not wait on them (the live engine; App calls it through `keepWarm`, engine/warm.ts).
   */
  prefetch?(owner: string): void;
}
