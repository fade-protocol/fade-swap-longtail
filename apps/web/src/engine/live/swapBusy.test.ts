// A busy answer while the swap runs (after Swap is pressed, before anything is signed): the Gate's
// 429 with a short Retry-After is waited out and asked again, at most twice, instead of ending the
// swap on "Fade Swap is busy". The per-IP limit's long wait and a third busy answer still end it.
// Driven through createJupiterEngine's swap on swap #4's recorded quote and build (the authority side
// stubbed to stop the swap right after the build, as in enginePrice.test.ts).
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSigner } from '@solana/kit';
import { BUSY } from '../states';
import type { Token } from '../types';
import { ApiError } from './api';
import { SWAP_BUSY_RETRIES, afterBusy, createJupiterEngine } from './engine';
import { liveNetwork } from './network';
import { PROGRAM, USDC, recorded, workerBuild } from './testing';

const PAST_BUILD = 'past the build';

vi.mock('../fade/state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../fade/state')>()),
  readQuoteState: async (_rpc: unknown, _program: unknown, owner: string | null) => ({ at: Date.now(), owner, limits: {}, closed: false, extra: [null] }),
}));
vi.mock('./jupiterCheck', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./jupiterCheck')>()),
  authoritySide: async () => {
    throw new Error(PAST_BUILD);
  },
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
const JUP = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const token = (mint: string, symbol: string): Token => ({ mint, symbol, name: symbol, decimals: 6, displayDecimals: 2, logo: null, usdPrice: 1, liquidityUsd: null, verified: true, eligible: true });
const r = JSON.parse(readFileSync(new URL('./fixtures/fork/jupiter-usdc-jup-raydium.json', import.meta.url), 'utf8')) as {
  quote: Record<string, unknown> & { inAmount: string };
  build: { swapInstructionData: string };
};
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const busy = (retryAfter: string) => new Response('{"error":"busy","paused":false}', { status: 429, headers: { 'content-type': 'application/json', 'retry-after': retryAfter } });

/** The Worker, busy `n` times on `path` (`/v1/quote+taker` or `/v1/build`) with `retryAfter`, then answering. */
const worker = (path: string, n: number, retryAfter = '1') => {
  const quote = { inputMint: USDC, outputMint: JUP, ...r.quote, priceImpactPct: '0.0001', routePlan: [] };
  // swap #4's build, as enginePrice.test.ts serves it: the recorded v1 build carrying its instruction
  const body = recorded('build-usdc-jup-v1');
  const build = workerBuild({ ...body, ...r.quote, swapInstruction: { ...(body.swapInstruction as object), data: r.build.swapInstructionData } });
  const asked: string[] = [];
  let left = n;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL) => {
      const u = new URL(String(url));
      const key = `${u.pathname}${u.pathname === '/v1/quote' && u.searchParams.has('taker') ? '+taker' : ''}`;
      asked.push(key);
      if (key === path && left > 0) {
        left--;
        return busy(retryAfter);
      }
      if (u.pathname === '/v1/quote') return json({ paused: false, quote, signToken: 't', signTokenStage: u.searchParams.has('taker') ? 'build' : 'quote', signTokenExpiresAt: 9_999_999_999 });
      if (u.pathname === '/v1/build') return json(build);
      throw new Error(`unexpected fetch ${u}`);
    }),
  );
  return asked;
};

const swapOnce = async () => {
  const e = createJupiterEngine(net);
  const owner = (await generateKeyPairSigner()).address;
  const q = await e.quote(token(USDC, 'USDC'), token(JUP, 'JUP'), Number(r.quote.inAmount) / 1e6, owner);
  const request = { owner, quote: q, shape: 'x26', defaultShape: 'x26', defaultSource: 'compiled', signMessage: async () => {}, signTransaction: async (w: Uint8Array) => w, versions: [1] } as unknown as Parameters<typeof e.swap>[0];
  return e.swap(request, () => {}).then(
    () => 'sent',
    (err: unknown) => (err as { userMessage?: string }).userMessage ?? (err as Error).message,
  );
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('a busy Worker during the swap', () => {
  it('waits out a short Retry-After on the sign quote and on the build, then goes ahead', { timeout: 20_000 }, async () => {
    for (const path of ['/v1/quote+taker', '/v1/build']) {
      const asked = worker(path, SWAP_BUSY_RETRIES);
      expect(await swapOnce()).toBe(PAST_BUILD);
      expect(asked.filter((p) => p === path)).toHaveLength(SWAP_BUSY_RETRIES + 1);
    }
  });

  it('still ends on "busy" after the retries, or at once on a long wait (the per-IP minute)', { timeout: 20_000 }, async () => {
    const third = worker('/v1/build', SWAP_BUSY_RETRIES + 1);
    expect(await swapOnce()).toBe(BUSY);
    expect(third.filter((p) => p === '/v1/build')).toHaveLength(SWAP_BUSY_RETRIES + 1);
    const long = worker('/v1/build', 1, '30');
    expect(await swapOnce()).toBe(BUSY);
    expect(long.filter((p) => p === '/v1/build')).toHaveLength(1);
  });

  it('retries only a 429, never another refusal, and sleeps what the Worker asked', async () => {
    const slept: number[] = [];
    const sleep = async (ms: number) => void slept.push(ms);
    let n = 0;
    await expect(afterBusy(async () => (n++ < 2 ? Promise.reject(new ApiError(429, 'busy', 3)) : 'ok'), sleep)).resolves.toBe('ok');
    expect(slept).toEqual([3_000, 3_000]);
    slept.length = 0;
    await expect(afterBusy(async () => Promise.reject(new ApiError(429, 'busy', null)), sleep)).rejects.toBeInstanceOf(ApiError);
    expect(slept).toEqual([2_000, 2_000]);
    slept.length = 0;
    await expect(afterBusy(async () => Promise.reject(new ApiError(502, 'upstream_failed')), sleep)).rejects.toBeInstanceOf(ApiError);
    await expect(afterBusy(async () => Promise.reject(new ApiError(429, 'rate_limited', 41)), sleep)).rejects.toBeInstanceOf(ApiError);
    expect(slept).toEqual([]);
  });
});
