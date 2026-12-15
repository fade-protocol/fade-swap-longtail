// What a Token-2022 token itself does, said on the swap screen and in the picker (founders, 15
// December 2026; docs/product-definition.md D17): a transfer fee above 5 %, which no longer refuses
// the swap but shows a warning that the fee is the token's own, set by its issuer, not Fade's; and a
// permanent delegate, its issuer's power over every holder's balance, said as a property of the
// token, neutral. The fee's warning is one compact row and the issuer's control a small tag in the
// receive card, each opening a short sheet (the screen's own sheets' pattern), so the swap button
// stays on a phone's first screen. Display only: the quote's numbers
// (engine `Quote.transferFee`, `Quote.permanentDelegate`) and the Worker's summary in the picker.
import { feePct, fmt } from '../format';
import { HIGH_TRANSFER_FEE_BPS, NOTED_TRANSFER_FEE_BPS } from '../engine/token2022';
import type { Quote, Token } from '../engine/types';
import { InfoIcon, InfoSheet } from './Info';

type Side = 'pay' | 'receive';
/** A quote's fee fields; its amounts, when given, let a capped fee's real share be measured. */
type FeeOf = Pick<Quote, 'transferFee'> & Partial<Pick<Quote, 'inAmount' | 'outAmount' | 'debit'>>;
type Named = Pick<Token, 'symbol'> & Partial<Pick<Token, 'displayDecimals'>>;
type Shown = Pick<Token, 'symbol' | 'displayDecimals'>;

/** "a 5% fee", "an 8% fee", "an 11% fee": the article as the number is said. */
export const aFee = (bps: number): string => {
  const pct = feePct(bps);
  return `${/^8|^1[18](\.|%)/.test(pct) ? 'an' : 'a'} ${pct} fee`;
};

/** A side's fee rates: in force, and the one scheduled for a later epoch when it differs; null without a fee setting. */
const ratesOf = (q: FeeOf, side: Side): { now: number; next: number | null } | null => {
  const f = q.transferFee?.[side];
  return f ? { now: f.bps, next: f.nextBps ?? null } : null;
};

/**
 * The share of the move a side's fee in force takes on this swap, from the quote's amounts: the pay
 * side's fee of what leaves the wallet, the receive side's of what the last move carried. Below the
 * rate when the per-transfer cap binds; the rate itself when the quote carries no amounts.
 */
const takenShare = (q: FeeOf, side: Side): number => {
  const f = q.transferFee?.[side];
  if (!f) return 0;
  const moved = side === 'pay' ? q.debit : q.outAmount !== undefined ? q.outAmount + f.amount : undefined;
  return moved !== undefined && moved > 0 ? f.amount / moved : f.bps / 10_000;
};

/** Whether a side's fee in force takes more than 5 % on this swap: its rate above 5 %, and its cap not keeping it under. */
export const highInForce = (q: FeeOf, side: Side): boolean => {
  const r = ratesOf(q, side);
  return !!r && r.now > HIGH_TRANSFER_FEE_BPS && takenShare(q, side) > HIGH_TRANSFER_FEE_BPS / 10_000;
};

/**
 * Whether the screen warns of a side's fee (`HIGH_TRANSFER_FEE_BPS`): the fee in force takes more
 * than 5 % of this swap (a high rate whose cap keeps it under is the light note's), or the rate
 * scheduled is above 5 % (its cap then is not known to bind).
 */
export const highFee = (q: FeeOf, side: Side): boolean => {
  const r = ratesOf(q, side);
  return !!r && (highInForce(q, side) || (r.next ?? 0) > HIGH_TRANSFER_FEE_BPS);
};

/** The sides whose fee the warning and its sheet speak of: those above 5 %. */
export const highFeeSides = (q: FeeOf): Side[] => (['pay', 'receive'] as const).filter((s) => highFee(q, s));

/**
 * What leaves the wallet for this swap when the token paid with has a fee (pay token units): the
 * amount, the part converted to pay the entry (no USDC side), and the fee on both (`payFee`,
 * SwapScreen `payTokenFeeOf`).
 */
export const leavesWallet = (q: Pick<Quote, 'inAmount'>, converted: number | null, payFee: number): number => q.inAmount + (converted ?? 0) + payFee;

