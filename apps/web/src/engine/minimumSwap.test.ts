// The smallest swap the screen offers under the minimum (minimumSwap.ts): never refused once filled.
import { describe, expect, it } from 'vitest';
import { costOfValue } from './entryPlan';
import { minimumSwap } from './minimumSwap';
import type { Quote, Token } from './types';

const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const tok = (mint: string, symbol: string, decimals: number, usdPrice: number | null): Token => ({ mint, symbol, name: symbol, decimals, displayDecimals: 4, logo: null, usdPrice, liquidityUsd: null, verified: true, eligible: true });
const USDC = tok(USDC_MINT, 'USDC', 6, 1);
const SOL = tok('So11111111111111111111111111111111111111112', 'SOL', 9, 200);
const BONK = tok('DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', 'BONK', 5, 0.00002);
const MIN_SWAP = 1_000_000n; // min_cost 0.01 USDC / 1 %

const quote = (pay: Token, inAmount: number, value: bigint): Quote =>
  ({ pay, receive: pay === USDC ? SOL : USDC, inAmount, value }) as unknown as Quote;

/** The value a new quote of `amount` gets, at the ratio `q` showed. */
const valueAt = (q: Quote, amount: number) => BigInt(Math.floor((Number(q.value) * amount) / q.inAmount));

describe('the minimum swap', () => {
  it('paying USDC: the minimum itself, at face', () => {
    expect(minimumSwap(quote(USDC, 0.5, 500_000n), MIN_SWAP, USDC_MINT)).toEqual({ usd: 1, amount: 1 });
    expect(minimumSwap(quote(USDC, 3, 3_000_000n), 5_000_000n, USDC_MINT)).toEqual({ usd: 5, amount: 5 });
  });

  it('SOL to USDC, valued on the minimum received: about 1.006 USD, shown and filled at 1.01', () => {
    // 0.005 SOL (1.00 USD at market) delivers at least 0.994 USDC: refused under the 1 USD minimum
    const q = quote(SOL, 0.005, 994_000n);
    const m = minimumSwap(q, MIN_SWAP, USDC_MINT);
    expect(m).toEqual({ usd: 1.01, amount: 0.00505 });
    expect(costOfValue(valueAt(q, m.amount!))).toBeGreaterThanOrEqual(10_000n);
    // a price that slips a tenth of a percent before the next quote still clears it
    expect(costOfValue((valueAt(q, m.amount!) * 999n) / 1000n)).toBeGreaterThanOrEqual(10_000n);
  });

  it('no USDC side: the same scaling from the probe’s value', () => {
    const q = quote(BONK, 25_000, 497_000n); // 0.50 USD of BONK valued 0.497
    const m = minimumSwap(q, MIN_SWAP, USDC_MINT);
    expect(m.usd).toBe(1.01);
    expect(m.amount).toBe(50_500);
    expect(costOfValue(valueAt(q, m.amount!))).toBeGreaterThanOrEqual(10_000n);
  });

  it('a value at the market price (the simulation): no margin, the minimum to the cent', () => {
    expect(minimumSwap(quote(SOL, 0.0025, 500_000n), MIN_SWAP, USDC_MINT)).toEqual({ usd: 1, amount: 0.005 });
  });

  it('a token without a price: scaled from the value alone, with the margin (nothing says the value is the market’s)', () => {
    const q = quote({ ...BONK, usdPrice: null }, 1_000, 400_000n);
    const m = minimumSwap(q, MIN_SWAP, USDC_MINT);
    expect(m).toEqual({ usd: 1.01, amount: 2_525 });
    expect(costOfValue(valueAt(q, m.amount!))).toBeGreaterThanOrEqual(10_000n);
    // the next quote a tenth of a percent lower still clears it
    expect(costOfValue((valueAt(q, m.amount!) * 999n) / 1000n)).toBeGreaterThanOrEqual(10_000n);
  });

  it('a list price off the route’s: the amount still clears the minimum the route values', () => {
    // SOL listed 2 % above what the route delivers for it
    const q = quote({ ...SOL, usdPrice: 204 }, 0.005, 994_000n);
    const m = minimumSwap(q, MIN_SWAP, USDC_MINT);
    expect(costOfValue(valueAt(q, m.amount!))).toBeGreaterThanOrEqual(10_000n);
    const low = quote({ ...SOL, usdPrice: 190 }, 0.005, 994_000n);
    expect(costOfValue(valueAt(low, minimumSwap(low, MIN_SWAP, USDC_MINT).amount!))).toBeGreaterThanOrEqual(10_000n);
  });

  it('a dust amount the quote values at nothing: from the price with a slippage margin, or no amount without a price', () => {
    const m = minimumSwap(quote(SOL, 1e-9, 0n), MIN_SWAP, USDC_MINT);
    expect(m.usd).toBe(1.01);
    expect(m.amount).toBe(0.00505);
    // 0.00505 SOL at 200 USD delivers at least ~0.995 * 1.01 USD: over the minimum
    expect(costOfValue(BigInt(Math.floor(m.amount! * 200 * 0.994 * 1e6)))).toBeGreaterThanOrEqual(10_000n);
    expect(minimumSwap(quote({ ...BONK, usdPrice: null }, 1e-5, 0n), MIN_SWAP, USDC_MINT)).toEqual({ usd: 1.01, amount: null });
  });

  it('holds for any quote below the minimum: the amount filled is never refused', () => {
    for (let i = 1; i <= 400; i++) {
      const inAmount = i / 997;
      const discount = 0.98 + (i % 20) / 1000;
      const value = BigInt(Math.floor(inAmount * 200 * discount * 1e6));
      if (value >= MIN_SWAP) continue;
      const q = quote(SOL, inAmount, value);
      const m = minimumSwap(q, MIN_SWAP, USDC_MINT);
      expect(costOfValue(valueAt(q, m.amount!)), `${inAmount} SOL valued ${value}`).toBeGreaterThanOrEqual(10_000n);
      expect(m.usd).toBeLessThanOrEqual(1.03);
    }
  });
});
