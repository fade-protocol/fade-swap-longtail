// What every network's engine does once a swap is signed, the same on devnet and mainnet: send the
// checked bytes, watch them land with status reads (and send them again while they are not seen),
// follow the entry's result through Fade's wallet history (docs/architecture.md §8), and rebuild the
// history from it with the legs this browser recorded.
import type { MintRefusal } from '../token2022';
import { address, getBase64Decoder, type Base64EncodedWireTransaction, type Rpc, type Signature, type SolanaRpcApi } from '@solana/kit';
import { findIntegratorPda } from '@swapback/fade';
import { readJson, writeJson } from '../../storage';
import { usdc, type EntryPlan } from '../entryPlan';
import { oddsFor, shapeById, type ShapeId } from '../rewards';
import type { EntryPoints, HistoryEntry, HistoryFilter, HistoryOutcome, HistoryPage, SwapPhase, SwapResult } from '../types';
import type { SignedCode } from '../verify';
import { endOf, fetchWallet, type EntryEnd, type WalletEntryRow } from './follow';
import type { FadeNetwork } from './network';

/**
 * How the swap's landing is watched once it is sent (docs/architecture.md §8). Solana finalizes in
 * well under a second since Alpenglow (mainnet, 10 December 2026: `getSlot` at processed, confirmed
 * and finalized within a slot of each other), so a swap lands in about a second: a status read every
 * STATUS_EVERY_MS for STATUS_FAST_TRIES reads (8 s), then one every STATUS_SLOW_EVERY_MS, at most
 * STATUS_TRIES in all (about 48 s), stopped as soon as the swap is seen landed or failed.
 */
export const STATUS_EVERY_MS = 400;
export const STATUS_FAST_TRIES = 20;
export const STATUS_SLOW_EVERY_MS = 4_000;
export const STATUS_TRIES = 30;
/**
 * The same signed bytes sent again every RESEND_EVERY_TRIES status reads (2 s) while the swap is
 * not seen, at most RESENDS times (2, 4 and 6 s after the send), as wallets do: a send the leader
 * dropped is not waited on for the blockhash's life. Sending the same bytes again cannot make a
 * second swap: the network keeps one transaction per signature.
 */
export const RESEND_EVERY_TRIES = 5;
export const RESENDS = 3;
/**
 * A status read unanswered this long is dropped and the next one asked on time: one slow answer
 * (the Worker gives the provider 2 s, apps/api src/rpc.ts) never holds the watch, nor the resends
 * that follow it.
 */
export const STATUS_READ_MS = 2_500;
/**
 * The wallet history, where the entry's result shows: a read every HISTORY_FAST_EVERY_MS for the
 * first HISTORY_FAST_FOR_MS after the send, when Fade resolves a commit-reveal entry, then one every
 * HISTORY_EVERY_MS until HISTORY_FOR_MS (2 minutes), then the screen says the result is pending,
 * for a swap seen landed (one never seen is refused: `followResult`).
 */
export const HISTORY_FAST_EVERY_MS = 500;
export const HISTORY_FAST_FOR_MS = 20_000;
export const HISTORY_EVERY_MS = 2_000;
export const HISTORY_FOR_MS = 120_000;
const HISTORY_PAGE = 20;
/**
 * A tab hidden past HISTORY_FOR_MS catches up as it shows: the status and the history read at
 * once, then again every CATCH_UP_EVERY_MS while a read fails (a mobile WebView often has no
 * network for a moment after it resumes), at most CATCH_UP_TRIES times. The status is read again
 * only after a read that failed, never after one the node answered.
 */
export const CATCH_UP_TRIES = 5;
export const CATCH_UP_EVERY_MS = 1_000;

/**
 * What the screen does with a refusal (docs/architecture.md §4, `engine/states.ts`): `paused`
 * shows no swap button; `busy` and `offline` are retried with a backoff while quoting; `refused`
 * shows its reason.
 */
export type NoticeKind = 'paused' | 'busy' | 'offline' | 'refused';

/**
 * Why a token cannot be swapped here: a technical impossibility only (founders, 15 December 2026,
 * D18), for a Token-2022 mint the extension the policy refuses (engine/token2022.ts `mintPolicy`).
 * A token flagged by Jupiter, not verified on it or with little liquidity is swapped, with its risks
 * said (ui/tokenRisk.ts); before, each was refused. `token2022` is kept for a recorded or older
 * answer: no rule gives it any more.
 */
export type Unsupported = 'token2022' | MintRefusal;

/**
 * What the "Why?" sheet explains for a refusal (ui/WhySheet.tsx): a token the swap cannot carry
 * (with the side it is on, so the screen offers USDC there), no route, a price it cannot check, a
 * wallet that cannot sign the two routes or any v1 transaction, or a vault with no room.
 */
