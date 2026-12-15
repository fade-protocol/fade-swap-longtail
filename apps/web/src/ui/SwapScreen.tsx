import { useState } from 'react';
import { compact, feePct, fmt, money, moneyDown, oddsText, parseAmount, shortAddress } from '../format';
import { SHAPES, shapeById, type ShapeId } from '../engine/rewards';
import { usdc, type EntryPlan } from '../engine/entryPlan';
import { minimumSwap } from '../engine/minimumSwap';
import { WALLET_FEE_HEADROOM_SOL } from '../engine/maxAmount';
import { SOL_MINT } from '../engine/jupiterTokens';
import type { Balances, Quote, SwapPhase, Token } from '../engine/types';
import { NO_ROOM, type Why } from '../engine/fade/results';
import { ENTRY_SOL_BACK, RETRYING, RETRY_LATER, SWAP_AGAIN_SOON, retried, type Notice } from '../engine/states';
import { KnowBeforeYouSwap } from '../market/KnowCard';
import { PriceHint } from '../market/Market';
import { Chevron } from './Chevron';
import { InfoButton, InfoIcon, InfoSheet } from './Info';
import { TokenIcon } from './TokenIcon';
import { WhySheet } from './WhySheet';
import { riskTag, tokenRisks } from './tokenRisk';
import { FactRow, IssuerControlSheet, IssuerTag, TokenFeeSheet, highFeeLine, leavesWallet, payDebitText, tokenFeeNote } from './TokenFacts';

interface Props {
  connected: boolean;
  pay: Token;
  receive: Token;
  amount: string;
  quote: Quote | null;
  /**
   * The quote on screen was asked for the wallet connected now (his own share tier prices it): one
   * asked before he connected stays on screen while his own comes, with no swap offered on it.
   */
  quoteOwned: boolean;
  /** Why no quote can be had (the engine refused it), in plain copy, and what the screen does about it. */
  quoteNotice: Notice | null;
  /** A busy or offline quote is waiting for its next retry (App's backoff). */
  retrying: boolean;
  balances: Balances | null;
  /**
   * The balances were read in this visit. False: those kept from the wallet's last visit, shown at
   * once while they are read again (marked as updating: no MAX, no "Not enough" from them).
   */
  balancesFresh: boolean;
  /** The last balance read failed: with no balance known, the screen says so and offers a retry. */
  balancesFailed: boolean;
  onRetryBalances: () => void;
  shape: ShapeId;
  /**
   * The buyer picked `shape` himself. A default share that does not fit this swap gives way to the
   * largest that does, silently; a picked one says which share the swap uses instead.
   */
  shapePicked: boolean;
  /** The entry this swap carries for the picked share (null until quoted). */
  plan: EntryPlan | null;
  /** The USDC mint of this network: the entry's cost is paid in it. */
  usdcMint: string;
  phase: SwapPhase | null;
  /** Why the last swap did not go through. */
  error: Notice | null;
  onAmount: (value: string) => void;
  /** Under the minimum: the amount set to the smallest swap this pair takes. */
  onFillMinimum: (amount: number) => void;
  onMax: () => void;
  onOpenPay: () => void;
  onOpenReceive: () => void;
  onFlip: () => void;
  onShape: (shape: ShapeId) => void;
  /** A share capped below this swap: the amount set to its cap, and the share picked. */
  onFitShape: (shape: ShapeId, maxUsd: number) => void;
  onHowItWorks: () => void;
  onConnect: () => void;
  onSwap: () => void;
  /** A busy or offline quote whose retries are spent: the buyer asks again. */
  onRetry: () => void;
  /** A token the swap cannot carry: USDC put on its side instead. */
  onUseUsdc: (side: 'pay' | 'receive') => void;
  /** A side's risk tag tapped: its token's risks shown again (ui/RiskSheet.tsx). */
  onRisk?: (side: 'pay' | 'receive') => void;
}

/**
 * A token's risk on the swap screen (D18): a small tag in its card's last line, beside the USD value,
 * the whole of it a button that opens the token's risks again. In the card, it adds no height, so the
 * swap button stays on a phone's first screen; its hit area reaches past its text.
 */
export const RiskTag = ({ token, tag, onOpen }: { token: Token; tag: { text: string; tone: 'high' | 'warn' }; onOpen: () => void }) => (
  <button type="button" className={`risk-chip ${tag.tone}`} aria-haspopup="dialog" aria-label={`${token.symbol}: ${tag.text}. See its risks`} onClick={onOpen}>
    <svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 3.5 2.8 19.5h18.4L12 3.5Z" />
      <path d="M12 10v4.5" />
      <circle cx="12" cy="17" r="0.6" fill="currentColor" />
    </svg>
    {tag.text}
    {/* a token not verified or flagged shows its short address too: a copy of "USDC" or "SOL" with
        the real one's logo is told apart on every visit, not only in the sheet that opens once */}
    {!token.verified || token.flagged ? (
      <span className="risk-chip-mint" translate="no">
        {' · '}
        {shortAddress(token.mint)}
      </span>
    ) : null}
  </button>
);

