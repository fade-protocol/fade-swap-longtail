// Review of PR #28 (7 December 2026), finding 1: a pair with no USDC side is valued from the
// conversion probe's quote, which is never executed when the buyer pays the entry from USDC he
// holds; that value is held to an independent figure (the input at its USD price, or the main
// route's minimum out at the output's), at most 5 % above it, or the quote is refused.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSigner } from '@solana/kit';
import { PROBE_TOLERANCE_PPM, probeReference, probeWithinReference } from '../conversion';
import { PRICE_UNCHECKED } from '../states';
import type { Token } from '../types';
import { createJupiterEngine } from './engine';
import { liveNetwork } from './network';
import { PROGRAM, SOL, USDC } from './testing';

vi.mock('../fade/state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../fade/state')>()),
  readQuoteState: async (_rpc: unknown, _program: unknown, owner: string | null) => ({ at: Date.now(), owner, limits: {}, closed: false, extra: [null] }),
}));

const API = 'https://swap-api.example.invalid';
const net = liveNetwork({
  VITE_MAINNET_FADE_PROGRAM: PROGRAM,
  VITE_MAINNET_USDC_MINT: USDC,
  VITE_MAINNET_SHARE_ACCOUNT: 'A4pPqkjBTD65xVqhWjPUvuYswBTo7PD24rf6HhcagUe4',
  VITE_MAINNET_SWAP_API_URL: API,
  VITE_MAINNET_FADE_API_URL: 'https://api.example.invalid',
  VITE_MAINNET_RPC_URL: `${API}/rpc`,
})!;
const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const token = (mint: string, symbol: string, decimals: number, usdPrice: number | null): Token => ({ mint, symbol, name: symbol, decimals, displayDecimals: 2, logo: null, usdPrice, liquidityUsd: null, verified: true, eligible: true });
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

/** The Worker: the main route 1 SOL to 10M BONK, the probe (1.005 % of 1 SOL, about 2.01 USD at 200) times `probeFactor`. */
const worker = (probeFactor: number) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL) => {
      const u = new URL(String(url));
      if (u.pathname !== '/v1/quote') throw new Error(`unexpected fetch ${u}`);
      const p = u.searchParams;
      const toUsdc = p.get('outputMint') === USDC;
      const out = toUsdc ? BigInt(Math.round(2_010_000 * probeFactor)) : 1_000_000_000_000n;
      const quote = { inputMint: p.get('inputMint'), outputMint: p.get('outputMint'), inAmount: p.get('amount'), outAmount: String(out), otherAmountThreshold: String(out), slippageBps: Number(p.get('slippageBps')), priceImpactPct: '0', routePlan: [] };
      return json({ paused: false, quote, signToken: 't', signTokenStage: 'quote', signTokenExpiresAt: 9_999_999_999 });
    }),
  );
const quoteSolBonk = async (solPrice: number | null, bonkPrice: number | null) => {
  const e = createJupiterEngine(net);
  const owner = (await generateKeyPairSigner()).address;
  return e.quote(token(SOL, 'SOL', 9, solPrice), token(BONK, 'BONK', 5, bonkPrice), 1, owner);
};

afterEach(() => vi.unstubAllGlobals());

describe('PR #28 review, finding 1: the probe’s value is held to an independent figure', () => {
  it('refuses a probe answered at 1000x the market: 1 SOL (200 USD) is never valued at 200,000 USD', async () => {
    worker(1000);
    await expect(quoteSolBonk(200, 0.00002)).rejects.toThrow(PRICE_UNCHECKED);
  });

  it('refuses a probe 10 % above the input’s USD price, and one priced from the output when the input has none', async () => {
    worker(1.1);
    await expect(quoteSolBonk(200, 0.00002)).rejects.toThrow(PRICE_UNCHECKED);
    worker(1.1);
    await expect(quoteSolBonk(null, 0.00002)).rejects.toThrow(PRICE_UNCHECKED);
  });

  it('refuses a quote with no USD price on either side: nothing to hold the probe to', async () => {
    worker(1);
    await expect(quoteSolBonk(null, null)).rejects.toThrow(PRICE_UNCHECKED);
  });

  it('quotes an honest probe, and one up to 5 % above the price, at the probe’s value', async () => {
    worker(1);
    const q = await quoteSolBonk(200, 0.00002);
    expect(q!.usd).toBeCloseTo(200, 0);
    worker(1.04);
    expect((await quoteSolBonk(200, 0.00002))!.usd).toBeCloseTo(208, 0);
    // a probe below the price only lowers the entry: quoted
    worker(0.5);
    expect((await quoteSolBonk(200, 0.00002))!.usd).toBeCloseTo(100, 0);
  });

  it('holds the bound exactly at 5 %', () => {
    expect(PROBE_TOLERANCE_PPM).toBe(1_050_000n);
    expect(probeReference(1, 200, 0, null)).toBe(200_000_000n);
    expect(probeReference(1, null, 10_000_000, 0.00002)).toBe(200_000_000n);
    expect(probeReference(1, null, 10_000_000, null)).toBeNull();
    expect(probeWithinReference(210_000_000n, 200_000_000n)).toBe(true);
    expect(probeWithinReference(210_000_001n, 200_000_000n)).toBe(false);
    expect(probeWithinReference(1n, null)).toBe(false);
  });
});