export type Why =
  | { kind: 'unsupported'; symbol: string; side: 'pay' | 'receive'; reason: Unsupported | null }
  | { kind: 'noRoute' }
  | { kind: 'priceUnchecked' }
  | { kind: 'noUsdcConversion' }
  | { kind: 'walletVersion' }
  | { kind: 'noRoom' };

/** A refusal whose message is the one to show. */
export class SwapRefused extends Error {
  readonly userMessage: string;
  constructor(
    message: string,
    readonly kind: NoticeKind = 'refused',
    /** The Worker's Retry-After, seconds, when it gave one. */
    readonly retryAfterSecs: number | null = null,
    /** What the screen's "Why?" explains, when it has more to say than the message. */
    readonly why: Why | null = null,
    /**
     * A short code of the check that refused, shown only behind the error's "Details": never an
     * address, an amount or a signature.
     */
    readonly detail: string | null = null,
  ) {
    super(message);
    this.userMessage = message;
  }
}

export const PAUSED = 'Swaps are paused while rewards are paused. Your funds are untouched.';
/** No share fits even at Fade's minimum cost: the vault has no room for a new entry now. */
export const NO_ROOM = 'Fade’s vault has no room for new entries right now. Try again later.';

/** The copy for each reason `prepareOpen` refuses an entry. */
export const REFUSALS: Record<string, string> = {
  paused: PAUSED,
  closed: PAUSED,
  halted: PAUSED,
  noChain: PAUSED,
  newWallet: 'New wallets cannot swap yet.',
  belowMinimum: 'This swap is below the minimum.',
  noRoom: NO_ROOM,
};

/** A refusal of `prepareOpen` as the screen shows it, with its "Why?" when it has one. */
export const prepareRefusal = (reason: string, otherwise: string): SwapRefused =>
  new SwapRefused(REFUSALS[reason] ?? otherwise, 'refused', null, reason === 'noRoom' ? { kind: 'noRoom' } : null);

/**
 * Whether the entry about to be signed differs from the one the screen showed: its share, odds,
 * cost, top reward, the part of the swap it covers or how it was adjusted. The verifier holds the
 * transaction to the signed plan; this holds the signed plan to the screen.
 */
export const planMoved = (shown: EntryPlan, signed: Extract<EntryPlan, { ok: true }>): boolean =>
  !shown.ok ||
  shown.shape !== signed.shape ||
  shown.odds !== signed.odds ||
  shown.cost !== signed.cost ||
  shown.maxReward !== signed.maxReward ||
  shown.covered !== signed.covered ||
  shown.adjusted !== signed.adjusted;

export const LIMITS_MOVED = 'The reward limits moved, so nothing was sent. Check the new reward and swap again.';
/** A swap sent that failed on chain: atomic, so only its network fee was spent. */
export const FAILED_ON_CHAIN = 'The swap did not go through on chain, so nothing was swapped. Only the network fee was spent.';
/** A swap that may have been sent and was not seen landed: the buyer checks his wallet before swapping again (engine/states.ts re-exports it). */
export const SENT_UNKNOWN = 'The network did not confirm the swap. Check your wallet’s activity before you swap again.';

/** The verifier's refusal on the wallet's bytes, as shown. */
export const WALLET_CHANGED = 'Your wallet changed the transaction, so nothing was sent. Swap again, or use another wallet.';
export const WALLET_UNCHECKED = 'Your wallet returned a transaction Fade Swap cannot check, so nothing was sent. Swap again, or use another wallet.';
/**
 * The checks whose refusal means the wallet changed what it was asked to sign (WALLET_CHANGED);
 * the others (bytes that are not a transaction, the buyer's signature missing or not verifying, the
 * composed checks refusing again) read as a transaction Fade Swap cannot check (WALLET_UNCHECKED).
 */
const CHANGED: ReadonlySet<SignedCode> = new Set<SignedCode>([
  'message-changed',
  'version-changed',
  'over-limits',
  'fee-payer-changed',
  'signers-changed',
  'authority-slot-filled',
  'lookup-tables-changed',
  'config-changed',
  'compute-limit-out-of-bounds',
  'loaded-data-limit-out-of-bounds',
  'priority-fee-out-of-bounds',
  'instruction-added',
  'lighthouse-not-assertion',
  'instruction-missing',
  'writable-changed',
  'instruction-reordered',
  'instruction-changed',
  'extra-signature',
  'version-or-config-changed',
]);
/** The verifier's refusal of the wallet's bytes: its sentence, and the check that failed behind "Details". */
export const signedRefusal = (code: SignedCode): SwapRefused => new SwapRefused(CHANGED.has(code) ? WALLET_CHANGED : WALLET_UNCHECKED, 'refused', null, null, code);

