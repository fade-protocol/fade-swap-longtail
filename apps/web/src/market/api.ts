// Market data for display only (docs/architecture.md §15): CoinGecko's price, 24 h change, market
// cap and one-day chart of a token, read from Fade Swap's Worker (`/v1/market/*`, apps/api
// src/coingecko/), never from CoinGecko itself: the visitor's IP address never reaches it and
// the page's connect-src is unchanged. Nothing here decides anything: no token's eligibility, no
// quote, no route, no check before signing and no entry reads it, and nothing under src/engine
// imports this directory (market/isolation.test.ts). The page shows a market feature only while the
// Worker lists it in `/v1/market/capabilities` (apps/api src/coingecko/routes.ts), and when the Worker
// says `market_unavailable` (off, over its budget, its key rejected, failing), it hides every market element.

/** The Worker that serves `/v1/market/*`, or null: no market element is shown at all. */
export const marketApiUrl = (): string | null => {
  // tested in place: a mainnet bundle reads only its own Worker, from mainnet-values.json; a devnet
  // build the devnet API Worker unless VITE_MARKET_API_URL names another (it serves the devnet demo's
  // origin and localhost, apps/api wrangler.jsonc env devnet); the dev server's simulation only
  // VITE_MARKET_API_URL (README "Know before you swap on localhost")
  const raw =
    import.meta.env.VITE_FADE_NETWORK === 'mainnet'
      ? import.meta.env.VITE_MAINNET_SWAP_API_URL
      : import.meta.env.VITE_FADE_NETWORK === 'devnet'
        ? import.meta.env.VITE_MARKET_API_URL || 'https://swap-api-devnet.fade.finance'
        : import.meta.env.VITE_MARKET_API_URL;
  const url = raw?.trim().replace(/\/$/, '');
  return url && /^https:\/\/[^/?#@\s]+$/.test(url) ? url : null;
};

/**
 * What the Worker may serve: `prices` (the picker's prices, the price hint),
 * `chart` (the one-day sparkline) and `context` (the "Know before you swap" card). A name the page
 * does not know is ignored.
 */
export type MarketFeature = 'prices' | 'chart' | 'context';
const KNOWN_FEATURES: readonly MarketFeature[] = ['prices', 'chart', 'context'];

/** Why the Worker lists what it lists: `key_rejected` (CoinGecko refused its key, until 00:00 UTC) or `off`. */
export type MarketState = 'on' | 'off' | 'key_rejected';

export interface Capabilities {
  features: ReadonlySet<MarketFeature>;
  state: MarketState;
}

/** The "Know before you swap" card's numbers (apps/api src/coingecko/provider.ts `MarketContext`), each null when unknown. */
export interface MarketContext {
  priceUsd: number | null;
  priceSource: 'aggregated' | 'onchain' | null;
  change24hPct: number | null;
  marketCapUsd: number | null;
  fdvUsd: number | null;
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  holders: number | null;
  top10Pct: number | null;
  score: number | null;
}

export interface MarketPoint {
  usd: number;
  change24hPct: number | null;
  marketCapUsd: number | null;
  /** Unix seconds. */
  updatedAt: number | null;
}

export interface MarketChart {
  points: number[];
  fromMs: number;
  toMs: number;
}

/** The Worker said no market data now: `retryAfterSecs` when it said for how long. */
export class MarketUnavailable extends Error {
  constructor(readonly retryAfterSecs: number | null = null) {
    super('market data is unavailable');
    this.name = 'MarketUnavailable';
  }
}

const TIMEOUT_MS = 8_000;
export const MAX_MARKET_MINTS = 50;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const positive = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

const get = async (apiUrl: string, path: string, fetcher: typeof fetch): Promise<unknown> => {
  let res: Response;
  try {
    res = await fetcher(`${apiUrl}${path}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new MarketUnavailable();
  }
  if (!res.ok) {
    const retry = Number(res.headers.get('retry-after'));
    throw new MarketUnavailable(Number.isFinite(retry) && retry > 0 ? retry : null);
  }
  try {
    return await res.json();
  } catch {
    throw new MarketUnavailable();
  }
};

export const parsePoint = (v: unknown): MarketPoint | null => {
  if (!isObj(v)) return null;
  const usd = positive(v.usd);
  if (usd === null) return null;
  const updated = finite(v.updatedAt);
  return { usd, change24hPct: finite(v.change24hPct), marketCapUsd: positive(v.marketCapUsd), updatedAt: updated !== null && updated > 0 ? updated : null };
};

/** Each mint asked, its point or null (CoinGecko does not list it). A mint not asked is dropped. */
export const parseMarket = (body: unknown, mints: readonly string[]): Record<string, MarketPoint | null> => {
  if (!isObj(body) || !isObj(body.market)) throw new MarketUnavailable();
  const m = body.market;
  return Object.fromEntries(mints.map((k) => [k, Object.hasOwn(m, k) ? parsePoint(m[k]) : null]));
};

export const parseChart = (body: unknown): MarketChart | null => {
  if (!isObj(body)) throw new MarketUnavailable();
  const c = body.chart;
  if (!isObj(c) || !Array.isArray(c.points)) return null;
  const points = c.points.slice(0, 200).filter((p): p is number => positive(p) !== null);
  const fromMs = finite(c.fromMs);
  const toMs = finite(c.toMs);
  return points.length >= 2 && fromMs !== null && toMs !== null && toMs > fromMs ? { points, fromMs, toMs } : null;
};

export const fetchMarket = async (apiUrl: string, mints: readonly string[], fetcher: typeof fetch = fetch): Promise<Record<string, MarketPoint | null>> => {
  const asked = [...new Set(mints)].slice(0, MAX_MARKET_MINTS);
  if (!asked.length) return {};
  return parseMarket(await get(apiUrl, `/v1/market/prices?mints=${asked.join(',')}`, fetcher), asked);
};

export const fetchChart = async (apiUrl: string, mint: string, fetcher: typeof fetch = fetch): Promise<MarketChart | null> =>
  parseChart(await get(apiUrl, `/v1/market/chart?mint=${encodeURIComponent(mint)}`, fetcher));

/** The features the Worker lists now, those the page knows only. */
export const parseCapabilities = (body: unknown): ReadonlySet<MarketFeature> => parseCapabilitiesState(body).features;

/** The features and why: a Worker that says nothing of its state is `on` when it lists a feature, else `off`. */
export const parseCapabilitiesState = (body: unknown): Capabilities => {
  if (!isObj(body) || !Array.isArray(body.features)) throw new MarketUnavailable();
  const features = new Set(KNOWN_FEATURES.filter((f) => (body.features as unknown[]).includes(f)));
  const state: MarketState = body.state === 'key_rejected' ? 'key_rejected' : features.size ? 'on' : 'off';
  return { features, state };
};

export const fetchCapabilities = async (apiUrl: string, fetcher: typeof fetch = fetch): Promise<ReadonlySet<MarketFeature>> =>
  parseCapabilities(await get(apiUrl, '/v1/market/capabilities', fetcher));

export const fetchCapabilitiesState = async (apiUrl: string, fetcher: typeof fetch = fetch): Promise<Capabilities> =>
  parseCapabilitiesState(await get(apiUrl, '/v1/market/capabilities', fetcher));

const pctOrNull = (v: unknown): number | null => {
  const n = finite(v);
  return n !== null && n >= 0 && n <= 100 ? n : null;
};
const nonNegative = (v: unknown): number | null => {
  const n = finite(v);
  return n !== null && n >= 0 ? n : null;
};

/** `{ context }` read strictly: each number in its range or null; null when nothing is known. */
export const parseContext = (body: unknown): MarketContext | null => {
  if (!isObj(body)) throw new MarketUnavailable();
  const c = body.context;
  if (!isObj(c)) return null;
  const holders = positive(c.holders);
  const out: MarketContext = {
    priceUsd: positive(c.priceUsd),
    priceSource: c.priceSource === 'aggregated' || c.priceSource === 'onchain' ? c.priceSource : null,
    change24hPct: finite(c.change24hPct),
    marketCapUsd: positive(c.marketCapUsd),
    fdvUsd: positive(c.fdvUsd),
    liquidityUsd: nonNegative(c.liquidityUsd),
    volume24hUsd: nonNegative(c.volume24hUsd),
    holders: holders !== null && Number.isInteger(holders) ? holders : null,
    top10Pct: pctOrNull(c.top10Pct),
    score: pctOrNull(c.score),
  };
  if (out.priceUsd === null) out.priceSource = null;
  return Object.values(out).some((v) => v !== null) ? out : null;
};

export const fetchContext = async (apiUrl: string, mint: string, fetcher: typeof fetch = fetch): Promise<MarketContext | null> =>
  parseContext(await get(apiUrl, `/v1/market/context?mint=${encodeURIComponent(mint)}`, fetcher));
