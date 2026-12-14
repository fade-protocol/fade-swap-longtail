// CoinGecko's market routes (src/coingecko/, docs/architecture.md §15), on answers recorded once
// with the Analyst key (test/fixtures/coingecko, the key not in them): off by default, fail closed,
// their own budget, answers reduced to named fields, and never reached from the Jupiter proxy.
import { describe, expect, it, vi } from 'vitest';
import { BoundedCache } from '../src/cache';
import {
  CHART_POINTS,
  COINGECKO_BASE_URL,
  CoingeckoBudgetCore,
  CoingeckoConfigError,
  PRICE_TTL_MS,
  WSOL,
  chart,
  gtNumber,
  keyIdOf,
  mergeContext,
  onchainInfo,
  topHoldersPct,
  readCoingeckoConfig,
  tokenPrices,
  type CoingeckoEnv,
  type MarketDeps,
  type MarketTake,
} from '../src/coingecko/cg';
import { MARKET_FEATURES } from '../src/coingecko/provider';
import { MAX_MARKET_MINTS, handleMarket } from '../src/coingecko/routes';
import worker from '../src/index';
import tokenPrice from './fixtures/coingecko/token-price.json';
import coinSolana from './fixtures/coingecko/coin-price-solana.json';
import chartJup from './fixtures/coingecko/market-chart-jup.json';
import chartUnknown from './fixtures/coingecko/market-chart-unknown.json';
import gtTokenBonk from './fixtures/coingecko/onchain-token-bonk.json';
import gtInfoBonk from './fixtures/coingecko/onchain-info-bonk.json';
import gtHoldersBonk from './fixtures/coingecko/onchain-top-holders-bonk.json';
import gtTokenWsol from './fixtures/coingecko/onchain-token-wsol.json';
import gtInfoWsol from './fixtures/coingecko/onchain-info-wsol.json';
import gtHoldersWsol from './fixtures/coingecko/onchain-top-holders-wsol.json';
import gtUnknown from './fixtures/coingecko/onchain-unknown.json';
import { ORIGIN, SOL, USDC, baseVars } from './helpers';
// what apps/web src/market reads in its tests
import pagePrices from '../../web/src/market/fixtures/market-prices.json';
import pageChart from '../../web/src/market/fixtures/market-chart-jup.json';
import pageContext from '../../web/src/market/fixtures/market-context-bonk.json';
import e2eContext from '../../web/e2e/market-context-wsol.json';

const JUP = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const BONK_MINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
/** A random address CoinGecko does not list (the fixtures' last mint). */
const UNLISTED = '321eh8it77bybx3eE5usWnpao99dhNKbgkkFxSh638fo';
const KEY = 'test-coingecko-key-not-a-real-one';
const KEY_ID = await keyIdOf(KEY);
const KEY2 = 'test-coingecko-key-the-next-one';
const KEY2_ID = await keyIdOf(KEY2);

const ON: CoingeckoEnv = {
  ALLOWED_ORIGINS: baseVars.ALLOWED_ORIGINS,
  COINGECKO_ENABLED: 'true',
  COINGECKO_API_KEY: KEY,
  COINGECKO_MINUTE_CAP: '100',
  COINGECKO_DAILY_CAP: '5000',
  COINGECKO_PER_IP_RPM: '20',
};

interface H {
  calls: { url: URL; headers: Headers }[];
  takes: number;
  blocks: number[];
  rejections: number;
  clock: { now: number };
  core: CoingeckoBudgetCore;
  /** The key the Durable Object sees: a new one lifts a rejection. */
  keyId: { id: string };
  /** The isolate's env: its COINGECKO_API_KEY is the key a request is sent with. */
  env: CoingeckoEnv;
  get: (path: string, init?: { origin?: string | null; method?: string; ip?: string }) => Promise<Response>;
  reply: (r: (url: URL) => Response | Promise<Response>) => void;
}

const ONCHAIN: Record<string, Record<string, { status: number; body: unknown }>> = {
  [BONK_MINT]: { token: gtTokenBonk, info: gtInfoBonk, top_holders: gtHoldersBonk },
  [WSOL]: { token: gtTokenWsol, info: gtInfoWsol, top_holders: gtHoldersWsol },
};