/** The legs of the swaps made from this browser, by entry: the index does not serve them yet (gap G3). */
export interface Legs {
  paySymbol: string;
  payDecimals: number;
  inAmount: number;
  receiveSymbol: string;
  receiveDecimals: number;
  outAmount: number;
  shape: ShapeId;
  /** The odds the entry was opened at, at the buyer's tier then (absent in records before tiers). */
  odds?: number;
}

export const legsStore = (prefix: string) => {
  const key = (owner: string) => `${prefix}.${owner}`;
  return {
    read: (owner: string) => readJson<Record<string, Legs>>(key(owner), {}),
    add: (owner: string, entry: string, legs: Legs) => writeJson(key(owner), { ...readJson<Record<string, Legs>>(key(owner), {}), [entry]: legs }),
  };
};

const b64 = getBase64Decoder();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Sends bytes the verifier passed, without the RPC's preflight: devnet's swap, after its own
 * simulation of the signed bytes (devnet/engine.ts), and the live swap's resends, the very bytes
 * whose first send ran the preflight (live/send.ts `sendFirst`). A resend only puts the same bytes
 * before the leader again: a preflight there would simulate them once more on the provider's
 * budget, and answer `AlreadyProcessed` once the first copy landed; a resend that fails is ignored.
 */
export const sendChecked = async (rpc: Rpc<SolanaRpcApi>, signed: Uint8Array): Promise<string> => {
  const wire = b64.decode(signed) as Base64EncodedWireTransaction;
  return rpc.sendTransaction(wire, { encoding: 'base64', skipPreflight: true }).send();
};

export type ResultBase = Omit<SwapResult, 'resolved' | 'rewarded' | 'returned' | 'rewardUsdc'>;

export const resultOf = (base: ResultBase, end: EntryEnd): SwapResult => ({
  ...base,
  resolved: true,
  rewarded: end.kind === 'rewarded',
  returned: end.kind === 'returned',
  rewardUsdc: end.kind === 'rewarded' ? usdc(end.reward) : 0,
  // an entry with no result counts for nothing (Fade's points plan §3)
  points: end.kind === 'returned' ? null : base.points,
});

/**
 * The swap's landing and then the entry's result, watched side by side from the send:
 *
 * - its landing by status reads (`STATUS_*`): the result screen shows ("resolving") once the swap
 *   is `confirmed`, which is final within a second since Alpenglow; the transaction's error
 *   refuses it as failed on chain; a read that fails says nothing and is followed on. While it is
 *   not seen, `resend` sends the same bytes again (`RESEND*`);
 * - its result in Fade's wallet history (`HISTORY_*`), never from the browser's cache: the row
 *   appearing also shows the swap landed.
 *
 * Nothing is read while the tab is hidden, and no status read is spent then: a page hidden past
 * HISTORY_FOR_MS (a buyer who switched apps to approve, then looked elsewhere) reads the status and
 * the history once more as it shows again, and again while those reads fail (`CATCH_UP_*`), before
 * it says anything; history reads that all failed show the swap pending. Neither found within
 * HISTORY_FOR_MS: landed without a result yet, the history shows it when it arrives. The result itself waits on Fade: its revealer
 * resolves a commit-reveal entry and its keeper lists the end in the wallet history.
 *
 * No decision here rests on a blockhash: `signature` is the one of the bytes sent and `resend`
 * sends those bytes, which carry the wallet's blockhash when it refreshed the one built ("expiry of
 * the original blockhash does not prove failure", docs.phantom.com/recipes/transactions/
 * send-solana-v1-transaction.md). The swap fails only on its own confirmed error; one seen landed
 * without its result reads as pending, and one never seen (no confirmed status, no history row) is
 * neither failed nor successful: the buyer checks his wallet (SENT_UNKNOWN, `not-seen`).
 */