/**
 * The warning's one line, for each side above 5 %: the fee in force, or the one its issuer scheduled
 * when only that one is; null when no side is above 5 %. What leaves the wallet with a high fee on
 * the token paid with is said under "You pay" (`payDebitText`).
 */
export const highFeeLine = (q: FeeOf, pay: Named, receive: Named): string | null => {
  const sides = highFeeSides(q);
  const symbolOf = (side: Side) => (side === 'pay' ? pay : receive).symbol;
  if (sides.length === 2) {
    // both sides: one sentence, each side's rate in brackets, so the line stays short on a phone
    const rate = (side: Side) => {
      const r = ratesOf(q, side)!;
      return highInForce(q, side) ? feePct(r.now) : r.now > 0 ? `${feePct(r.now)}, ${feePct(r.next!)} soon` : `${feePct(r.next!)} soon`;
    };
    return `${symbolOf('pay')} and ${symbolOf('receive')} charge a fee on every transfer (${symbolOf('pay')} ${rate('pay')}; ${symbolOf('receive')} ${rate('receive')}), set by their issuers, not by Fade.`;
  }
  if (!sides.length) return null;
  const side = sides[0];
  const r = ratesOf(q, side)!;
  const symbol = symbolOf(side);
  return `${highInForce(q, side) ? `${symbol} charges ${aFee(r.now)} on every transfer` : `${symbol}’s fee on every transfer goes up to ${feePct(r.next!)} soon`}, set by its issuer, not by Fade.`;
};

/**
 * Under "You pay", for a token paid with whose fee in force takes more than 5 % of this swap: what
 * leaves the wallet with it (`leaves`, `leavesWallet`), since the amount typed does not include it
 * (review of PR #82); null otherwise.
 */
export const payDebitText = (q: FeeOf, pay: Shown, leaves: number): string | null =>
  highInForce(q, 'pay') && leaves > 0 ? `${fmt(leaves, pay.displayDecimals)} ${pay.symbol} leaves with its fee` : null;

/**
 * The reward area's light line for a fee from 1 % to 5 % (founders' default, 14 December 2026),
 * for the sides the warning does not already speak of; null when there is none.
 */
export const tokenFeeNote = (q: FeeOf, pay: Named, receive: Named): string | null => {
  const high = highFeeSides(q);
  const noted = (['pay', 'receive'] as const)
    .filter((s) => !high.includes(s) && (q.transferFee?.[s]?.bps ?? 0) >= NOTED_TRANSFER_FEE_BPS)
    .map((s) => {
      const t = s === 'pay' ? pay : receive;
      const f = q.transferFee![s]!;
      // a rate above 5 % kept under it on this swap by its cap: the cap said with it
      const cap = f.bps > HIGH_TRANSFER_FEE_BPS && f.maxAmount !== undefined ? `, at most ${fmt(f.maxAmount, t.displayDecimals ?? 2)} ${t.symbol}` : '';
      return `${t.symbol} charges ${aFee(f.bps)} on each transfer${cap}`;
    });
  return noted.length ? `${noted.join('; ')}, taken by the token itself, not by Fade.` : null;
};

/** What a received token's issuer control means, in one line: the name of its tag in the receive card (`IssuerTag`). */
export const issuerControlLine = (symbol: string): string => `Issuer control: ${symbol}’s issuer can move or burn ${symbol} in any wallet.`;

export const TOKEN_FEE_TITLE = 'Token transfer fee';
export const ISSUER_CONTROL_TITLE = 'Issuer control';

/** The sheet's opening: what a transfer fee is, whose it is, and that Fade takes none of it. */
export const TOKEN_FEE_INTRO =
  'Some tokens charge a fee on every transfer. The token’s issuer sets the fee and collects it, and it applies in any app or wallet, not only on Fade Swap.';
export const TOKEN_FEE_NOT_FADE = 'Fade takes no part of it. Fade’s own fee is the 1% reward fee, shown apart.';
/**
 * Whether and when the fee can change: a mint with no fee authority (`fixed`) can never change it;
 * otherwise a change takes effect from the start of the second epoch after it is made.
 */