const fromFixture = (url: URL): Response => {
  const on = /\/onchain\/networks\/solana\/tokens\/([^/]+)(?:\/(info|top_holders))?$/.exec(url.pathname);
  if (on) {
    const f = ONCHAIN[on[1]!]?.[on[2] ?? 'token'] ?? gtUnknown;
    return new Response(JSON.stringify(f.body), { status: f.status });
  }
  const f = url.pathname.endsWith('/simple/token_price/solana')
    ? tokenPrice
    : url.pathname.endsWith('/simple/price')
      ? coinSolana
      : url.pathname.includes(`/contract/${UNLISTED}/`)
        ? chartUnknown
        : chartJup;
  return new Response(JSON.stringify(f.body), { status: f.status });
};

const harness = (vars: Partial<CoingeckoEnv> = {}, take?: () => MarketTake, ipLimit = 1_000): H => {
  const h = { calls: [], takes: 0, blocks: [], rejections: 0, clock: { now: Date.UTC(2026, 11, 4, 12, 0, 0) }, keyId: { id: KEY_ID } } as unknown as H;
  let answer: (url: URL) => Response | Promise<Response> = fromFixture;
  const core = new CoingeckoBudgetCore(() => h.clock.now);
  h.core = core;
  const env: CoingeckoEnv = { ...ON, ...vars };
  h.env = env;
  let hits = 0;
  env.COINGECKO_IP_LIMIT = { limit: async () => ({ success: ++hits <= ipLimit }) };
  const deps: MarketDeps = {
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      h.calls.push({ url, headers: new Headers(init?.headers) });
      return answer(url);
    }) as typeof fetch,
    now: () => h.clock.now,
    take: async () => {
      h.takes++;
      return take ? take() : core.take(readCoingeckoConfig(env)!, h.keyId.id);
    },
    block: async (until) => {
      h.blocks.push(until);
      core.block(until);
    },
    rejectKey: async (keyId) => {
      h.rejections++;
      return core.rejectKey(keyId, h.keyId.id);
    },
    keyRejectedForSecs: async () => core.keyRejectedForSecs(h.keyId.id),
    cache: new BoundedCache(1024 * 1024),
  };
  h.reply = (r) => void (answer = r);
  h.get = (path, init = {}) => {
    const headers: Record<string, string> = {};
    if (init.origin !== null) headers.origin = init.origin ?? ORIGIN;
    return handleMarket(new Request(`https://swapback-api.example${path}`, { method: init.method ?? 'GET', headers }), env, init.ip ?? '203.0.113.7', deps);
  };
  return h;
};

const body = async (r: Response) => (await r.json()) as Record<string, any>;

describe('settings, fail closed', () => {
  it('off unless COINGECKO_ENABLED is "true"', () => {
    expect(readCoingeckoConfig({ ...ON, COINGECKO_ENABLED: 'false' })).toBeNull();
    for (const v of [undefined, '', 'TRUE', '1', 'yes']) expect(() => readCoingeckoConfig({ ...ON, COINGECKO_ENABLED: v })).toThrow(CoingeckoConfigError);
  });

  it('on, it needs its key and caps in bounds, the day at least the minute', () => {
    expect(readCoingeckoConfig(ON)).toEqual({ apiKey: KEY, minuteCap: 100, dailyCap: 5000, perIpRpm: 20 });
    for (const bad of [
      { COINGECKO_API_KEY: undefined },
      { COINGECKO_API_KEY: '' },
      { COINGECKO_API_KEY: 'short' },
      { COINGECKO_API_KEY: 'has a space in it' },
      { COINGECKO_MINUTE_CAP: '0' },
      { COINGECKO_MINUTE_CAP: '1e3' },
      { COINGECKO_DAILY_CAP: '-1' },
      { COINGECKO_DAILY_CAP: '50' },
      { COINGECKO_PER_IP_RPM: undefined },
    ])
      expect(() => readCoingeckoConfig({ ...ON, ...bad })).toThrow(CoingeckoConfigError);
  });

  it('no error message names the key', () => {
    for (const bad of [{ COINGECKO_MINUTE_CAP: 'x' }, { COINGECKO_DAILY_CAP: '1' }]) {
      try {
        readCoingeckoConfig({ ...ON, ...bad });
      } catch (e) {
        expect((e as Error).message).not.toContain(KEY);
      }
    }
  });
});

