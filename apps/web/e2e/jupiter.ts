// Jupiter's public API as the simulated engine reads it (src/engine/jupiterTokens.ts,
// src/engine/jupiterQuote.ts), answered from a fixed token table: the same prices every run, no
// network. Fixture values, not market data. No token carries an `icon`, so the token list loads
// no image from off the origin (the five pinned tokens use the app's own /tokens/*.webp).
import type { Page } from '@playwright/test';

export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const SOL_MINT = 'So11111111111111111111111111111111111111112';

export type FixtureToken = { id: string; symbol: string; name: string; decimals: number; usdPrice: number; liquidity: number; isVerified: boolean; tags: string[]; audit?: Record<string, unknown>; holderCount?: number };

/** The token table, in the order the top list returns it. */
export const TOKENS: readonly FixtureToken[] = [
  { id: USDC_MINT, symbol: 'USDC', name: 'USD Coin', decimals: 6, usdPrice: 1, liquidity: 900_000_000, isVerified: true, tags: ['stable'] },
  { id: SOL_MINT, symbol: 'SOL', name: 'Wrapped SOL', decimals: 9, usdPrice: 200, liquidity: 900_000_000, isVerified: true, tags: [] },
  { id: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', symbol: 'USDT', name: 'USDT', decimals: 6, usdPrice: 1, liquidity: 500_000_000, isVerified: true, tags: ['stable'] },
  { id: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', symbol: 'JUP', name: 'Jupiter', decimals: 6, usdPrice: 0.5, liquidity: 50_000_000, isVerified: true, tags: [] },
  { id: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', symbol: 'Bonk', name: 'Bonk', decimals: 5, usdPrice: 0.00002, liquidity: 20_000_000, isVerified: true, tags: [] },
];

const SLIPPAGE_DENOMINATOR = 10_000n;
/** A price in fixed point (12 decimals), so a quote is exact integer math. */
const scaled = (price: number) => BigInt(Math.round(price * 1e12));

/** Jupiter's quote for `amount` base units of `input` into `output`, at the table's prices. */
export function fixtureQuote(input: FixtureToken, output: FixtureToken, amount: bigint, slippageBps: bigint) {
  const outAmount = (amount * scaled(input.usdPrice) * 10n ** BigInt(output.decimals)) / (scaled(output.usdPrice) * 10n ** BigInt(input.decimals));
  const minOut = (outAmount * (SLIPPAGE_DENOMINATOR - slippageBps)) / SLIPPAGE_DENOMINATOR;
  return {
    inputMint: input.id,
    inAmount: amount.toString(),
    outputMint: output.id,
    outAmount: outAmount.toString(),
    otherAmountThreshold: minOut.toString(),
    slippageBps: Number(slippageBps),
    priceImpactPct: '0.0001',
    routePlan: [{ swapInfo: { label: 'Whirlpool' }, percent: 100 }],
  };
}

const json = (body: unknown) => ({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(body) });

/** What a test may change or read of the Jupiter it is served. */
export type JupiterOptions = {
  /** The table each answer is read from, asked again on every request (a test moves a price). */
  tokens?: () => readonly FixtureToken[];
  /** Every path and query the page asked of Jupiter, in order. */
  calls?: string[];
};

/** Answers the page's Jupiter calls from the table; anything else on Jupiter's host is a 404. */
export async function serveJupiter(page: Page, options: JupiterOptions = {}): Promise<void> {
  const table = options.tokens ?? (() => TOKENS);
  await page.route('https://lite-api.jup.ag/**', async (route) => {
    const url = new URL(route.request().url());
    options.calls?.push(`${url.pathname}${url.search}`);
    const tokens = table();
    if (url.pathname === '/tokens/v2/search') {
      const terms = (url.searchParams.get('query') ?? '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
      const hits = tokens.filter((t) => terms.some((q) => t.id.toLowerCase() === q || t.symbol.toLowerCase().includes(q) || t.name.toLowerCase().includes(q)));
      return route.fulfill(json(hits));
    }
    if (url.pathname.startsWith('/tokens/v2/toporganicscore/')) return route.fulfill(json(tokens));
    if (url.pathname === '/swap/v1/quote') {
      const input = tokens.find((t) => t.id === url.searchParams.get('inputMint'));
      const output = tokens.find((t) => t.id === url.searchParams.get('outputMint'));
      const amount = url.searchParams.get('amount') ?? '';
      if (!input || !output || !/^\d+$/.test(amount)) return route.fulfill({ status: 400, body: '{}' });
      return route.fulfill(json(fixtureQuote(input, output, BigInt(amount), BigInt(url.searchParams.get('slippageBps') ?? '50'))));
    }
    return route.fulfill({ status: 404, body: '{}' });
  });
}