export const tokenFeeChange = (symbol: string, fixed = false): string =>
  fixed
    ? `No one can change ${symbol}’s fee settings any more: the token has no fee authority.`
    : `${symbol}’s issuer can change the fee at any time. A change takes effect within two epochs, a few days on Solana.`;

/**
 * Selling a token with a fee, on this swap: it moves twice, from the wallet into the swap (`first`,
 * the fee on top) and from the swap into the market (`second`, the fee on what the swap spends,
 * each move held to the per-transfer cap), and what leaves the wallet (`leaves`). The second move's
 * fee is estimated from the rate (rounding aside), so the total is said as "about".
 */
export const sellFees = (q: Pick<Quote, 'transferFee' | 'inAmount'>, converted: number | null, payFee: number): { first: number; second: number; total: number; leaves: number } | null => {
  const f = q.transferFee?.pay;
  if (!f || f.bps <= 0) return null;
  const move = (n: number) => (n > 0 ? Math.min((n * f.bps) / 10_000, f.maxAmount) : 0);
  const second = move(q.inAmount) + move(converted ?? 0);
  return { first: payFee, second, total: payFee + second, leaves: leavesWallet(q, converted, payFee) };
};

/** Selling such a token: it moves twice, and the fee applies each time; the total, in tokens, of what leaves the wallet. */
export const sellTwiceText = (t: Shown, fees: { total: number; leaves: number }): string =>
  `Swapping ${t.symbol} away moves it twice: from your wallet into the swap, then into the market. The fee applies each time: about ${fmt(fees.total, t.displayDecimals)} ${t.symbol} in all, of the ${fmt(fees.leaves, t.displayDecimals)} ${t.symbol} that leaves your wallet. The second fee is already counted in the amount you receive.`;
export const buyAfterFeeText = (symbol: string): string =>
  `When you receive ${symbol}, the amount shown is already what arrives after its fee. A route that moves ${symbol} once more on the way pays the fee again there, also already counted, so the fee shown is the least taken.`;

/** The sheet's figures for one side: the fee in force, the one scheduled, and what it takes on this swap. */
export const feeFigures = (q: FeeOf, side: Side, t: Shown, payFee?: number, converted: number | null = null): [string, string][] => {
  const f = q.transferFee?.[side];
  if (!f) return [];
  const rows: [string, string][] = [['Fee in force', feePct(f.bps)]];
  if (f.nextBps != null && f.nextBps !== f.bps) rows.push(['Scheduled by its issuer', feePct(f.nextBps)]);
  if (f.bps <= 0) return rows;
  if (side === 'receive') {
    rows.push(['On this swap, already taken', `at least ${fmt(f.amount, t.displayDecimals)} ${t.symbol}`]);
    return rows;
  }
  const amount = payFee ?? f.amount;
  rows.push(['On this swap, on top', `${fmt(amount, t.displayDecimals)} ${t.symbol}`]);
  const sell = q.inAmount !== undefined ? sellFees({ transferFee: q.transferFee, inAmount: q.inAmount }, converted, amount) : null;
  if (sell) {
    rows.push(['Leaves your wallet', `${fmt(sell.leaves, t.displayDecimals)} ${t.symbol}`]);
    rows.push(['In all, moving twice', `about ${fmt(sell.total, t.displayDecimals)} ${t.symbol}`]);
  }
  return rows;
};

/** The high fee's warning in one line, the whole of it a button that opens its sheet, amber; "Warning" spoken first. */
export const FactRow = ({ text, onOpen }: { text: string; onOpen: () => void }) => (
  <button type="button" className="fact-row high" aria-haspopup="dialog" onClick={onOpen}>
    <svg className="fact-icon" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 3.5 2.8 19.5h18.4L12 3.5Z" />
      <path d="M12 10v4.5" />
      <circle cx="12" cy="17" r="0.6" fill="currentColor" />
    </svg>
    <span className="fact-text">
      <span className="sr-only">Warning: </span>
      {text} <span className="notice-why">Details</span>
    </span>
  </button>
);