describe('/v1/market/* unavailable', () => {
  it('off: 503 market_unavailable with CORS, and CoinGecko is never called', async () => {
    const h = harness({ COINGECKO_ENABLED: 'false' });
    const r = await h.get(`/v1/market/prices?mints=${USDC}`);
    expect(r.status).toBe(503);
    expect(await body(r)).toEqual({ error: 'market_unavailable' });
    expect(r.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(h.calls).toHaveLength(0);
    expect(h.takes).toBe(0);
  });

  it('misconfigured: 503 market_unavailable, logged without the key', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = harness({ COINGECKO_ENABLED: 'yes' });
    const r = await h.get(`/v1/market/prices?mints=${USDC}`);
    expect(r.status).toBe(503);
    expect(await body(r)).toEqual({ error: 'market_unavailable' });
    expect(err.mock.calls.flat().join(' ')).not.toContain(KEY);
    err.mockRestore();
  });

  it('over its own budget: 503 with Retry-After, CoinGecko not called', async () => {
    const h = harness({}, () => ({ ok: false, retryAfterSecs: 42 }));
    const r = await h.get(`/v1/market/prices?mints=${USDC}`);
    expect(r.status).toBe(503);
    expect(r.headers.get('retry-after')).toBe('42');
    expect(h.calls).toHaveLength(0);
  });

  it('CoinGecko failing or answering 429: 503, and every isolate stops calling it for a while', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const status of [429, 500, 502]) {
      const h = harness();
      h.reply(() => new Response('{"status":{"error_code":429}}', { status }));
      const r = await h.get(`/v1/market/prices?mints=${USDC}`);
      expect(r.status).toBe(503);
      expect(await body(r)).toEqual({ error: 'market_unavailable' });
      expect(h.blocks).toEqual([h.clock.now + 30_000]);
      // the next request, past the cache, is refused by the budget before any call
      const again = await h.get(`/v1/market/prices?mints=${JUP}`);
      expect(again.status).toBe(503);
      expect(h.calls).toHaveLength(1);
    }
    expect(warn.mock.calls.flat().join(' ')).not.toContain(KEY);
    warn.mockRestore();
  });

  it('CoinGecko unreachable or not JSON: 503', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = harness();
    h.reply(() => {
      throw new TypeError('network');
    });
    expect((await h.get(`/v1/market/prices?mints=${USDC}`)).status).toBe(503);
    const g = harness();
    g.reply(() => new Response('<html>', { status: 200 }));
    expect((await g.get(`/v1/market/prices?mints=${USDC}`)).status).toBe(503);
    warn.mockRestore();
  });
});