/** The sheet a tap on the screen opened: a refusal's "Why?", the entry, the SOL needed, a capped share, a token's fee or its issuer's control. */
type Info =
  | { kind: 'why'; why: Why }
  | { kind: 'entry' }
  | { kind: 'sol' }
  | { kind: 'walletFee' }
  | { kind: 'capped'; shape: ShapeId; maxUsd: number; open: boolean }
  | { kind: 'tokenFee' }
  | { kind: 'issuer'; symbol: string };

/** A refusal in one line, the whole of it a button that opens its "Why?" sheet. */
const NoticeRow = ({ text, onWhy }: { text: string; onWhy: () => void }) => (
  <button type="button" className="notice-row warn" aria-haspopup="dialog" onClick={onWhy}>
    <InfoIcon size={16} />
    <span className="notice-text">{text}</span>
    <span className="notice-why">Why?</span>
  </button>
);

/** The 1 %'s label on every screen (founders, 9 December 2026; before, "Reward entry"). */
export const REWARD_FEE = 'Reward fee';
/** The entry's cost, as the sheet opened from its line says it (the terms' own words: a reward entry). */
export const ENTRY_INFO = '1% of your swap, paid in USDC in the same transaction. It is your entry for the reward above. It goes to the Fade protocol, which pays rewards from its vault. Fade Swap keeps none of it.';
/** Paying SOL: why the screen keeps the wallet's fee bound besides the SOL needed. */
export const WALLET_FEE_INFO = `Your wallet may raise the network fee before you approve, up to ${WALLET_FEE_HEADROOM_SOL} SOL. Paying with SOL, that much stays in your wallet besides the SOL needed, so the swap still fits if it does.`;
export const SOL_INFO = `Covers the network fee and the small accounts this swap opens (your token account, your reward entry). ${ENTRY_SOL_BACK}`;


const PHASE_LABEL: Record<SwapPhase, string> = {
  signing: 'Approve in your wallet',
  confirming: 'Confirming swap…',
  resolving: 'Swap done',
};

const usdLabel = (usd: number | null | undefined) => (usd ? `≈ $${money(usd)}` : '');

const floorAt = (n: number, decimals: number) => Math.floor(n * 10 ** decimals + 1e-7) / 10 ** decimals;

/**
 * A balance in a phone's width: millions and more in short (12.3M), thousands to 2 decimals at most.
 * Rounded down, never up: it never reads more than the wallet holds (239.757056 reads 239.75).
 */
export const balanceText = (n: number, displayDecimals: number): string => {
  if (n === 0) return '0';
  if (n >= 1e6) {
    const size = n >= 1e9 ? 1e9 : 1e6;
    return compact(floorAt(n / size, n / size < 100 ? 1 : 0) * size);
  }
  const decimals = n >= 1_000 ? Math.min(displayDecimals, 2) : displayDecimals;
  return fmt(floorAt(n, decimals), decimals);
};

/**
 * A USDC amount to its base unit, never rounded: at least 2 decimals, at most 6 (2.375, 2.38, 0.0101).
 * The reward fee is shown so, so that the amount, the fee and the total shown add up.
 */
export const usdcText = (n: number): string => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });

/** Under the amount paid in USDC: the reward fee on top, and what leaves the wallet in all, both exact. */
export const feeOnTopText = (amount: number, cost: number): string => {
  const total = Number(BigInt(Math.round(amount * 1e6)) + BigInt(Math.round(cost * 1e6))) / 1e6;
  return `+ ${usdcText(cost)} USDC reward fee · ${usdcText(total)} USDC in total`;
};

/** The reward fee's line: 1 % of the swap, or of the part the vault covers when it covers only part. */
export const rewardFeeText = (cost: number, coveredUsd: number | null): string =>
  coveredUsd === null ? `${usdcText(cost)} USDC (1%)` : `${usdcText(cost)} USDC (1% of ${money(coveredUsd)} USD)`;

/** What passes the balance first: the amount, a token's transfer fee, the reward fee (or its conversion), the SOL needed, or the wallet's fee bound. */
export type Shortfall = 'amount' | 'tokenFee' | 'fee' | 'solNeeded' | 'walletFee';