/** The sheet a token fee's line opens: what the fee is, this token's numbers, how a swap meets it, that Fade takes none. */
export const TokenFeeSheet = ({
  quote,
  pay,
  receive,
  payFee,
  converted = null,
  onClose,
}: {
  quote: FeeOf;
  pay: Shown;
  receive: Shown;
  payFee?: number;
  converted?: number | null;
  onClose: () => void;
}) => {
  const sides = (['pay', 'receive'] as const).filter((s) => quote.transferFee?.[s] && ((quote.transferFee[s]!.bps > 0) || (quote.transferFee[s]!.nextBps ?? 0) > 0));
  return (
    <InfoSheet title={TOKEN_FEE_TITLE} onClose={onClose}>
      <p className="sheet-note">{TOKEN_FEE_INTRO}</p>
      {sides.map((side) => {
        const t = side === 'pay' ? pay : receive;
        const f = quote.transferFee![side]!;
        const sell = side === 'pay' && quote.inAmount !== undefined ? sellFees({ transferFee: quote.transferFee, inAmount: quote.inAmount }, converted, payFee ?? f.amount) : null;
        return (
          <div key={side} className="fact-block">
            <p className="sheet-note strong">{t.symbol}</p>
            <div className="fact-figures">
              {feeFigures(quote, side, t, payFee, converted).map(([label, value]) => (
                <div key={label}>
                  <span>{label}</span>
                  <span>{value}</span>
                </div>
              ))}
            </div>
            {side === 'pay' && sell && <p className="sheet-note">{sellTwiceText(t, sell)}</p>}
            {side === 'receive' && f.bps > 0 && <p className="sheet-note">{buyAfterFeeText(t.symbol)}</p>}
            <p className="sheet-note">{tokenFeeChange(t.symbol, !!f.fixed)}</p>
          </div>
        );
      })}
      <p className="sheet-note strong">{TOKEN_FEE_NOT_FADE}</p>
    </InfoSheet>
  );
};

export const issuerControlText = (symbol: string): string[] => [
  `${symbol} has a permanent delegate: its issuer can move or burn ${symbol} in any wallet, without the holder’s approval.`,
  'Some tokens have this feature. It is common for regulated assets, such as stablecoins and tokenized stocks, which use it for compliance.',
  `It means ${symbol}’s issuer keeps control over balances after you buy.`,
  'It does not affect this swap: the swap’s own temporary accounts open and close in the same transaction.',
];

/**
 * The received token's issuer control, said in its card beside the amount's USD value: a small quiet
 * tag that opens its sheet (its whole sentence, `issuerControlLine`, is the button's name). In the
 * card, it adds no height, so the swap button stays on a phone's first screen beside the fee's
 * warning (review of PR #82); its hit area reaches past its text without moving the layout.
 */
export const IssuerTag = ({ symbol, onOpen }: { symbol: string; onOpen: () => void }) => (
  <button type="button" className="issuer-tag" aria-haspopup="dialog" aria-label={`${issuerControlLine(symbol)} Details`} onClick={onOpen}>
    <InfoIcon size={12} className="fact-icon" />
    Issuer control
  </button>
);

/** The sheet the issuer control's tag opens: a property of the token, informative. */
export const IssuerControlSheet = ({ symbol, onClose }: { symbol: string; onClose: () => void }) => (
  <InfoSheet title={ISSUER_CONTROL_TITLE} onClose={onClose}>
    {issuerControlText(symbol).map((p) => (
      <p key={p} className="sheet-note">
        {p}
      </p>
    ))}
  </InfoSheet>
);

/** The picker's tag for a token's fee, from the Worker's summary: "1% fee", amber "High fee 8%", "12% fee soon" or "1% fee, 12% soon"; null without a fee. */
export const pickerFeeTag = (e: Pick<NonNullable<Token['extensions']>, 'transferFeeBps' | 'transferFeeNextBps'> | null | undefined): { text: string; high: boolean } | null => {
  if (!e) return null;
  const now = e.transferFeeBps;
  const next = e.transferFeeNextBps ?? null;
  if (now > HIGH_TRANSFER_FEE_BPS) return { text: `High fee ${feePct(now)}`, high: true };
  if (next !== null && next > HIGH_TRANSFER_FEE_BPS) return { text: now > 0 ? `${feePct(now)} fee, ${feePct(next)} soon` : `${feePct(next)} fee soon`, high: true };
  return now > 0 ? { text: `${feePct(now)} fee`, high: false } : null;
};