describe('a rejected key (401 or 403): graceful expiry', () => {
  it.each([401, 403])('HTTP %i: 503 until 00:00 UTC, no further call, the capabilities list nothing, logged without the key', async (status) => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = harness();
    expect(await body(await h.get('/v1/market/capabilities'))).toEqual({ features: [...MARKET_FEATURES], state: 'on' });
    h.reply(() => new Response('{"status":{"error_code":10002,"error_message":"API Key Missing"}}', { status }));
    const r = await h.get(`/v1/market/prices?mints=${USDC}`);
    expect(r.status).toBe(503);
    expect(await body(r)).toEqual({ error: 'market_unavailable' });
    // 12:00 UTC: twelve hours to the end of the UTC day
    expect(r.headers.get('retry-after')).toBe(String(12 * 3600));
    expect(h.rejections).toBe(1);
    expect(h.blocks).toEqual([]);
    h.reply(fromFixture);
    h.clock.now += 3 * 3600_000;
    const again = await h.get(`/v1/market/chart?mint=${JUP}`);
    expect(again.status).toBe(503);
    expect(again.headers.get('retry-after')).toBe(String(9 * 3600));
    expect(await body(await h.get('/v1/market/capabilities'))).toEqual({ features: [], state: 'key_rejected' });
    expect(h.calls).toHaveLength(1);
    expect(err.mock.calls.flat().join(' ')).toContain('key rejected');
    expect(err.mock.calls.flat().join(' ')).not.toContain(KEY);
    err.mockRestore();
  });

  it('served again from the next UTC day, or at once with another key', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = harness();
    h.reply(() => new Response('{}', { status: 401 }));
    expect((await h.get(`/v1/market/prices?mints=${USDC}`)).status).toBe(503);
    h.reply(fromFixture);
    // a new key (the isolate and the Durable Object both hold it): served at once, past the isolate's minute
    h.env.COINGECKO_API_KEY = KEY2;
    h.keyId.id = KEY2_ID;
    h.clock.now += 60_000;
    expect(await body(await h.get('/v1/market/capabilities'))).toEqual({ features: [...MARKET_FEATURES], state: 'on' });
    expect((await h.get(`/v1/market/prices?mints=${USDC}`)).status).toBe(200);
    // the same key, rejected again, then the next UTC day
    h.reply(() => new Response('{}', { status: 403 }));
    expect((await h.get(`/v1/market/prices?mints=${JUP}`)).status).toBe(503);
    h.reply(fromFixture);
    h.clock.now = Date.UTC(2026, 11, 5, 0, 0, 0);
    expect((await h.get(`/v1/market/prices?mints=${JUP}`)).status).toBe(200);
    expect(await body(await h.get('/v1/market/capabilities'))).toEqual({ features: [...MARKET_FEATURES], state: 'on' });
    err.mockRestore();
  });

  it('an answer to a key changed meanwhile rejects nothing: the new key stays served', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = harness();
    // the request leaves with KEY; the key is changed before CoinGecko answers 401 to it
    h.reply(() => {
      h.keyId.id = KEY2_ID;
      h.env.COINGECKO_API_KEY = KEY2;
      return new Response('{}', { status: 401 });
    });
    const r = await h.get(`/v1/market/prices?mints=${USDC}`);
    expect(r.status).toBe(503);
    expect(r.headers.get('retry-after')).toBe('30');
    expect(h.rejections).toBe(1);
    expect(h.core.keyRejectedForSecs(KEY2_ID)).toBe(0);
    h.reply(fromFixture);
    expect(await body(await h.get('/v1/market/capabilities'))).toEqual({ features: [...MARKET_FEATURES], state: 'on' });
    expect((await h.get(`/v1/market/prices?mints=${USDC}`)).status).toBe(200);
    expect(h.calls.at(-1)!.headers.get('x-cg-pro-api-key')).toBe(KEY2);
    expect(err.mock.calls.flat().join(' ')).not.toContain(KEY);
    expect(err.mock.calls.flat().join(' ')).not.toContain(KEY2);
    err.mockRestore();
  });

  it('the budget keeps a rejection across instances, for its key only, and drops it at its end', () => {
    let now = Date.UTC(2026, 11, 4, 22, 0, 0);
    const saved: unknown[] = [];
    const core = new CoingeckoBudgetCore(() => now, null, () => {}, null, (r) => saved.push(r));
    const caps = { minuteCap: 10, dailyCap: 10 };
    // a rejection of a key the Worker no longer holds changes nothing
    expect(core.rejectKey('a', 'b')).toBe(0);
    expect(core.take(caps, 'b')).toEqual({ ok: true });
    expect(saved).toEqual([]);
    expect(core.rejectKey('a')).toBe(7200);
    expect(core.take(caps, 'a')).toEqual({ ok: false, retryAfterSecs: 7200, keyRejected: true });
    expect(core.counts('a')).toMatchObject({ keyRejectedForSecs: 7200 });
    const restored = new CoingeckoBudgetCore(() => now, null, () => {}, saved.at(-1) as never, (r) => saved.push(r));
    expect(restored.take(caps, 'a').ok).toBe(false);
    now += 7_200_000;
    expect(restored.take(caps, 'a')).toEqual({ ok: true });
    expect(saved.at(-1)).toBeNull();
    // another key lifts it
    const other = new CoingeckoBudgetCore(() => now);
    other.rejectKey('a');
    expect(other.take(caps, 'b')).toEqual({ ok: true });
    expect(other.counts('a').keyRejectedForSecs).toBe(0);
  });

  it('a key id is not the key', async () => {
    const id = await keyIdOf(KEY);
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(id).not.toContain(KEY);
    expect(await keyIdOf(KEY)).toBe(id);
    expect(await keyIdOf(`${KEY}x`)).not.toBe(id);
  });
});

describe('/v1/market/capabilities', () => {
  it('on: every feature, without calling CoinGecko or taking from its budget', async () => {
    const h = harness();
    const r = await h.get('/v1/market/capabilities');
    expect(r.status).toBe(200);
    expect(await body(r)).toEqual({ features: ['prices', 'chart', 'context'], state: 'on' });
    expect(r.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(h.calls).toHaveLength(0);
    expect(h.takes).toBe(0);
  });

  it('off or misconfigured: no feature, with CORS, and nothing else is read', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const vars of [{ COINGECKO_ENABLED: 'false' }, { COINGECKO_ENABLED: 'yes' }, { COINGECKO_API_KEY: '' }]) {
      const h = harness(vars, undefined, 0);
      const r = await h.get('/v1/market/capabilities');
      expect(r.status).toBe(200);
      expect(await body(r)).toEqual({ features: [], state: 'off' });
      expect(r.headers.get('access-control-allow-origin')).toBe(ORIGIN);
      expect(h.calls).toHaveLength(0);
    }
    expect(err.mock.calls.flat().join(' ')).not.toContain(KEY);
    err.mockRestore();
  });

  it('refuses a parameter; counts against the per-IP binding when on', async () => {
    expect((await harness().get('/v1/market/capabilities?x=1')).status).toBe(400);
    expect((await harness({}, undefined, 0).get('/v1/market/capabilities')).status).toBe(429);
  });
});

