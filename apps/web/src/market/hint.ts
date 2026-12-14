// The price hint (docs/architecture.md §15): the quote's own rate set against CoinGecko's prices of
// the two tokens. Advisory only: it never blocks, delays or changes a swap, and nothing that
// decides a swap reads it.
import type { MarketPoint } from './api';

/**
 * From this gap between the quote's rate and the market's, the page says the price looks off.
 * 3 %: a liquid pair on Jupiter quotes within about 1 % of the market (spread, price impact of an
 * ordinary swap, CoinGecko's price up to a minute old); three times that is a gap worth a second
 * look (a thin pool, a large swap's impact, a stale or wrong market price), and rare enough that
 * the hint does not become noise.
 */
export const PRICE_HINT_THRESHOLD_PCT = 3;

/** A market price older than this is not compared with a live quote. */
export const MAX_MARKET_AGE_SECS = 15 * 60;

/**
 * A market price whose last written digit could move it by more than this is not compared.
 * CoinGecko rounds a price to a number of decimals, not of digits: without `precision=full` (the
 * Worker asks for it) a token near 1e-7 comes back as 1.2e-7, whose rounding alone could be a 4 %
 * gap. 0.5 % is a sixth of the threshold: BONK's 1.99e-6 (0.25 %) is still compared. A price
 * written as a whole number, such as a stablecoin's 1, is read as rounded to the unit and skipped:
 * the hint stays quiet, which is the safe side for an advisory.
 */
export const MAX_ROUNDING_PCT = 0.5;

/** How far, in percent of `usd`, its rounding to the last digit JavaScript writes could move it. */
export const roundingPct = (usd: number): number => {
  const m = /^(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(usd));
  if (!m || !(usd > 0)) return Infinity;
  const decimals = (m[2]?.length ?? 0) - Number(m[3] ?? 0);
  return ((0.5 * 10 ** -decimals) / usd) * 100;
};

export interface PriceCheck {
  /** The quote's output against the market's, in percent: negative when the quote gives less. */
  gapPct: number;
  off: boolean;
}

/**
 * `inAmount` of the paid token for `outAmount` of the received one, both in whole tokens. Null when
 * either side has no usable market price.
 */
export const priceCheck = (
  inAmount: number,
  outAmount: number,
  pay: MarketPoint | null | undefined,
  receive: MarketPoint | null | undefined,
  nowSecs: number = Date.now() / 1000,
): PriceCheck | null => {
  if (!pay || !receive || !(inAmount > 0) || !(outAmount > 0)) return null;
  for (const p of [pay, receive]) {
    if (p.updatedAt !== null && nowSecs - p.updatedAt > MAX_MARKET_AGE_SECS) return null;
    if (roundingPct(p.usd) > MAX_ROUNDING_PCT) return null;
  }
  const marketOut = (inAmount * pay.usd) / receive.usd;
  if (!Number.isFinite(marketOut) || marketOut <= 0) return null;
  const gapPct = (outAmount / marketOut - 1) * 100;
  return Number.isFinite(gapPct) ? { gapPct, off: Math.abs(gapPct) >= PRICE_HINT_THRESHOLD_PCT } : null;
};
