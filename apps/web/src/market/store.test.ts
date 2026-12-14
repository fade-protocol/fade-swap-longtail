// The page hides market data while the Worker says it is unavailable (docs/architecture.md §15):
// no request until the Worker's Retry-After, five minutes without one, and nothing without a Worker;
// and it shows, and asks for, only the features the Worker lists in its capabilities.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const API = 'https://swap.fade.finance';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const JUP = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';

const point = { usd: 0.226715, change24hPct: 0.78, marketCapUsd: 751325863, updatedAt: 1796395983 };
const chart = { points: [1, 2, 3], fromMs: 1, toMs: 2 };

const worker = () => {
  const asked: string[] = [];
  const caps: string[] = [];
  let answer: () => Response = () => new Response('{}');
  let features: () => Response = () => new Response(JSON.stringify({ features: ['prices', 'chart'] }));
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/v1/market/capabilities')) {
      caps.push(url);
      return features();
    }
    asked.push(url);
    return answer();
  });
  return {
    asked,
    caps,
    unavailable: (retryAfter?: number) => {
      answer = () =>
        new Response(JSON.stringify({ error: 'market_unavailable' }), { status: 503, headers: retryAfter ? { 'retry-after': String(retryAfter) } : {} });
    },
    serving: () => {
      answer = () => new Response(JSON.stringify({ market: { [JUP]: point }, chart }));
    },
    listing: (...f: string[]) => {
      features = () => new Response(JSON.stringify({ features: f }));
    },
    capabilitiesUnavailable: (retryAfter?: number) => {
      features = () =>
        new Response(JSON.stringify({ error: 'market_unavailable' }), { status: 503, headers: retryAfter ? { 'retry-after': String(retryAfter) } : {} });
    },
  };
};

// the store keeps its state per module: a fresh one per test
const store = async () => {
  vi.resetModules();
  return import('./store');
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-04T12:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('the market store', () => {
  it('after market_unavailable, asks nothing until the Retry-After, then asks again', async () => {
    const w = worker();
    w.unavailable(30);
    const { loadPoints } = await store();
    expect(await loadPoints(API, [JUP])).toBeNull();
    expect(w.asked).toHaveLength(1);
    w.serving();
    vi.advanceTimersByTime(29_000);
    expect(await loadPoints(API, [JUP])).toBeNull();
    expect(w.asked).toHaveLength(1);
    vi.advanceTimersByTime(1_000);
    expect(await loadPoints(API, [JUP, USDC])).toEqual({ [JUP]: point, [USDC]: null });
    expect(w.asked).toHaveLength(2);
  });

  it('without a Retry-After, waits five minutes', async () => {
    const w = worker();
    w.unavailable();
    const { loadPoints } = await store();
    expect(await loadPoints(API, [JUP])).toBeNull();
    w.serving();
    vi.advanceTimersByTime(5 * 60_000 - 1);
    expect(await loadPoints(API, [JUP])).toBeNull();
    expect(w.asked).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(await loadPoints(API, [JUP])).toEqual({ [JUP]: point });
    expect(w.asked).toHaveLength(2);
  });

  it('a failing Worker hides the chart too, and asks for no chart while unavailable', async () => {
    const w = worker();
    w.unavailable(30);
    const { loadChart, loadPoints } = await store();
    expect(await loadPoints(API, [JUP])).toBeNull();
    w.serving();
    expect(await loadChart(API, JUP)).toBeNull();
    expect(w.asked).toHaveLength(1);
    vi.advanceTimersByTime(30_000);
    expect(await loadChart(API, JUP)).toEqual(chart);
    expect(w.asked).toHaveLength(2);
  });

  it('a failing chart hides the points too', async () => {
    const w = worker();
    w.unavailable(30);
    const { loadChart, loadPoints } = await store();
    expect(await loadChart(API, JUP)).toBeNull();
    w.serving();
    expect(await loadPoints(API, [JUP])).toBeNull();
    expect(w.asked).toHaveLength(1);
  });

  it('keeps a point for a minute', async () => {
    const w = worker();
    w.serving();
    const { loadPoints } = await store();
    await loadPoints(API, [JUP]);
    vi.advanceTimersByTime(59_000);
    expect(await loadPoints(API, [JUP])).toEqual({ [JUP]: point });
    expect(w.asked).toHaveLength(1);
  });

  it('asks the capabilities once for points and charts, and again after five minutes', async () => {
    const w = worker();
    w.serving();
    const { loadChart, loadPoints } = await store();
    await loadPoints(API, [JUP]);
    await loadChart(API, JUP);
    expect(w.caps).toEqual([`${API}/v1/market/capabilities`]);
    vi.advanceTimersByTime(5 * 60_000);
    await loadPoints(API, [JUP]);
    expect(w.caps).toHaveLength(2);
  });

  it('a feature the Worker does not list is never asked for, nor shown', async () => {
    const w = worker();
    w.serving();
    w.listing();
    const none = await store();
    expect(await none.loadPoints(API, [JUP])).toBeNull();
    expect(await none.loadChart(API, JUP)).toBeNull();
    expect(w.asked).toEqual([]);
    w.listing('prices', 'a-future-feature');
    const prices = await store();
    expect(await prices.loadPoints(API, [JUP])).toEqual({ [JUP]: point });
    expect(await prices.loadChart(API, JUP)).toBeNull();
    expect(w.asked).toHaveLength(1);
    expect(w.asked[0]).toContain('/v1/market/prices');
    w.listing('chart');
    const charts = await store();
    expect(await charts.loadPoints(API, [JUP])).toBeNull();
    expect(await charts.loadChart(API, JUP)).toEqual(chart);
    expect(w.asked).toHaveLength(2);
  });

  it('capabilities unavailable: nothing shown or asked until the Retry-After', async () => {
    const w = worker();
    w.serving();
    w.capabilitiesUnavailable(30);
    const { loadChart, loadPoints } = await store();
    expect(await loadPoints(API, [JUP])).toBeNull();
    expect(await loadChart(API, JUP)).toBeNull();
    expect(w.caps).toHaveLength(1);
    expect(w.asked).toEqual([]);
    w.listing('prices', 'chart');
    vi.advanceTimersByTime(30_000);
    expect(await loadPoints(API, [JUP])).toEqual({ [JUP]: point });
    expect(w.caps).toHaveLength(2);
  });

  it('without a Worker configured there is no market Worker to ask; a devnet build asks the devnet API Worker unless told another', async () => {
    vi.stubEnv('VITE_FADE_NETWORK', 'simulated');
    vi.stubEnv('VITE_MARKET_API_URL', '');
    const { marketApiUrl } = await import('./api');
    expect(marketApiUrl()).toBeNull();
    vi.stubEnv('VITE_MARKET_API_URL', API);
    expect(marketApiUrl()).toBe(API);
    vi.stubEnv('VITE_FADE_NETWORK', 'devnet');
    vi.stubEnv('VITE_MARKET_API_URL', '');
    expect(marketApiUrl()).toBe('https://swap-api-devnet.fade.finance');
    vi.stubEnv('VITE_MARKET_API_URL', API);
    expect(marketApiUrl()).toBe(API);
  });
});
