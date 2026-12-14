// The smallest swap the buyer can type for this pair (founders, 9 December 2026): what the screen
// says under the minimum ("Swaps start at {X} USD") and what its one tap puts in the amount, so a
// swap filled from it is never refused as below the minimum.
//
// Fade's minimum is on the entry's cost (`min_cost`), so on the swap's value (entryPlan.ts
// `planEntry`, `minSwap` = min_cost / 1 %). Paying USDC, the value is the amount at face: the
// minimum is minSwap itself. Otherwise the value is the least USDC the swap delivers (the minimum
// received, or the conversion probe's with no USDC side; engine/live/engine.ts), a little under
// what the amount is worth at market: 1.00 USD of SOL to USDC is valued about 0.994 and refused,
// about 1.006 USD is needed. The minimum is scaled from the quote by that ratio, with
// DRIFT_MARGIN on top for a price that moves before the next quote, then rounded up to the cent;
// the amount is that many USD of the pay token, rounded up at its decimals.
import { usdc } from './entryPlan';
import type { Quote } from './types';

/** Added to a minimum valued below the input's market worth, for the price moving between quotes. */
export const DRIFT_MARGIN = 0.001;

const ceilAt = (x: number, decimals: number) => {
  const f = 10 ** decimals;
  // a hair under, so a float that is a whole number of units (1.0000000001) is not pushed up one
  return Math.ceil(x * f - 1e-7) / f;
};

export interface MinimumSwap {
  /** The minimum in USD, rounded up to the cent. */
  usd: number;
  /**
   * The amount of the pay token that swap is, rounded up at its decimals; null when nothing tells
   * it (a token with no price, quoted at no value): the screen then only says the minimum.
   */
  amount: number | null;
}

/**
 * Added instead when the quote values the swap at 0 (a dust amount: the least USDC it delivers rounds
 * to nothing), so the minimum is scaled from the pay token's price alone: a little over the most a
 * route's minimum received falls under the market (its 0.5 % slippage and the tenth shown below it).
 */
export const UNVALUED_MARGIN = 0.01;

/** The minimum for `q`'s pair, from a quote below it; `minSwap` from its plan (USDC base units of value). */
export const minimumSwap = (q: Quote, minSwap: bigint, usdcMint: string): MinimumSwap => {
  const min = usdc(minSwap);
  if (q.pay.mint === usdcMint) return { usd: ceilAt(min, 2), amount: ceilAt(min, q.pay.decimals) };
  const value = usdc(q.value);
  const priced = q.pay.usdPrice !== null && q.pay.usdPrice > 0;
  // what the amount typed is worth at market, or its value when the pay token has no price
  const worth = priced ? q.inAmount * q.pay.usdPrice! : value;
  let usd: number;
  if (value > 0 && worth > 0) {
    const exact = (min * worth) / value;
    // the margin whenever the value is not the market's own (the simulation's is): below it, or
    // nothing to tell (no price), the next quote may value the same amount a little lower
    usd = ceilAt(exact > min || !priced ? exact * (1 + DRIFT_MARGIN) : exact, 2);
  } else usd = ceilAt(priced ? min * (1 + UNVALUED_MARGIN) : min * (1 + DRIFT_MARGIN), 2);
  // inAmount * usd / worth is at least inAmount * min / value (the margin on top): the price cancels
  // out, so a list price off the route's never fills an amount the route values under the minimum
  const amount =
    value > 0 && worth > 0 && q.inAmount > 0
      ? ceilAt((q.inAmount * usd) / worth, q.pay.decimals)
      : priced
        ? ceilAt(usd / q.pay.usdPrice!, q.pay.decimals)
        : null;
  return { usd, amount };
};