export const followResult = async (
  rpc: Rpc<SolanaRpcApi>,
  net: Pick<FadeNetwork, 'apiUrl'>,
  owner: string,
  entry: string,
  signature: string,
  base: ResultBase,
  onPhase: (phase: SwapPhase) => void,
  resend?: () => Promise<unknown>,
): Promise<SwapResult> => {
  const hidden = () => typeof document !== 'undefined' && document.hidden;
  /** Resolves once the tab shows (at once when it does). */
  const untilVisible = () =>
    new Promise<void>((resolve) => {
      if (!hidden()) return resolve();
      const shown = () => {
        if (hidden()) return;
        document.removeEventListener('visibilitychange', shown);
        resolve();
      };
      document.addEventListener('visibilitychange', shown);
    });
  /** Whether a read was left out while the tab was hidden. */
  let skipped = false;
  let seen = false;
  let over = false;
  const landed = () => {
    if (seen) return;
    seen = true;
    onPhase('resolving');
  };
  let fail: (e: SwapRefused) => void = () => {};
  const failed = new Promise<never>((_, reject) => {
    fail = reject;
  });
  failed.catch(() => undefined);

  /**
   * One status read: `landed` or `failed` once `confirmed`, `unread` for a read that failed or went
   * unanswered past STATUS_READ_MS, else null (not seen). `processed` is one validator's view, its
   * error as much as its success (a fork the cluster drops may fail a swap the next block lands):
   * either counts once `confirmed`, which is final within a second under Alpenglow.
   */
  const readStatus = async (): Promise<'landed' | 'failed' | 'unread' | null> => {
    // a timer, not AbortSignal.timeout: the page's own clock (a test's paused one) moves it
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), STATUS_READ_MS);
    const st = await rpc
      .getSignatureStatuses([signature as Signature])
      .send({ abortSignal: deadline.signal })
      .then((r) => r.value[0] ?? null)
      .catch(() => 'unread' as const)
      .finally(() => clearTimeout(timer));
    if (st === 'unread') return st;
    if (!st || st.confirmationStatus === 'processed') return null;
    return st.err ? 'failed' : 'landed';
  };

  const watchLanding = async () => {
    let resends = 0;
    for (let i = 0; i < STATUS_TRIES; i++) {
      await sleep(i < STATUS_FAST_TRIES ? STATUS_EVERY_MS : STATUS_SLOW_EVERY_MS);
      if (seen || over) return;
      // hidden: no read, and none of the tries spent
      if (hidden()) {
        skipped = true;
        i--;
        continue;
      }
      const st = await readStatus();
      if (seen || over) return;
      if (st === 'failed') return fail(new SwapRefused(FAILED_ON_CHAIN));
      if (st === 'landed') return landed();
      if (resend && resends < RESENDS && (i + 1) % RESEND_EVERY_TRIES === 0) {
        resends++;
        // a resend that fails changes nothing: the first send may have landed
        await resend().catch(() => undefined);
      }
    }
  };
  void watchLanding();

  try {
    const start = Date.now();
    for (let at = 0; ; ) {
      const step = at < HISTORY_FAST_FOR_MS ? HISTORY_FAST_EVERY_MS : HISTORY_EVERY_MS;
      at += step;
      if (at > HISTORY_FOR_MS) break;
      await Promise.race([sleep(Math.max(0, start + at - Date.now())), failed]);
      if (hidden()) {
        skipped = true;
        continue;
      }
      const view = await Promise.race([fetchWallet(net.apiUrl, owner).catch(() => null), failed]);
      const row = view?.entries.rows.find((r) => r.entry === entry);
      if (row) landed();
      const end = row ? endOf(row) : null;
      if (end) return resultOf(base, end);
    }
    // reads left out while the tab was hidden: once it shows, the status and the history read once
    // more, again while a read fails (CATCH_UP_*). The status answers only for a swap still in the
    // node's recent statuses (about two minutes: the proxy never searches older history), so past
    // that the history row is what shows a swap that landed. Only a history that answered without
    // the swap's row refuses it as not seen; reads that all failed say nothing, and show it pending.
    if (skipped) {
      over = true;
      await Promise.race([untilVisible(), failed]);
      let statusRead = seen;
      let historyRead = false;
      for (let k = 0; k < CATCH_UP_TRIES && !historyRead; k++) {
        if (k > 0) await sleep(CATCH_UP_EVERY_MS);
        if (!seen && !statusRead) {
          const st = await readStatus();
          if (st === 'failed') throw new SwapRefused(FAILED_ON_CHAIN);
          if (st === 'landed') landed();
          statusRead = st !== 'unread';
        }
        const view = await fetchWallet(net.apiUrl, owner).catch(() => null);
        if (!view) continue;
        historyRead = true;
        const row = view.entries.rows.find((r) => r.entry === entry);
        if (row) landed();
        const end = row ? endOf(row) : null;
        if (end) return resultOf(base, end);
      }
      if (!historyRead) return { ...base, resolved: false, rewarded: false, returned: false, rewardUsdc: 0 };
    }
    // never seen landed (no confirmed status, no history row): no success screen, the buyer checks his wallet
    if (!seen) throw new SwapRefused(SENT_UNKNOWN, 'refused', null, null, 'not-seen');
    return { ...base, resolved: false, rewarded: false, returned: false, rewardUsdc: 0 };
  } finally {
    over = true;
  }
};