/**
 * Whether what leaves the wallet passes the balance, counted in base units of the token paid with
 * (never a float sum: 50.03 + 0.5003 is a hair over 50.5303 in floats), and which part passes it
 * first; null when it all fits. `fee` is the reward fee in base units (paying USDC) or the
 * conversion's input in tokens; `solNeeded`, paying SOL, the quote's "SOL needed", which comes with
 * the wallet's fee bound (engine/maxAmount.ts `WALLET_FEE_HEADROOM_SOL`).
 */
export const shortfall = (o: { decimals: number; balance: number; qty: number; tokenFee?: number; fee: bigint | number; solNeeded: number | null }): Shortfall | null => {
  const units = (x: number) => BigInt(Math.round(x * 10 ** o.decimals));
  const balance = units(o.balance);
  let total = units(o.qty);
  if (total > balance) return 'amount';
  // a Token-2022 token's transfer fee, on top of the amount the swap spends (engine quote `transferFee.pay`)
  if (o.tokenFee) {
    total += units(o.tokenFee);
    if (total > balance) return 'tokenFee';
  }
  total += typeof o.fee === 'bigint' ? o.fee : units(o.fee);
  if (total > balance) return 'fee';
  if (o.solNeeded === null) return null;
  total += units(o.solNeeded);
  if (total > balance) return 'solNeeded';
  total += units(WALLET_FEE_HEADROOM_SOL);
  return total > balance ? 'walletFee' : null;
};

/** The main button when the balance falls short, naming what passes it. */
export const notEnoughText = (symbol: string, short: Shortfall): string =>
  short === 'amount'
    ? `Not enough ${symbol}`
    : `Not enough ${symbol} (incl. ${short === 'tokenFee' ? 'token fee' : short === 'fee' ? '1% reward fee' : short === 'solNeeded' ? 'SOL needed' : 'wallet fee'})`;

/**
 * A token paid with a transfer fee: what its move into the swap withholds, on top of what the swap
 * spends (pay token units): the quote's fee on the amount, and, when part of the input is converted
 * to pay the entry (no USDC side, `converted`), the fee on that part too, since both leave the wallet
 * in one move (jupiterCheck.ts: grossed up together). The cap applies to the one move. 0 without a fee.
 */
export const payTokenFeeOf = (q: Pick<Quote, 'transferFee'> | null, converted: number | null): number => {
  const f = q?.transferFee?.pay;
  if (!f || f.bps <= 0) return 0;
  if (!converted || converted <= 0) return f.amount;
  return Math.min(f.amount + (converted * f.bps) / (10_000 - f.bps), f.maxAmount);
};

/** The "Token fee" row: what the token program withholds on this swap, per side with a fee (`payFee`, the pay side's from `payTokenFeeOf`). */
export const tokenFeeText = (
  q: Pick<Quote, 'transferFee'>,
  pay: Pick<Token, 'symbol' | 'displayDecimals'>,
  receive: Pick<Token, 'symbol' | 'displayDecimals'>,
  payFee: number = q.transferFee?.pay?.amount ?? 0,
): string | null => {
  const parts: string[] = [];
  const f = q.transferFee;
  if (f?.pay && f.pay.bps > 0) parts.push(`${fmt(payFee, pay.displayDecimals)} ${pay.symbol} (${feePct(f.pay.bps)})`);
  if (f?.receive && f.receive.bps > 0) parts.push(`${fmt(f.receive.amount, receive.displayDecimals)} ${receive.symbol} (${feePct(f.receive.bps)})`);
  return parts.length ? parts.join(' · ') : null;
};

/** The reward area's light line for a token fee of 1 % to 5 % (ui/TokenFacts.tsx). */
export { tokenFeeNote };

/**
 * The balances the screen and the swap may go by: those read in this visit, or those kept from the
 * wallet's last visit while the read that replaces them is under way (shown as updating); none once
 * that read failed, when the screen says the balance is unavailable (App's `balancesFresh`,
 * `balancesFailed`).
 */
export const usableBalances = (balances: Balances | null, fresh: boolean, failed: boolean): Balances | null => (fresh || !failed ? balances : null);

/**
 * No USDC side (D-4): how the entry is paid, as the screen shows it and as the swap asks for it (the
 * engine refuses a swap whose own fresh read decides otherwise): from the USDC he holds when it
 * covers the cost, otherwise by a conversion; with no balance to go by, by a conversion.
 */
export const entryPaidBy = (balances: Balances | null, usdcMint: string, costUsdc: number): 'usdc' | 'conversion' =>
  (balances?.[usdcMint] ?? 0) < costUsdc ? 'conversion' : 'usdc';

/** An amount's size class: a long number steps its type down so it stays whole beside the token button. */
export const amountSize = (text: string): string => (text.length > 13 ? ' amount-xlong' : text.length > 9 ? ' amount-long' : '');