describe('/v1/market/prices', () => {
  it('asks CoinGecko with the key in its header, and answers only named fields per mint asked', async () => {
    const h = harness();
    const r = await h.get(`/v1/market/prices?mints=${USDC},${JUP},${UNLISTED}`);
    expect(r.status).toBe(200);
    const { market } = await body(r);
    expect(Object.keys(market)).toEqual([USDC, JUP, UNLISTED]);
    expect(market[JUP]).toEqual({ usd: 0.226715, change24hPct: 0.7819016826500168, marketCapUsd: 751325863.0709707, updatedAt: 1796395983 });
    expect(market[UNLISTED]).toBeNull();
    expect(h.calls).toHaveLength(1);
    const call = h.calls[0]!;
    expect(`${call.url.origin}${call.url.pathname}`).toBe(`${COINGECKO_BASE_URL}/simple/token_price/solana`);
    expect(call.url.searchParams.get('contract_addresses')).toBe([USDC, JUP, UNLISTED].sort().join(','));
    expect(call.headers.get('x-cg-pro-api-key')).toBe(KEY);
    // the key never leaves the Worker
    expect(JSON.stringify(market)).not.toContain(KEY);
    expect([...r.headers.values()].join(' ')).not.toContain(KEY);
  });

  it('reads wrapped SOL as the coin solana, whose market cap is SOL’s', async () => {
    const h = harness();
    const { market } = await body(await h.get(`/v1/market/prices?mints=${SOL},${BONK}`));
    expect(market[SOL]).toEqual({ usd: 64.87, change24hPct: -1.9593675799932955, marketCapUsd: 38332800163.01747, updatedAt: 1796395997 });
    expect(market[BONK].usd).toBe(1.99e-6);
    expect(h.calls.map((c) => c.url.pathname.split('/api/v3')[1])).toEqual(['/simple/token_price/solana', '/simple/price']);
    expect(h.calls[1]!.url.searchParams.get('ids')).toBe('solana');
    expect(h.calls[0]!.url.searchParams.get('contract_addresses')).toBe(BONK);
    // full precision, or a tiny price such as BONK's comes back with two or three digits
    for (const c of h.calls) expect(c.url.searchParams.get('precision')).toBe('full');
  });

  it('serves each mint from its cache for a minute, and calls only for the mints it lacks', async () => {
    const h = harness();
    await h.get(`/v1/market/prices?mints=${USDC},${JUP}`);
    await h.get(`/v1/market/prices?mints=${JUP},${USDC}`);
    expect(h.calls).toHaveLength(1);
    await h.get(`/v1/market/prices?mints=${JUP},${BONK}`);
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]!.url.searchParams.get('contract_addresses')).toBe(BONK);
    h.clock.now += PRICE_TTL_MS;
    await h.get(`/v1/market/prices?mints=${JUP}`);
    expect(h.calls).toHaveLength(3);
  });

  it.each([
    ['no mints', '/v1/market/prices'],
    ['empty', '/v1/market/prices?mints='],
    ['not a mint', '/v1/market/prices?mints=abc'],
    ['a repeated mint', `/v1/market/prices?mints=${USDC},${USDC}`],
    ['another parameter', `/v1/market/prices?mints=${USDC}&x=1`],
    ['too many', `/v1/market/prices?mints=${Array.from({ length: MAX_MARKET_MINTS + 1 }, () => USDC).join(',')}`],
  ])('refuses %s with 400 and no call', async (_, path) => {
    const h = harness();
    const r = await h.get(path);
    expect(r.status).toBe(400);
    expect(h.calls).toHaveLength(0);
  });

  it('drops a field out of its bounds and a point without a price, never repairs them', () => {
    const out = tokenPrices(
      {
        [USDC]: { usd: 1, usd_24h_change: 1e9, usd_market_cap: -5, last_updated_at: 1.5, image: 'https://coin-images.coingecko.com/x.png' },
        [JUP]: { usd: 0 },
        [BONK]: { usd: 'x' },
        Extra11111111111111111111111111111111111111: { usd: 1 },
      },
      [USDC, JUP, BONK],
    );
    expect(out).toEqual({ [USDC]: { usd: 1, change24hPct: null, marketCapUsd: null, updatedAt: null }, [JUP]: null, [BONK]: null });
  });
});

