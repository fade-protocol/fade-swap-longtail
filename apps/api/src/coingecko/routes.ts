// The Worker's market routes (docs/architecture.md §15), display only, and the one file of this
// folder the Worker's entry point imports (test/coingecko-isolation.test.mjs):
//
//   GET /v1/market/capabilities              { features: MarketFeature[] }   what the page may show now
//   GET /v1/market/prices?mints=<mint,...>   { market: { <mint>: MarketPoint | null } }
//   GET /v1/market/chart?mint=<mint>          { chart: MarketChart | null }
//   GET /v1/market/context?mint=<mint>        { context: MarketContext | null }   the "Know before you swap" card
//
// They read a MarketProvider (provider.ts): CoinGecko (cg.ts) when COINGECKO_ENABLED is "true" and
// its settings hold, else the null provider (null.ts). Off, misconfigured, over its budget, its key
// rejected or failing upstream: the capabilities list nothing, the data routes answer
// 503 { error: "market_unavailable" }, and the page hides every market element.
import { isAddress } from '../encode';
import { BACKOFF_MS, CoingeckoConfigError, UpstreamFailed, coingeckoProvider, defaultDeps, readCoingeckoConfig, type CoingeckoConfig, type CoingeckoEnv, type MarketDeps } from './cg';
import { nullProvider } from './null';
import { MarketUnavailable, type MarketProvider } from './provider';

export { CoingeckoBudget, marketStatus, type CoingeckoEnv } from './cg';

export const MARKET_PREFIX = '/v1/market/';
export const UNAVAILABLE = 'market_unavailable';
/** At most this many mints a request: the page asks for the token picker's list in one go. */
export const MAX_MARKET_MINTS = 50;
const IP_LIMIT_RETRY_SECS = 60;
const ROUTES = ['capabilities', 'prices', 'chart', 'context'] as const;
type Route = (typeof ROUTES)[number];

const HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

const json = (cors: Record<string, string>, status: number, body: unknown, extra: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { ...HEADERS, ...cors, ...extra } });

const unavailable = (cors: Record<string, string>, retryAfterSecs?: number | null): Response =>
  json(cors, 503, { error: UNAVAILABLE }, retryAfterSecs ? { 'retry-after': String(Math.max(1, Math.ceil(retryAfterSecs))) } : {});

class BadRequest extends Error {}

export const readOrigins = (raw: string | undefined): ReadonlySet<string> => {
  const out = new Set<string>();
  for (const o of (raw ?? '').split(',').map((s) => s.trim()).filter((s) => s.length > 0)) {
    let u: URL;
    try {
      u = new URL(o);
    } catch {
      throw new CoingeckoConfigError(`ALLOWED_ORIGINS entry ${o} is not an origin`);
    }
    if (u.origin !== o) throw new CoingeckoConfigError(`ALLOWED_ORIGINS entry ${o} is not an origin`);
    out.add(o);
  }
  return out;
};

const readQuery = (url: URL, name: string): string => {
  const keys = [...url.searchParams.keys()];
  if (keys.length !== 1 || keys[0] !== name) throw new BadRequest(`the only parameter is ${name}`);
  return url.searchParams.get(name)!;
};

const mintsOf = (raw: string): string[] => {
  const mints = raw.split(',');
  if (mints.length < 1 || mints.length > MAX_MARKET_MINTS) throw new BadRequest(`mints lists 1 to ${MAX_MARKET_MINTS} mints`);
  if (!mints.every(isAddress)) throw new BadRequest('mints holds something other than mints');
  if (new Set(mints).size !== mints.length) throw new BadRequest('mints repeats a mint');
  return mints;
};

const serve = async (provider: MarketProvider, route: Route, url: URL): Promise<unknown> => {
  if (route === 'capabilities') {
    if ([...url.searchParams.keys()].length) throw new BadRequest('capabilities takes no parameter');
    const features = [...(await provider.features())];
    // `state` tells the page why nothing is listed: the key rejected (until 00:00 UTC) or off
    return { features, state: features.length ? 'on' : (await provider.keyRejected?.()) ? 'key_rejected' : 'off' };
  }
  if (route === 'prices') return { market: await provider.prices(mintsOf(readQuery(url, 'mints'))) };
  const mint = readQuery(url, 'mint');
  if (!isAddress(mint)) throw new BadRequest('mint is not a Solana address');
  return route === 'chart' ? { chart: await provider.chart(mint) } : { context: await provider.context(mint) };
};

/** `/v1/market/*`. `ip` is the caller's key (handler.ts `ipKey`). */
export const handleMarket = async (request: Request, env: CoingeckoEnv, ip: string, deps?: MarketDeps): Promise<Response> => {
  let origins: ReadonlySet<string>;
  try {
    origins = readOrigins(env.ALLOWED_ORIGINS);
  } catch (e) {
    if (e instanceof CoingeckoConfigError) console.error(`market config: ${e.message}`);
    return unavailable({});
  }
  const origin = request.headers.get('origin');
  let cors: Record<string, string> = {};
  if (origin !== null) {
    if (!origins.has(origin)) return json({}, 403, { error: 'origin_not_allowed' }, { vary: 'Origin' });
    cors = { 'access-control-allow-origin': origin, vary: 'Origin', 'access-control-expose-headers': 'Retry-After' };
  }
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...cors, 'access-control-allow-methods': 'GET', 'access-control-max-age': '600' } });
  if (request.method !== 'GET') return json(cors, 405, { error: 'method_not_allowed' }, { allow: 'GET, OPTIONS' });
  const url = new URL(request.url);
  const route = url.pathname.slice(MARKET_PREFIX.length);
  if (!(ROUTES as readonly string[]).includes(route)) return json(cors, 404, { error: 'not_found' });

  let cfg: CoingeckoConfig | null;
  try {
    cfg = readCoingeckoConfig(env);
  } catch (e) {
    // misconfigured: as if off (the message never holds the key)
    if (e instanceof CoingeckoConfigError) console.error(`coingecko config: ${e.message}`);
    cfg = null;
  }
  try {
    let provider: MarketProvider = nullProvider;
    if (cfg) {
      if (!env.COINGECKO_IP_LIMIT) throw new CoingeckoConfigError('COINGECKO_IP_LIMIT is not bound');
      const { success } = await env.COINGECKO_IP_LIMIT.limit({ key: ip });
      if (!success) return json(cors, 429, { error: 'rate_limited' }, { 'retry-after': String(IP_LIMIT_RETRY_SECS) });
      provider = coingeckoProvider(cfg, deps ?? defaultDeps(env));
    }
    return json(cors, 200, await serve(provider, route as Route, url));
  } catch (e) {
    if (e instanceof BadRequest) return json(cors, 400, { error: 'bad_request', detail: e.message });
    if (e instanceof MarketUnavailable) return unavailable(cors, e.retryAfterSecs);
    // the message never holds the key: only fixed text and an HTTP status
    if (e instanceof UpstreamFailed || e instanceof CoingeckoConfigError) console.warn(`${url.pathname}: ${e.message}`);
    else console.error(`${url.pathname}: ${e instanceof Error ? e.name : 'error'}`);
    return unavailable(cors, BACKOFF_MS / 1000);
  }
};
