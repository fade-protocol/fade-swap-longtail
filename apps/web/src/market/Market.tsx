// The market elements the page shows besides the "Know before you swap" card (KnowCard.tsx, the swap
// screen's one place for a token's market data; docs/architecture.md §15), each hidden when market
// data is unavailable: the price hint, a token's price and 24 h change in the picker, and CoinGecko's
// attribution wherever data from it is shown. Display only: removing this folder and its uses
// removes the feature.
import { fmt } from '../format';
import type { MarketPoint } from './api';
import { priceCheck, type PriceCheck } from './hint';
import { marketMints, standInFor } from './standIn';
import { useMarket } from './store';

export const ATTRIBUTION_URL = 'https://www.coingecko.com';
/** The hackathon's rule, word for word, on every screen that shows CoinGecko data (scripts/check-bundle.mjs holds the bundle to it). */
export const ATTRIBUTION_TEXT = 'Data by Coingecko API';

export const usdPrice = (usd: number): string => (usd >= 1 ? `$${fmt(usd, 2)}` : `$${Number(usd.toPrecision(4))}`);

export const changeLabel = (pct: number): string => `${pct >= 0 ? '+' : '-'}${fmt(Math.abs(pct), 2)}%`;

export const Attribution = () => (
  <p className="market-attribution">
    <a href={ATTRIBUTION_URL} target="_blank" rel="noopener noreferrer">
      {ATTRIBUTION_TEXT}
    </a>
  </p>
);

export const Change = ({ pct }: { pct: number | null }) =>
  pct === null ? null : <span className={`market-change ${pct >= 0 ? 'up' : 'down'}`}>{changeLabel(pct)}</span>;

/** In the token picker, after a token's name and address: ` · ` and its 24 h change, or nothing. */
export const PickerChange = ({ point }: { point: MarketPoint | null | undefined }) =>
  point?.change24hPct == null ? null : (
    <>
      {' · '}
      <Change pct={point.change24hPct} />
    </>
  );

/**
 * The advisory, only when the gap reaches the threshold. It never blocks or changes the swap, and it
 * names no price: the card shows the token's (KnowCard.tsx), the quote its own.
 */
export const PriceHintView = ({ check }: { check: PriceCheck | null }) => {
  if (!check?.off) return null;
  const gap = fmt(Math.abs(check.gapPct), 1);
  return (
    <p className="market-hint" role="note">
      {check.gapPct < 0
        ? `Price looks off vs market: you receive ${gap}% less than CoinGecko's market price. Check the amount before you swap.`
        : `Price looks off vs market: this quote is ${gap}% above CoinGecko's market price, which may be out of date.`}
    </p>
  );
};

/**
 * The hint for a quote of `inAmount` `pay` to `outAmount` `receive`, whole tokens. It reads the
 * swap's own mints, never a devnet token's stand-in (market/standIn.ts): a devnet pool's price is
 * not its stand-in's market, so a devnet token has no hint.
 */
export const PriceHint = ({ pay, receive, inAmount, outAmount }: { pay: string; receive: string; inAmount: number; outAmount: number }) => {
  const market = useMarket([pay, receive]);
  return <PriceHintView check={market ? priceCheck(inAmount, outAmount, market[pay], market[receive]) : null} />;
};

/** The token picker's market points for the tokens it lists (the first 50), keyed by the listed mint. */
export const usePickerMarket = (mints: readonly string[]): Record<string, MarketPoint | null> | null => {
  const listed = mints.slice(0, 50);
  const market = useMarket([...new Set(marketMints(listed))]);
  if (!market) return null;
  return Object.fromEntries(listed.map((m) => [m, market[standInFor(m).mint] ?? null]));
};

/** In the token picker, on the right of a token's row: its price over its 24 h change, or nothing. */
export const PickerPrice = ({ point }: { point: MarketPoint | null | undefined }) =>
  point ? (
    <span className="row-market">
      <span className="row-price">{usdPrice(point.usd)}</span>
      {point.change24hPct !== null && <Change pct={point.change24hPct} />}
    </span>
  ) : null;