describe('/v1/market/chart', () => {
  it('a day of prices cut to its points, oldest first, the last one kept', async () => {
    const h = harness();
    const { chart: c } = await body(await h.get(`/v1/market/chart?mint=${JUP}`));
    const prices = chartJup.body.prices as [number, number][];
    expect(c.points).toHaveLength(CHART_POINTS);
    expect(c.points[0]).toBe(prices[0]![1]);
    expect(c.points[CHART_POINTS - 1]).toBe(prices[prices.length - 1]![1]);
    expect(c.fromMs).toBe(prices[0]![0]);
    expect(c.toMs).toBe(prices[prices.length - 1]![0]);
    expect(Object.keys(c).sort()).toEqual(['fromMs', 'points', 'toMs']);
    expect(h.calls[0]!.url.pathname).toBe(`/api/v3/coins/solana/contract/${JUP}/market_chart`);
    await h.get(`/v1/market/chart?mint=${JUP}`);
    expect(h.calls).toHaveLength(1);
  });

  it('a token CoinGecko does not list: null, kept in the cache too', async () => {
    const h = harness();
    expect(await body(await h.get(`/v1/market/chart?mint=${UNLISTED}`))).toEqual({ chart: null });
    await h.get(`/v1/market/chart?mint=${UNLISTED}`);
    expect(h.calls).toHaveLength(1);
  });

  it('wrapped SOL through the coin solana', async () => {
    const h = harness();
    await h.get(`/v1/market/chart?mint=${WSOL}`);
    expect(h.calls[0]!.url.pathname).toBe('/api/v3/coins/solana/market_chart');
  });

  it('refuses a chart without its prices, and a bad mint', async () => {
    expect(() => chart({ market_caps: [] })).toThrow();
    expect(chart({ prices: [[1, 2]] })).toBeNull();
    const h = harness();
    expect((await h.get('/v1/market/chart?mint=nope')).status).toBe(400);
  });
});