const shapeOfRow = (r: WalletEntryRow): ShapeId => {
  // the table's top multiple of the cost: 10x is 10 % back, and so on
  const m = Number(BigInt(r.maxReward) / BigInt(r.price));
  return m >= 100 ? 'full' : m >= 50 ? 'half' : m >= 25 ? 'quarter' : 'tenth';
};

export const historyOf = (
  r: WalletEntryRow,
  legs: Legs | undefined,
  explorer: (sig: string) => string,
  points: EntryPoints | null = null,
): HistoryEntry => {
  const end = endOf(r);
  const outcome: HistoryOutcome = !end ? 'pending' : end.kind === 'rewarded' ? 'cameBack' : end.kind === 'returned' ? 'returned' : 'didNotComeBack';
  const shape = legs?.shape ?? shapeOfRow(r);
  const swapUsd = usdc(BigInt(r.order ?? '0'));
  return {
    id: r.entry,
    at: r.openedAt * 1000,
    legsKnown: !!legs,
    paySymbol: legs?.paySymbol ?? 'USDC',
    payDecimals: legs?.payDecimals ?? 2,
    inAmount: legs?.inAmount ?? swapUsd,
    receiveSymbol: legs?.receiveSymbol ?? '',
    receiveDecimals: legs?.receiveDecimals ?? 2,
    outAmount: legs?.outAmount ?? 0,
    swapUsd,
    shape,
    // the row does not carry the table: the odds recorded at the swap, else the base tier's
    odds: legs?.odds ?? oddsFor(shapeById(shape)),
    outcome,
    rewardUsdc: end?.kind === 'rewarded' ? usdc(end.reward) : 0,
    proofUrl: explorer(end?.signature ?? r.openSig),
    // Fade's index's, never computed here; an entry with no result counts for nothing
    points: outcome === 'returned' ? null : points,
  };
};

/**
 * Where a history's points come from: Fade's index (engine/points.ts), where points are shown. Its
 * failure never fails the history: the points are then left out (null).
 */
export interface HistoryPoints {
  entries(owner: string, signal?: AbortSignal): Promise<Map<string, EntryPoints | null>>;
  total(owner: string, signal?: AbortSignal): Promise<string | null>;
}

/** The longest the history waits for Fade's index: past it, its reads are dropped and the points left out. */
export const HISTORY_POINTS_MS = 4_000;

/** The buyer's own integrator's entries from the wallet history, a page at a time. */
export const historyPage = async (
  net: Pick<FadeNetwork, 'apiUrl' | 'program' | 'explorer'>,
  legs: Record<string, Legs>,
  owner: string,
  cursor: number | null,
  filter: HistoryFilter,
  points?: HistoryPoints,
): Promise<HistoryPage> => {
  // a timer, not AbortSignal.timeout: the page's own clock (a test's fake one) moves it. An index
  // that hangs never holds the history: its reads stop at HISTORY_POINTS_MS, the points left out.
  const deadline = new AbortController();
  const timer = points ? setTimeout(() => deadline.abort(), HISTORY_POINTS_MS) : undefined;
  const bounded = <T>(read: (signal: AbortSignal) => Promise<T>): Promise<T | null> =>
    Promise.race([
      read(deadline.signal).catch(() => null),
      new Promise<null>((resolve) => deadline.signal.addEventListener('abort', () => resolve(null), { once: true })),
    ]);
  const [view, byEntry, total] = await Promise.all([
    fetchWallet(net.apiUrl, owner),
    points ? bounded((s) => points.entries(owner, s)) : null,
    points ? bounded((s) => points.total(owner, s)) : null,
  ]).finally(() => clearTimeout(timer));
  const [integrator] = await findIntegratorPda({ integratorAuthority: address(owner) }, { programAddress: net.program });
  const all = view.entries.rows
    .filter((r) => r.integrator === integrator)
    .map((r) => historyOf(r, legs[r.entry], net.explorer, byEntry?.get(r.entry) ?? null));
  const shown = filter === 'rewarded' ? all.filter((e) => e.outcome === 'cameBack') : all;
  const start = cursor ?? 0;
  const end = start + HISTORY_PAGE;
  return {
    entries: shown.slice(start, end),
    summary: {
      swaps: all.length,
      cameBackUsdc: all.reduce((s, e) => s + e.rewardUsdc, 0),
      swappedUsd: all.reduce((s, e) => s + e.swapUsd, 0),
      points: total,
    },
    next: end < shown.length ? end : null,
  };
};