/** The rate, one pay token in received, or the other way round when that would round to nothing. */
export const rateText = (rate: number, pay: Token, receive: Token): string =>
  rate > 0 && rate < 0.0001
    ? `1 ${receive.symbol} ≈ ${fmt(1 / rate, pay.displayDecimals > 2 ? 4 : 2)} ${pay.symbol}`
    : `1 ${pay.symbol} ≈ ${fmt(rate, receive.displayDecimals > 2 ? 4 : 2)} ${receive.symbol}`;

/**
 * A share whose cap sits under the smallest swap: no amount takes it now, so it offers no "swap up to
 * its cap instead", which would land under the minimum and back (the loop seen at a 5 USD minimum).
 */
export const closedNote = (label: string, maxUsd: number): string =>
  `${label} isn’t available right now: it covers swaps up to ${moneyDown(maxUsd)} USD, under the smallest swap. The limit grows with Fade’s vault.`;

export const SwapScreen = (p: Props) => {
  const [info, setInfo] = useState<Info | null>(null);
  const qty = parseAmount(p.amount);
  const valid = qty > 0 && p.quote !== null;
  const q = valid ? p.quote! : null;
  const notice = qty > 0 && p.quote === null ? p.quoteNotice : null;
  const unpriced = notice !== null;
  // the kill switch, read from every quote (a swap refused by it re-quotes): no swap button at
  // all, the buyer's funds untouched
  const paused = notice?.kind === 'paused';
  const pricing = qty > 0 && p.quote === null && !unpriced;
  const plan = valid ? p.plan : null;
  const entry = plan?.ok ? plan : null;
  const cost = entry ? usdc(entry.cost) : 0;
  const picked = shapeById(p.shape);
  const used = entry ? shapeById(entry.shape) : picked;
  const capOf = (id: ShapeId) => usdc(entry?.offers.find((o) => o.shape === id)?.maxSwap ?? 0n);
  // under the minimum: the smallest swap this pair takes, from this quote (engine/minimumSwap.ts)
  const minimum = q && plan && !plan.ok && plan.reason === 'belowMinimum' ? minimumSwap(q, plan.minSwap, p.usdcMint) : null;
  // no amount typed: no odds, no reward fee; they come with the amount
  const typed = qty > 0;
  // unknown until read: never shown as 0, never a "Not enough"; kept from the last visit, shown as
  // updating and never a "Not enough" either; once the read that replaces them failed, the kept
  // balances are not shown (the balance unavailable) and decide nothing
  const stale = !p.balancesFresh;
  const usable = usableBalances(p.balances, p.balancesFresh, p.balancesFailed);
  const balanceShown = usable !== null && p.pay.mint in usable;
  const balanceKnown = balanceShown && !stale;
  const balance = balanceShown ? (usable?.[p.pay.mint] ?? 0) : 0;
  // no USDC side (D-4): the entry is paid from the USDC he holds when it covers the cost, otherwise
  // by converting part of what he pays (the quote's conversion, scaled to a capped entry's cost);
  // while his balances are being read, how it is paid is marked as updating with them
  const conversion = q?.conversion ?? null;
  const converted = conversion && entry && entryPaidBy(usable, p.usdcMint, cost) === 'conversion' ? conversion.inAmount * (q!.usd > 0 ? Math.min(1, (cost * 100) / q!.usd) : 1) : null;
  const paidWithUpdating = p.connected && stale && !p.balancesFailed && entry !== null;
  // what leaves the wallet besides the amount, in base units of the token paid with (so a MAX whose
  // total fits the balance to the unit is never refused by a float sum): paying in USDC, the
  // entry's cost on top of the swap; with a conversion, its input; paying SOL, the SOL the swap needs
  // and the wallet's fee bound stay in the wallet (engine/maxAmount.ts). The label names the first
  // of them that passes the balance.
  // a Token-2022 token paid with a transfer fee: the move into the swap carries it on top
  // (with the entry paid by a conversion, on the converted part as well: one move carries both)
  const payTokenFee = payTokenFeeOf(q, converted);
  const short = shortfall({
    decimals: p.pay.decimals,
    balance,
    qty,
    tokenFee: payTokenFee,
    fee: p.pay.mint === p.usdcMint && entry ? entry.cost : converted !== null ? converted : 0,
    solNeeded: q && p.pay.mint === SOL_MINT && q.solNeededSol != null ? q.solNeededSol : null,
  });
  const tooMuch = p.connected && valid && balanceKnown && short !== null;
  const refusal = valid ? q!.refusal : null;
  const busy = p.phase !== null;
  const noRoom = !!plan && !plan.ok && plan.reason === 'noRoom';
  // a token the swap cannot carry: the side to change, from the engine's refusal
  const unsupported = notice?.why?.kind === 'unsupported' ? notice.why : null;
  // USDC on the refused side in one tap, unless the other side is USDC already (USDC to USDC is no swap)
  const usdcFix = unsupported && (unsupported.side === 'pay' ? p.receive : p.pay).mint !== p.usdcMint ? unsupported.side : null;
  const why = (w: Why) => () => setInfo({ kind: 'why', why: w });
  // a Token-2022 side's own features, from the quote (its mints read on chain): a fee above 5 % in
  // force or scheduled (the warning), from 1 % (the light line), the received token's issuer control
  const facts = q && typed && !refusal;
  const feeWarning = facts ? highFeeLine(q!, p.pay, p.receive) : null;
  // a high fee on the token paid with: what leaves the wallet with it, under "You pay" (the amount typed excludes it)
  const payDebit = facts ? payDebitText(q!, p.pay, leavesWallet(q!, converted, payTokenFee)) : null;
  const feeNote = facts ? tokenFeeNote(q!, p.pay, p.receive) : null;
  const issuerControl = !!facts && !!q!.permanentDelegate?.receive;
  // each side's strongest risk (ui/tokenRisk.ts), a tag that opens its sheet again
  const payRisk = riskTag(tokenRisks(p.pay, p.usdcMint));
  const receiveRisk = riskTag(tokenRisks(p.receive, p.usdcMint));

  let mainLabel = 'Swap';
  let mainAction: (() => void) | undefined = p.onSwap;
  if (busy) {
    mainLabel = PHASE_LABEL[p.phase!];
    mainAction = undefined;
  } else if (!p.connected) {
    mainLabel = 'Connect wallet';
    mainAction = p.onConnect;
  } else if (unpriced && retried(notice!)) {
    mainLabel = p.retrying ? 'Trying again…' : 'Try again';
    mainAction = p.retrying ? undefined : p.onRetry;
  } else if (unsupported) {
    mainLabel = 'Choose another token';
    mainAction = unsupported.side === 'pay' ? p.onOpenPay : p.onOpenReceive;
  } else if (unpriced) {
    mainLabel = 'Swap unavailable';
    mainAction = undefined;
  } else if (pricing) {
    mainLabel = 'Fetching prices…';
    mainAction = undefined;
  } else if (!valid) {
    mainLabel = 'Enter an amount';
    mainAction = undefined;
  } else if (refusal) {
    mainLabel = 'Swap unavailable';
    mainAction = undefined;
  } else if (noRoom) {
    mainLabel = 'Try again later';
    mainAction = undefined;
  } else if (minimum) {
    mainLabel = `Minimum ${money(minimum.usd)} USD`;
    mainAction = undefined;
  } else if (tooMuch) {
    mainLabel = notEnoughText(p.pay.symbol, short!);
    mainAction = undefined;
  } else if (!p.quoteOwned) {
    // asked before this wallet connected: his own quote (his share tier) is on its way
    mainAction = undefined;
  }

  let reward;
  if (unpriced) {
    reward = (
      <>
        {notice!.why ? <NoticeRow text={notice!.message} onWhy={why(notice!.why)} /> : <p className="reward-note warn">{notice!.message}</p>}
        {retried(notice!) && !paused && <p className="reward-note muted">{p.retrying ? RETRYING : RETRY_LATER}</p>}
        {usdcFix && (
          <p className="reward-fix">
            <button type="button" className="link-button" onClick={() => p.onUseUsdc(usdcFix)} disabled={busy}>
              {usdcFix === 'receive' ? 'Receive USDC instead' : 'Pay with USDC instead'}
            </button>
          </p>
        )}
      </>
    );
  } else if (pricing) {
    reward = (
      <div className="reward-amount skeleton" aria-hidden="true">
        <span className="skeleton-bar wide" />
        <span className="skeleton-bar" />
      </div>
    );
  } else if (!valid) {
    reward = <p className="reward-note muted">Enter an amount to see your reward.</p>;
  } else if (refusal) {
    reward = <p className="reward-note warn">{refusal}</p>;
  } else if (noRoom) {
    reward = <NoticeRow text={NO_ROOM} onWhy={why({ kind: 'noRoom' })} />;
  } else if (minimum) {
    // not an error: what the smallest swap is, and one tap to it
    reward = (
      <>
        <p className="reward-note muted">Swaps start at {money(minimum.usd)} USD.</p>
        {minimum.amount !== null && (
          <p className="reward-fix">
            <button type="button" className="link-button" onClick={() => p.onFillMinimum(minimum.amount!)} disabled={busy}>
              Use {money(minimum.usd)} USD
            </button>
          </p>
        )}
      </>
    );
  } else if (entry) {
    reward = (
      <>
        <div className="reward-amount">
          <span className="reward-usdc">+{money(usdc(entry.maxReward))} USDC</span>
          <span className="reward-odds">1 in {oddsText(entry.odds)} chance</span>
        </div>
        {/* a default that does not fit gives way silently: the highlighted share is the one used */}
        {entry.adjusted === 'shape' && p.shapePicked && (
          <p className="reward-note small muted">
            {picked.longLabel} is limited to swaps up to {moneyDown(capOf(picked.id))} USD right now, so this one uses {used.longLabel}.
          </p>
        )}
        {entry.adjusted === 'partial' && (
          <p className="reward-note small muted">
            Fade’s vault covers the first {money(usdc(entry.covered))} USD of this swap.
          </p>
        )}
      </>
    );
  }

  const capped = info?.kind === 'capped' ? info : null;
  const out = q ? fmt(q.outAmount, p.receive.displayDecimals) : '0';

  return (
    <>
      <section className="hero">
        <h1 className="hero-title">
          Win your <span className="hero-accent">swap back</span>.
        </h1>
      </section>

      <div className="card">
        <div className="card-top">
          <label htmlFor="pay-amount">You pay</label>
          {!p.connected ? (
            <button type="button" className="balance-action link-button" onClick={p.onConnect}>
              Connect to see balance
            </button>
          ) : balanceShown ? (
            <span className={stale ? 'balance updating' : 'balance'} aria-busy={stale ? 'true' : undefined}>
              <span className="balance-text" title={stale ? 'Updating' : `${fmt(balance, p.pay.decimals)} ${p.pay.symbol}`}>
                Balance {balanceText(balance, p.pay.displayDecimals)} {p.pay.symbol}
              </span>
              {balance > 0 && (
                <button type="button" className="max-button" onClick={p.onMax} disabled={busy || stale}>
                  <span>MAX</span>
                </button>
              )}
            </span>
          ) : p.balancesFailed ? (
            <span className="balance">
              <span className="balance-text">Balance unavailable</span>
              <button type="button" className="balance-action link-button" onClick={p.onRetryBalances}>
                Retry
              </button>
            </span>
          ) : (
            <span className="balance" aria-busy="true">
              <span className="balance-text">Balance …</span>
            </span>
          )}
        </div>
        <div className="card-row">
          <input
            id="pay-amount"
            className={`amount-input${amountSize(p.amount)}`}
            inputMode="decimal"
            autoComplete="off"
            placeholder="0.0"
            value={p.amount}
            disabled={busy}
            onChange={(e) => p.onAmount(e.target.value.replace(/[^0-9.,]/g, ''))}
          />
          <button className="token-button" onClick={p.onOpenPay} disabled={busy} aria-label={`Pay with ${p.pay.symbol}, change token`}>
            <TokenIcon token={p.pay} size={24} />
            <span className="token-symbol">{p.pay.symbol}</span> ▾
          </button>
        </div>
        <div className={payRisk ? 'card-sub card-sub-split' : 'card-sub'}>
          <span>
            {entry && p.pay.mint === p.usdcMint ? feeOnTopText(qty, cost) : usdLabel(q?.usd)}
            {payDebit && (
              <>
                {q?.usd ? ' · ' : ''}
                <span className="pay-debit">{payDebit}</span>
              </>
            )}
          </span>
          {payRisk && <RiskTag token={p.pay} tag={payRisk} onOpen={() => p.onRisk?.('pay')} />}
        </div>
      </div>

      <div className="flip-wrap">
        <button className="flip" onClick={p.onFlip} disabled={busy} aria-label="Switch the two tokens">
          <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M7 4v16M3 16l4 4 4-4M17 20V4M13 8l4-4 4 4" />
          </svg>
        </button>
      </div>

      <div className="card">
        <div className="card-top">
          <span>You receive</span>
        </div>
        <div className="card-row">
          <div className={`amount-out${amountSize(out)}`} title={out}>
            {out}
          </div>
          <button className="token-button" onClick={p.onOpenReceive} disabled={busy} aria-label={`Receive ${p.receive.symbol}, change token`}>
            <TokenIcon token={p.receive} size={24} />
            <span className="token-symbol">{p.receive.symbol}</span> ▾
          </button>
        </div>
        <div className="card-sub card-sub-split">
          <span>{usdLabel(q?.outUsd)}</span>
          {(issuerControl || receiveRisk) && (
            <span className="card-tags">
              {receiveRisk && <RiskTag token={p.receive} tag={receiveRisk} onOpen={() => p.onRisk?.('receive')} />}
              {issuerControl && <IssuerTag symbol={p.receive.symbol} onOpen={() => setInfo({ kind: 'issuer', symbol: p.receive.symbol })} />}
            </span>
          )}
        </div>
      </div>

      <section className="reward" aria-labelledby="reward-title">
        <div className="reward-head">
          <h2 className="reward-title" id="reward-title">
            Potential reward
          </h2>
          <InfoButton label="How rewards work" onClick={p.onHowItWorks} />
        </div>
        <div aria-live="polite">
          {reward}
          {feeNote && <p className="reward-note small muted">{feeNote}</p>}
        </div>
        {/* a fee above 5 %: the swap goes ahead, the screen says whose fee it is (founders, 15 December
            2026); outside the reward's live region, so it is never read as part of the reward */}
        {feeWarning && <FactRow text={feeWarning} onOpen={() => setInfo({ kind: 'tokenFee' })} />}
        <div className="shapes" role="group" aria-label="Share of your swap that can come back">
          {SHAPES.map((s) => {
            const offer = plan?.offers.find((o) => o.shape === s.id);
            // a cap shows only once the swap carries an entry: never under the minimum. A share whose
            // cap sits under the smallest swap (closed) is shown capped too, without "swap up to it"
            const isCapped = !!entry && !!offer && !offer.fits && s.id !== used.id;
            const closed = isCapped && !offer.open;
            const maxUsd = offer ? usdc(offer.maxSwap) : 0;
            // the buyer's own odds come with the quote (his tier): none shown before, never a guess
            const oddsLabel = offer ? `, 1 in ${oddsText(offer.odds)}` : '';
            return (
              <button
                key={s.id}
                type="button"
                className={`shape${isCapped ? ' capped' : ''}`}
                // the share the swap really uses, not the one remembered
                aria-pressed={s.id === used.id}
                aria-haspopup={isCapped ? 'dialog' : undefined}
                aria-label={
                  closed
                    ? `${s.longLabel}${oddsLabel}, not available right now`
                    : isCapped
                      ? `${s.longLabel}${oddsLabel}, limited to swaps up to ${moneyDown(maxUsd)} USD right now`
                      : `${s.longLabel}${oddsLabel}`
                }
                disabled={busy || !!refusal || paused}
                onClick={() => (isCapped ? setInfo({ kind: 'capped', shape: s.id, maxUsd, open: !closed }) : p.onShape(s.id))}
              >
                <span className="shape-top">
                  <span className="shape-share">{s.label}</span>
                  {isCapped && <InfoIcon size={12} className="shape-info" />}
                </span>
                {offer ? (
                  <span className="shape-odds">1 in {oddsText(offer.odds)}</span>
                ) : (
                  pricing && <span className="shape-odds skeleton-bar" aria-hidden="true" />
                )}
              </button>
            );
          })}
        </div>
      </section>

      <details className="tx-details">
        <summary>
          <span className="tx-title">
            <span className="tx-title-long">Transaction details</span>
            <span className="tx-title-short">
              Details
            </span>
          </span>
          <span className="tx-fee">
            {typed && `${REWARD_FEE} ${entry ? `${usdcText(cost)} USDC` : '1%'}`}
            <Chevron />
          </span>
        </summary>
        <div className="tx-rows">
          {typed && (
            <div>
              <span className="tx-label">
                {REWARD_FEE}
                <InfoButton label="About the reward fee" onClick={() => setInfo({ kind: 'entry' })} />
              </span>
              <span>{entry ? rewardFeeText(cost, entry.adjusted === 'partial' ? usdc(entry.covered) : null) : '1% of swap'}</span>
            </div>
          )}
          <div>
            <span>Rate</span>
            <span>{q ? rateText(q.rate, p.pay, p.receive) : '-'}</span>
          </div>
          <div>
            <span>Slippage</span>
            <span>{q ? `${fmt(q.slippageBps / 100, 1)}%` : '0.5%'}</span>
          </div>
          <div>
            <span>Minimum received</span>
            <span>{q ? `${fmt(q.minOut, p.receive.displayDecimals)} ${p.receive.symbol}` : '-'}</span>
          </div>
          {q && tokenFeeText(q, p.pay, p.receive, payTokenFee) && (
            <div>
              <span className="tx-label">
                Token fee
                <InfoButton label="About the token fee" onClick={() => setInfo({ kind: 'tokenFee' })} />
              </span>
              <span>{tokenFeeText(q, p.pay, p.receive, payTokenFee)}</span>
            </div>
          )}
          <div>
            <span>Price impact</span>
            <span>{q?.priceImpactPct != null ? (q.priceImpactPct < 0.01 ? '< 0.01%' : `${fmt(q.priceImpactPct, 2)}%`) : '-'}</span>
          </div>
          {conversion && (
            <div>
              <span>{REWARD_FEE} paid with</span>
              <span className={paidWithUpdating ? 'updating' : undefined} aria-busy={paidWithUpdating ? 'true' : undefined} title={paidWithUpdating ? 'Updating' : undefined}>
                {converted !== null ? `${fmt(converted, p.pay.displayDecimals)} ${p.pay.symbol} swapped to USDC` : entry ? 'USDC in your wallet' : '-'}
              </span>
            </div>
          )}
          {conversion && converted !== null && (
            <div>
              <span>Conversion price impact</span>
              <span>{conversion.priceImpactPct != null ? (conversion.priceImpactPct < 0.01 ? '< 0.01%' : `${fmt(conversion.priceImpactPct, 2)}%`) : '-'}</span>
            </div>
          )}
          <div>
            <span>Network fee</span>
            <span>{q ? `≈ ${q.networkFeeSol} SOL` : '-'}</span>
          </div>
          {q?.solNeededSol != null && (
            <div>
              <span className="tx-label">
                SOL needed
                <InfoButton label="About the SOL needed" onClick={() => setInfo({ kind: 'sol' })} />
              </span>
              <span>{`≈ ${q.solNeededSol} SOL`}</span>
            </div>
          )}
          {q?.solNeededSol != null && p.pay.mint === SOL_MINT && (
            <div>
              <span className="tx-label">
                Wallet fee, at most
                <InfoButton label="About the wallet fee" onClick={() => setInfo({ kind: 'walletFee' })} />
              </span>
              <span>{`${WALLET_FEE_HEADROOM_SOL} SOL`}</span>
            </div>
          )}
          <div>
            <span>Route</span>
            <span>{q?.route ?? 'Jupiter'}</span>
          </div>
        </div>
      </details>

      {q && <PriceHint pay={p.pay.mint} receive={p.receive.mint} inAmount={q.inAmount} outAmount={q.outAmount} />}
      {!paused && (
        <button className="main-button" disabled={!mainAction} onClick={mainAction}>
          {busy && <span className="spinner" aria-hidden="true" />}
          {mainLabel}
        </button>
      )}
      {p.error && (
        <div className="error-line" role="alert">
          {p.error.why ? (
            <NoticeRow text={p.error.message} onWhy={why(p.error.why)} />
          ) : retried(p.error) ? (
            `${p.error.message} ${SWAP_AGAIN_SOON}`
          ) : (
            p.error.message
          )}
        </div>
      )}
      {/* the check that refused, for a report: closed by default, never at first level */}
      {p.error?.detail && (
        <details className="error-details">
          <summary>Details</summary>
          <span className="error-code">Code: {p.error.detail}</span>
        </details>
      )}
      {/* display only (market/KnowCard.tsx), the screen's one place for market data: beside the swap on a
          wide screen; on a phone after the swap button, so that the amounts, the tokens and the button
          stay on the first screen */}
      <KnowBeforeYouSwap token={p.receive} quoteKey={q ? `${q.inAmount}:${q.outAmount}` : null} />

      {info?.kind === 'why' && <WhySheet why={info.why} onClose={() => setInfo(null)} />}
      {info?.kind === 'tokenFee' && q && <TokenFeeSheet quote={q} pay={p.pay} receive={p.receive} payFee={payTokenFee} converted={converted} onClose={() => setInfo(null)} />}
      {info?.kind === 'issuer' && <IssuerControlSheet symbol={info.symbol} onClose={() => setInfo(null)} />}
      {info?.kind === 'entry' && (
        <InfoSheet title={REWARD_FEE} onClose={() => setInfo(null)}>
          <p className="sheet-note">{ENTRY_INFO}</p>
        </InfoSheet>
      )}
      {info?.kind === 'sol' && (
        <InfoSheet title="SOL needed" onClose={() => setInfo(null)}>
          <p className="sheet-note">{SOL_INFO}</p>
        </InfoSheet>
      )}
      {info?.kind === 'walletFee' && (
        <InfoSheet title="Wallet fee" onClose={() => setInfo(null)}>
          <p className="sheet-note">{WALLET_FEE_INFO}</p>
        </InfoSheet>
      )}
      {capped && (
        <InfoSheet title={shapeById(capped.shape).longLabel} onClose={() => setInfo(null)}>
          <p className="sheet-note">
            {capped.open
              ? `${shapeById(capped.shape).longLabel} covers swaps up to ${moneyDown(capped.maxUsd)} USD right now. The limit grows with Fade’s vault.`
              : closedNote(shapeById(capped.shape).longLabel, capped.maxUsd)}
          </p>
          <div className="sheet-actions">
            {capped.open && (
              <button
                type="button"
                className="main-button"
                onClick={() => {
                  p.onFitShape(capped.shape, capped.maxUsd);
                  setInfo(null);
                }}
              >
                Swap {moneyDown(capped.maxUsd)} USD instead
              </button>
            )}
            <button type="button" className="secondary-button" onClick={() => setInfo(null)}>
              Keep {used.longLabel}
            </button>
          </div>
        </InfoSheet>
      )}
    </>
  );
};