describe('/v1/market/* like the other routes', () => {
  it('refuses another origin, another method, an unknown route; answers a preflight', async () => {
    const h = harness();
    expect((await h.get(`/v1/market/prices?mints=${USDC}`, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await h.get(`/v1/market/prices?mints=${USDC}`, { method: 'POST' })).status).toBe(405);
    expect((await h.get('/v1/market/coins')).status).toBe(404);
    expect((await h.get(`/v1/market/prices?mints=${USDC}`, { method: 'OPTIONS' })).status).toBe(204);
    expect(h.calls).toHaveLength(0);
  });

  it('its own per-IP binding refuses before any call', async () => {
    const h = harness({}, undefined, 0);
    const r = await h.get(`/v1/market/prices?mints=${USDC}`);
    expect(r.status).toBe(429);
    expect(h.calls).toHaveLength(0);
  });

  it('the Worker routes /v1/market/* here, off by default, without touching the Jupiter proxy', async () => {
    const env = { ...baseVars, COINGECKO_ENABLED: 'false', GATE: { idFromName: () => { throw new Error('the Gate is not reached'); } } };
    const r = await worker.fetch(new Request(`https://swapback-api.example/v1/market/prices?mints=${USDC}`, { headers: { origin: ORIGIN } }), env as never);
    expect(r.status).toBe(503);
    expect(await body(r)).toEqual({ error: 'market_unavailable' });
    const caps = await worker.fetch(new Request('https://swapback-api.example/v1/market/capabilities', { headers: { origin: ORIGIN } }), env as never);
    expect(caps.status).toBe(200);
    expect(await body(caps)).toEqual({ features: [], state: 'off' });
  });
});

describe('the budget', () => {
  it('counts a minute and a UTC day for the whole Worker, and keeps the day across instances', () => {
    let now = Date.UTC(2026, 11, 4, 23, 59, 0);
    const saved: { day: string; n: number }[] = [];
    const core = new CoingeckoBudgetCore(() => now, null, (d) => saved.push(d));
    const caps = { minuteCap: 2, dailyCap: 3 };
    expect(core.take(caps)).toEqual({ ok: true });
    expect(core.take(caps)).toEqual({ ok: true });
    expect(core.take(caps)).toEqual({ ok: false, retryAfterSecs: 60 });
    now += 60_000 - 1; // 23:59:59.999
    const restored = new CoingeckoBudgetCore(() => now, saved.at(-1)!);
    expect(restored.take(caps)).toEqual({ ok: true });
    expect(restored.take(caps).ok).toBe(false);
    now += 1; // a new UTC day
    expect(restored.take(caps)).toEqual({ ok: true });
  });

  it('a block stops every call until it ends', () => {
    let now = 1_000_000;
    const core = new CoingeckoBudgetCore(() => now);
    core.block(now + 30_000);
    expect(core.take({ minuteCap: 10, dailyCap: 10 })).toEqual({ ok: false, retryAfterSecs: 30 });
    now += 30_000;
    expect(core.take({ minuteCap: 10, dailyCap: 10 }).ok).toBe(true);
  });
});


describe('the page’s fixtures are this Worker’s answers', () => {
  it.each([
    ['prices', pagePrices],
    ['chart', pageChart],
  ])('%s', async (_, f) => {
    const h = harness();
    const r = await h.get(f.path);
    expect(await body(r)).toEqual(f.body);
  });
});

describe('/v1/market/context: the "Know before you swap" card (GeckoTerminal on-chain endpoints)', () => {
  it('BONK: the aggregated price, change and market cap, the on-chain liquidity and volume, holders, the top 10 from top_holders, the score', async () => {
    const h = harness();
    const r = await h.get(`/v1/market/context?mint=${BONK_MINT}`);
    expect(r.status).toBe(200);
    const { context } = await body(r);
    const point = tokenPrices(tokenPrice.body, [BONK_MINT])[BONK_MINT]!;
    expect(context).toEqual({
      priceUsd: point.usd,
      priceSource: 'aggregated',
      change24hPct: point.change24hPct,
      marketCapUsd: point.marketCapUsd,
      fdvUsd: 165049113.762999,
      liquidityUsd: expect.closeTo(1252289.33, 1),
      volume24hUsd: 173884.861224986,
      holders: 1015251,
      // the ten largest holders' shares, summed (top_holders): 40.36, as the info's distribution says
      top10Pct: 40.36,
      score: expect.closeTo(54.29, 2),
    });
    const paths = h.calls.map((c) => `${c.url.pathname}${c.url.search}`).sort();
    expect(paths).toEqual([
      `/api/v3/onchain/networks/solana/tokens/${BONK_MINT}`.concat('?include=top_pools'),
      `/api/v3/onchain/networks/solana/tokens/${BONK_MINT}/info`,
      `/api/v3/onchain/networks/solana/tokens/${BONK_MINT}/top_holders?holders=10`,
      expect.stringMatching(/^\/api\/v3\/simple\/token_price\/solana\?contract_addresses=DezX/),
    ].sort() as string[]);
    for (const c of h.calls) expect(c.headers.get('x-cg-pro-api-key')).toBe(KEY);
    // kept five minutes: the next card costs nothing
    await h.get(`/v1/market/context?mint=${BONK_MINT}`);
    expect(h.calls).toHaveLength(4);
    // what the page's tests read is this answer
    expect({ context }).toEqual(pageContext.body);
    // no string from CoinGecko reaches the page: numbers and the price's source only
    expect(JSON.stringify(context)).not.toMatch(/coin-images|geckoterminal|http/);
  });

  it('a long-tail token CoinGecko does not price: the on-chain price and the deepest pool’s 24 h change', async () => {
    const h = harness();
    h.reply((url) => (url.pathname.includes('/simple/') ? new Response('{}', { status: 200 }) : fromFixture(url)));
    const { context } = await body(await h.get(`/v1/market/context?mint=${BONK_MINT}`));
    expect(context.priceSource).toBe('onchain');
    expect(context.priceUsd).toBe(0.000001875680597);
    // the deepest pool with BONK as its base token: the BONK/SOL Orca pool's -0.97
    expect(context.change24hPct).toBe(-0.97);
    expect(context.marketCapUsd).toBe(165049113.762999);
  });

  it('top holders failing: the info’s distribution stands in for the top 10', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = harness();
    h.reply((url) => (url.pathname.endsWith('/top_holders') ? new Response('{}', { status: 500 }) : fromFixture(url)));
    const { context } = await body(await h.get(`/v1/market/context?mint=${BONK_MINT}`));
    expect(context.top10Pct).toBe(40.3602);
    expect(context.holders).toBe(1015251);
    warn.mockRestore();
  });

  it('a plan without top_holders or info (401/403 after the token call was served): the card leaves them out, the key stays served', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = harness();
    h.reply((url) =>
      url.pathname.endsWith('/top_holders') ? new Response('{}', { status: 401 }) : url.pathname.endsWith('/info') ? new Response('{}', { status: 403 }) : fromFixture(url),
    );
    const r = await h.get(`/v1/market/context?mint=${BONK_MINT}`);
    expect(r.status).toBe(200);
    const { context } = await body(r);
    expect(context.holders).toBeNull();
    expect(context.top10Pct).toBeNull();
    expect(context.liquidityUsd).toBeGreaterThan(0);
    // nothing rejected: prices, charts and the capabilities stay served
    expect(await body(await h.get('/v1/market/capabilities'))).toEqual({ features: ['prices', 'chart', 'context'], state: 'on' });
    expect((await h.get(`/v1/market/prices?mints=${USDC}`)).status).toBe(200);
    expect(err).not.toHaveBeenCalled();
    warn.mockRestore();
    err.mockRestore();
  });

  it('partial: info or top holders failing leaves their numbers out, the card still answers', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = harness();
    h.reply((url) => (url.pathname.endsWith('/top_holders') || url.pathname.endsWith('/info') ? new Response('<html>', { status: 200 }) : fromFixture(url)));
    const r = await h.get(`/v1/market/context?mint=${BONK_MINT}`);
    expect(r.status).toBe(200);
    const { context } = await body(r);
    expect(context.holders).toBeNull();
    expect(context.top10Pct).toBeNull();
    expect(context.score).toBeNull();
    expect(context.liquidityUsd).toBeGreaterThan(0);
    warn.mockRestore();
  });

  it('a mint GeckoTerminal does not list: null, cached', async () => {
    const h = harness();
    const r = await h.get(`/v1/market/context?mint=${UNLISTED}`);
    expect(r.status).toBe(200);
    expect(await body(r)).toEqual({ context: null });
    expect(h.calls).toHaveLength(1);
  });

  it('a rejected key: 503 until 00:00 UTC, like the other routes', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = harness();
    h.reply(() => new Response('{}', { status: 401 }));
    const r = await h.get(`/v1/market/context?mint=${BONK_MINT}`);
    expect(r.status).toBe(503);
    expect(r.headers.get('retry-after')).toBe(String(12 * 3600));
    err.mockRestore();
  });

  it('off: 503, nothing called; a bad mint: 400', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const off = harness({ COINGECKO_ENABLED: 'false' });
    expect((await off.get(`/v1/market/context?mint=${BONK_MINT}`)).status).toBe(503);
    expect(off.calls).toHaveLength(0);
    const h = harness();
    expect((await h.get('/v1/market/context?mint=not-a-mint')).status).toBe(400);
    expect((await h.get(`/v1/market/context?mint=${BONK_MINT}&x=1`)).status).toBe(400);
    err.mockRestore();
  });

  it('wrapped SOL: the coin solana’s aggregated price and market cap, the on-chain pools for the rest', async () => {
    const h = harness();
    const { context } = await body(await h.get(`/v1/market/context?mint=${WSOL}`));
    // what the end-to-end suite answers for dSOL's stand-in is this answer
    expect({ context }).toEqual(e2eContext.body);
    expect(context.priceSource).toBe('aggregated');
    expect(context.marketCapUsd).toBeGreaterThan(1e9);
    expect(context.holders).toBe(3931416);
    expect(context.top10Pct).toBeGreaterThan(0);
  });
});

describe('GeckoTerminal numbers', () => {
  it('reads decimal strings and numbers, refuses anything else', () => {
    expect(gtNumber('0.000001875680597')).toBe(0.000001875680597);
    expect(gtNumber(12)).toBe(12);
    expect(gtNumber('1e3')).toBe(1000);
    for (const bad of ['', '-1', 'NaN', 'Infinity', '1,000', null, undefined, {}, '9'.repeat(600)]) expect(gtNumber(bad)).toBeNull();
  });

  it('a share outside 0 to 100 is dropped; a top holders list with a bad entry gives null', () => {
    expect(onchainInfo({ data: { attributes: { gt_score: 120, holders: { count: 5, distribution_percentage: { top_10: '101' } } } } })).toEqual({ holders: 5, top10Pct: null, score: null });
    expect(topHoldersPct({ data: { attributes: { holders: [{ percentage: '10' }, { percentage: 'x' }] } } })).toBeNull();
    expect(topHoldersPct({ data: { attributes: { holders: [{ percentage: '10.5' }, { percentage: '2.25' }] } } })).toBe(12.75);
  });

  it('mergeContext: nothing known, null', () => {
    expect(mergeContext(null, null, null, null)).toBeNull();
  });
});
