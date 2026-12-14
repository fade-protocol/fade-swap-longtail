// CoinGecko as a market data provider (provider.ts), for display only (docs/architecture.md §15): a
// token's USD price, its 24 h change, its market cap and a one-day sparkline, shown next to the swap
// and in the token picker, and a price hint that compares a quote with the market. Founders,
// 4 December 2026: used for a hackathon with CoinGecko, and disposable.
//
// What it must NEVER feed: token eligibility (Jupiter verified, organic score, liquidity), quotes,
// route building, the verifier, the composition of `open_entry`, or the entry's cost. Nothing in
// handler.ts, gateCore.ts, sanitize.ts or rpc.ts imports this folder, and nothing in the page's
// engine imports the page's market module (both checked by tests).
//
// Everything CoinGecko is lives here: its settings (fail closed, like config.ts), its own budget in
// its own Durable Object (a minute and a UTC day, like rpcBudgetCore.ts; never Jupiter's), its own
// per-IP binding, a per-isolate cache and its answers reduced to named fields. No image or link from
// CoinGecko leaves the Worker, so the page never reaches CoinGecko and a visitor's IP address never
// does (product O13); the page's CSP is unchanged.
//
// Graceful expiry: a 401 or 403 from CoinGecko means the key is rejected (the plan ended, the key
// was revoked): nobody calls it again until the end of the UTC day, or until another key is set,
// the routes answer unavailable, the capabilities list nothing and GET /v1/status says
// `key_rejected`. Removal: COINGECKO_ENABLED "false". Deletion: §15.
import { DurableObject } from 'cloudflare:workers';
import { BoundedCache, utf8Bytes } from '../cache';
import type { MarketSection } from '../status';
import { MARKET_FEATURES, MarketUnavailable, type MarketChart, type MarketContext, type MarketFeature, type MarketPoint, type MarketProvider } from './provider';

export interface CoingeckoEnv {
  /** "true" or "false" (the default in every environment of wrangler.jsonc). */
  COINGECKO_ENABLED?: string;
  /** Secret: the CoinGecko Analyst plan key (header `x-cg-pro-api-key`). Never logged, never answered. */
  COINGECKO_API_KEY?: string;
  /** Calls to CoinGecko a minute, for the whole Worker. */
  COINGECKO_MINUTE_CAP?: string;
  /** Calls to CoinGecko a UTC day, for the whole Worker: the plan's credits are monthly. */
  COINGECKO_DAILY_CAP?: string;
  /** Requests a minute per caller to /v1/market/*, equal to COINGECKO_IP_LIMIT's `limit`. */
  COINGECKO_PER_IP_RPM?: string;
  ALLOWED_ORIGINS: string;
  COINGECKO_BUDGET?: DurableObjectNamespace<CoingeckoBudget>;
  COINGECKO_IP_LIMIT?: RateLimit;
}

export const COINGECKO_BASE_URL = 'https://pro-api.coingecko.com/api/v3';
/** CoinGecko's simple prices refresh about once a minute on paid plans. */
export const PRICE_TTL_MS = 60_000;
export const CHART_TTL_MS = 10 * 60_000;
/** A token's context card (on-chain market, holders): three calls, kept five minutes per isolate. */
export const CONTEXT_TTL_MS = 5 * 60_000;
/** The ten largest holders: the Analyst plan's `top_holders`. */
export const TOP_HOLDERS = 10;
/** Points kept of the one-day chart (CoinGecko gives one every 5 minutes, about 288). */
export const CHART_POINTS = 48;
const TIMEOUT_MS = 8_000;
const MAX_BODY_BYTES = 256 * 1024;
const ISOLATE_CACHE_BYTES = 2 * 1024 * 1024;
/** After a CoinGecko 429 or failure, nobody calls it again for this long. */
export const BACKOFF_MS = 30_000;
/** How long an isolate trusts the Durable Object's word that the key is not rejected. */
const KEY_STATE_TTL_MS = 60_000;

/** Wrapped SOL: CoinGecko lists it as its own coin, whose market cap is not SOL's. Read as the coin `solana`. */
export const WSOL = 'So11111111111111111111111111111111111111112';

// ---- settings ----

export class CoingeckoConfigError extends Error {}

export interface CoingeckoConfig {
  apiKey: string;
  minuteCap: number;
  dailyCap: number;
  perIpRpm: number;
}

const int = (raw: string | undefined, name: string, min: number, max: number): number => {
  if (raw === undefined || !/^\d{1,9}$/.test(raw)) throw new CoingeckoConfigError(`${name} is not an integer`);
  const n = Number(raw);
  if (n < min || n > max) throw new CoingeckoConfigError(`${name} is outside [${min}, ${max}]`);
  return n;
};

/** Null when off. Throws on any value out of its bounds, the flag included: the routes then answer unavailable. */
export const readCoingeckoConfig = (env: CoingeckoEnv): CoingeckoConfig | null => {
  if (env.COINGECKO_ENABLED !== 'true' && env.COINGECKO_ENABLED !== 'false') throw new CoingeckoConfigError('COINGECKO_ENABLED is not "true" or "false"');
  if (env.COINGECKO_ENABLED === 'false') return null;
  const apiKey = env.COINGECKO_API_KEY?.trim() ?? '';
  if (!/^[\x21-\x7e]{8,128}$/.test(apiKey)) throw new CoingeckoConfigError('COINGECKO_API_KEY is not set');
  const minuteCap = int(env.COINGECKO_MINUTE_CAP, 'COINGECKO_MINUTE_CAP', 1, 10_000);
  const dailyCap = int(env.COINGECKO_DAILY_CAP, 'COINGECKO_DAILY_CAP', 1, 1_000_000);
  if (dailyCap < minuteCap) throw new CoingeckoConfigError('COINGECKO_DAILY_CAP is below COINGECKO_MINUTE_CAP');
  return { apiKey, minuteCap, dailyCap, perIpRpm: int(env.COINGECKO_PER_IP_RPM, 'COINGECKO_PER_IP_RPM', 1, 100_000) };
};

/**
 * Which key a rejection was for, without keeping the key: the first 16 hex digits of its SHA-256.
 * A new key lifts a rejection at once; the same key waits for the end of the UTC day.
 */
export const keyIdOf = async (apiKey: string): Promise<string> => {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`coingecko-key:${apiKey}`)));
  return [...digest.slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
};

// ---- the budget: a minute and a UTC day for the whole Worker, in its own Durable Object ----

export interface DayCount {
  /** The UTC day, `YYYY-MM-DD`. */
  day: string;
  n: number;
}

/** CoinGecko rejected the key `keyId` (401 or 403): no call with it before `until`, the next UTC midnight. */
export interface KeyRejection {
  keyId: string;
  until: number;
}

export type MarketTake = { ok: true } | { ok: false; retryAfterSecs: number; keyRejected?: true };

export interface BudgetCounts {
  minute: number;
  day: number;
  blockedForSecs: number;
  /** How long the current key stays rejected, 0 when it is not. */
  keyRejectedForSecs: number;
}

const MINUTE_MS = 60_000;
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const nextUtcMidnight = (ms: number) => Date.parse(`${utcDay(ms)}T00:00:00Z`) + 86_400_000;
const secsUntil = (until: number, now: number) => Math.max(0, Math.ceil((until - now) / 1000));

/** Pure: the Durable Object owns one instance, passes the clock and the key's id, and stores the day's count and a rejection. */
export class CoingeckoBudgetCore {
  private minute = { start: 0, n: 0 };
  private today: DayCount;
  private blockedUntil = 0;
  private rejection: KeyRejection | null;

  constructor(
    private readonly now: () => number,
    restored: DayCount | null = null,
    private readonly persist: (d: DayCount) => void = () => {},
    restoredRejection: KeyRejection | null = null,
    private readonly persistRejection: (r: KeyRejection | null) => void = () => {},
  ) {
    this.today = restored && restored.day === utcDay(now()) ? { ...restored } : { day: utcDay(now()), n: 0 };
    this.rejection = restoredRejection && restoredRejection.until > now() ? { ...restoredRejection } : null;
  }

  /** Seconds the key `keyId` stays rejected; a rejection of another key or one past its end is dropped. */
  keyRejectedForSecs(keyId: string): number {
    const now = this.now();
    if (this.rejection && (this.rejection.keyId !== keyId || this.rejection.until <= now)) {
      this.rejection = null;
      this.persistRejection(null);
    }
    return this.rejection ? secsUntil(this.rejection.until, now) : 0;
  }

  take(caps: { minuteCap: number; dailyCap: number }, keyId = ''): MarketTake {
    const rejected = this.keyRejectedForSecs(keyId);
    if (rejected > 0) return { ok: false, retryAfterSecs: rejected, keyRejected: true };
    const now = this.now();
    if (now < this.blockedUntil) return { ok: false, retryAfterSecs: Math.ceil((this.blockedUntil - now) / 1000) };
    const start = now - (now % MINUTE_MS);
    if (this.minute.start !== start) this.minute = { start, n: 0 };
    const day = utcDay(now);
    if (this.today.day !== day) this.today = { day, n: 0 };
    if (this.today.n >= caps.dailyCap) return { ok: false, retryAfterSecs: Math.ceil((nextUtcMidnight(now) - now) / 1000) };
    if (this.minute.n >= caps.minuteCap) return { ok: false, retryAfterSecs: Math.ceil((start + MINUTE_MS - now) / 1000) };
    this.minute.n++;
    this.today.n++;
    this.persist({ ...this.today });
    return { ok: true };
  }

  /** Read only: this minute's and this UTC day's calls, how long CoinGecko stays blocked, and the key's rejection. */
  counts(keyId = ''): BudgetCounts {
    const keyRejectedForSecs = this.keyRejectedForSecs(keyId);
    const now = this.now();
    return {
      minute: this.minute.start === now - (now % MINUTE_MS) ? this.minute.n : 0,
      day: this.today.day === utcDay(now) ? this.today.n : 0,
      blockedForSecs: secsUntil(this.blockedUntil, now),
      keyRejectedForSecs,
    };
  }

  /** CoinGecko answered 429 or failed: no isolate calls it before `until`. */
  block(until: number): void {
    this.blockedUntil = Math.max(this.blockedUntil, until);
  }

  /**
   * CoinGecko answered 401 or 403 to the key `keyId`: it is rejected until the next UTC midnight,
   * unless the Worker now holds another key (`heldKeyId`; a request sent with the old key answered
   * after the key was changed): that changes nothing and returns 0.
   */
  rejectKey(keyId: string, heldKeyId: string = keyId): number {
    if (keyId !== heldKeyId) return 0;
    const until = nextUtcMidnight(this.now());
    this.rejection = { keyId, until };
    this.persistRejection({ ...this.rejection });
    return secsUntil(until, this.now());
  }
}

export const DAY_KEY = 'coingecko-day';
export const REJECTION_KEY = 'coingecko-key-rejected';

const isRejection = (v: unknown): v is KeyRejection =>
  typeof v === 'object' && v !== null && typeof (v as KeyRejection).keyId === 'string' && typeof (v as KeyRejection).until === 'number';

export class CoingeckoBudget extends DurableObject<CoingeckoEnv> {
  private readonly core: CoingeckoBudgetCore;
  private keyMemo: { key: string; id: string } | null = null;

  constructor(ctx: DurableObjectState, env: CoingeckoEnv) {
    super(ctx, env);
    const kv = ctx.storage.kv;
    const stored = kv.get<DayCount>(DAY_KEY);
    const rejection = kv.get<unknown>(REJECTION_KEY);
    this.core = new CoingeckoBudgetCore(
      () => Date.now(),
      stored && typeof stored.day === 'string' && typeof stored.n === 'number' ? stored : null,
      (d) => kv.put(DAY_KEY, d),
      isRejection(rejection) ? rejection : null,
      (r) => (r ? kv.put(REJECTION_KEY, r) : kv.delete(REJECTION_KEY)),
    );
  }

  private async keyId(cfg: CoingeckoConfig): Promise<string> {
    if (this.keyMemo?.key !== cfg.apiKey) this.keyMemo = { key: cfg.apiKey, id: await keyIdOf(cfg.apiKey) };
    return this.keyMemo.id;
  }

  async take(): Promise<MarketTake> {
    const cfg = readCoingeckoConfig(this.env);
    return cfg ? this.core.take(cfg, await this.keyId(cfg)) : { ok: false, retryAfterSecs: 60 };
  }

  async block(until: number): Promise<void> {
    this.core.block(until);
  }

  /**
   * CoinGecko rejected the key `keyId` (keyIdOf) a request was sent with: returns how long it stays
   * rejected, in seconds; 0 when this Worker holds another key now, which stays served.
   */
  async rejectKey(keyId: string): Promise<number> {
    const cfg = readCoingeckoConfig(this.env);
    if (!cfg || typeof keyId !== 'string' || !/^[0-9a-f]{16}$/.test(keyId)) return 0;
    return this.core.rejectKey(keyId, await this.keyId(cfg));
  }

  /** Read only: how long the current key stays rejected, 0 when it is not. */
  async keyRejectedForSecs(): Promise<number> {
    const cfg = readCoingeckoConfig(this.env);
    return cfg ? this.core.keyRejectedForSecs(await this.keyId(cfg)) : 0;
  }

  /** Read only: the counts for GET /v1/status; takes nothing. */
  async counts(): Promise<BudgetCounts> {
    const cfg = readCoingeckoConfig(this.env);
    return this.core.counts(cfg ? await this.keyId(cfg) : '');
  }
}

/**
 * The status route's market section (status.ts): off, misconfigured (no key, a cap out of its
 * bounds: the message is never read), key_rejected (CoinGecko answered 401 or 403 to the key: the
 * plan ended or the key was revoked), or the caps and this minute's and day's calls. Never the key.
 */
export const marketStatus = async (env: CoingeckoEnv): Promise<MarketSection> => {
  let cfg: CoingeckoConfig | null;
  try {
    cfg = readCoingeckoConfig(env);
  } catch {
    return { state: 'misconfigured' };
  }
  if (!cfg) return { state: 'off' };
  if (!env.COINGECKO_BUDGET || !env.COINGECKO_IP_LIMIT) return { state: 'misconfigured' };
  const { minute, day, blockedForSecs, keyRejectedForSecs } = await env.COINGECKO_BUDGET.get(env.COINGECKO_BUDGET.idFromName('coingecko')).counts();
  if (keyRejectedForSecs > 0) return { state: 'key_rejected', blockedForSecs: keyRejectedForSecs };
  return { state: 'ok', minuteCap: cfg.minuteCap, dailyCap: cfg.dailyCap, perIpRpm: cfg.perIpRpm, used: { minute, day }, blockedForSecs };
};

// ---- CoinGecko's answers, reduced to named fields ----

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const positive = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export class UpstreamFailed extends Error {}

export const point = (raw: unknown): MarketPoint | null => {
  if (!isObj(raw)) return null;
  const usd = positive(raw.usd);
  if (usd === null) return null;
  const change = finite(raw.usd_24h_change);
  const updated = finite(raw.last_updated_at);
  return {
    usd,
    // a change below -100 % or above +100,000 % is not a market: dropped, not shown
    change24hPct: change !== null && change >= -100 && change <= 100_000 ? change : null,
    marketCapUsd: positive(raw.usd_market_cap),
    updatedAt: updated !== null && Number.isInteger(updated) && updated > 0 ? updated : null,
  };
};

/** `/simple/token_price/solana`: only the mints asked, each as a MarketPoint or null (not listed). */
export const tokenPrices = (body: unknown, mints: readonly string[]): Record<string, MarketPoint | null> => {
  if (!isObj(body)) throw new UpstreamFailed('the token prices are not an object');
  return Object.fromEntries(mints.map((m) => [m, Object.hasOwn(body, m) ? point(body[m]) : null]));
};

/** `/simple/price?ids=solana`. */
export const coinPrice = (body: unknown, id: string): MarketPoint | null => {
  if (!isObj(body)) throw new UpstreamFailed('the coin price is not an object');
  return Object.hasOwn(body, id) ? point(body[id]) : null;
};

/** A `market_chart` answer: its `prices`, cut to CHART_POINTS evenly spaced, the last one kept. */
export const chart = (body: unknown): MarketChart | null => {
  if (!isObj(body) || !Array.isArray(body.prices)) throw new UpstreamFailed('the chart has no prices');
  const rows = body.prices
    .slice(0, 2_000)
    .filter((r): r is [number, number] => Array.isArray(r) && r.length === 2 && finite(r[0]) !== null && positive(r[1]) !== null)
    .sort((a, b) => a[0] - b[0]);
  if (rows.length < 2) return null;
  const n = Math.min(CHART_POINTS, rows.length);
  const picked = Array.from({ length: n }, (_, i) => rows[Math.round((i * (rows.length - 1)) / (n - 1))]!);
  return { points: picked.map((r) => r[1]), fromMs: picked[0]![0], toMs: picked[n - 1]![0] };
};

// ---- GeckoTerminal's on-chain answers (CoinGecko's `/onchain/...`), reduced to numbers ----

/** A GeckoTerminal number: a JSON number or a decimal string, finite and not negative; else null. */
export const gtNumber = (v: unknown): number | null => {
  if (typeof v === 'string' && v.length <= 512 && /^\d+(\.\d+)?([eE][+-]?\d+)?$/.test(v)) v = Number(v);
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
};
const gtSigned = (v: unknown): number | null => {
  if (typeof v === 'string' && v.length <= 64 && /^-?\d+(\.\d+)?$/.test(v)) v = Number(v);
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
};
const pct = (v: number | null): number | null => (v !== null && v >= 0 && v <= 100 ? v : null);

export interface OnchainToken {
  priceUsd: number | null;
  fdvUsd: number | null;
  marketCapUsd: number | null;
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  /** The 24 h change of the deepest pool that prices this token as its base token. */
  change24hPct: number | null;
}

/** `/onchain/networks/solana/tokens/{mint}?include=top_pools`. */
export const onchainToken = (body: unknown, mint: string): OnchainToken => {
  if (!isObj(body) || !isObj(body.data) || !isObj(body.data.attributes)) throw new UpstreamFailed('the on-chain token is not an object');
  const a = body.data.attributes;
  const volume = isObj(a.volume_usd) ? gtNumber(a.volume_usd.h24) : null;
  let change: number | null = null;
  let deepest = -1;
  for (const pool of Array.isArray(body.included) ? body.included.slice(0, 20) : []) {
    if (!isObj(pool) || pool.type !== 'pool' || !isObj(pool.attributes) || !isObj(pool.relationships)) continue;
    const base = isObj(pool.relationships.base_token) && isObj(pool.relationships.base_token.data) ? pool.relationships.base_token.data.id : null;
    if (base !== `solana_${mint}`) continue;
    const reserve = gtNumber(pool.attributes.reserve_in_usd) ?? 0;
    const c = isObj(pool.attributes.price_change_percentage) ? gtSigned(pool.attributes.price_change_percentage.h24) : null;
    if (c !== null && c >= -100 && c <= 100_000 && reserve > deepest) {
      deepest = reserve;
      change = c;
    }
  }
  const price = gtNumber(a.price_usd);
  return {
    priceUsd: price !== null && price > 0 ? price : null,
    fdvUsd: gtNumber(a.fdv_usd) || null,
    marketCapUsd: gtNumber(a.market_cap_usd) || null,
    liquidityUsd: gtNumber(a.total_reserve_in_usd),
    volume24hUsd: volume,
    change24hPct: change,
  };
};

export interface OnchainInfo {
  holders: number | null;
  top10Pct: number | null;
  score: number | null;
}

/** `/onchain/networks/solana/tokens/{mint}/info`: its holders' count and distribution, its GT score. */
export const onchainInfo = (body: unknown): OnchainInfo => {
  if (!isObj(body) || !isObj(body.data) || !isObj(body.data.attributes)) throw new UpstreamFailed('the on-chain info is not an object');
  const a = body.data.attributes;
  const h = isObj(a.holders) ? a.holders : {};
  const count = gtNumber(h.count);
  const dist = isObj(h.distribution_percentage) ? h.distribution_percentage : {};
  return {
    holders: count !== null && Number.isInteger(count) && count > 0 ? count : null,
    top10Pct: pct(gtNumber(dist.top_10)),
    score: pct(gtNumber(a.gt_score)),
  };
};

/** `/onchain/networks/solana/tokens/{mint}/top_holders` (Analyst plan): the share of the ten largest, percent. */
export const topHoldersPct = (body: unknown): number | null => {
  if (!isObj(body) || !isObj(body.data) || !isObj(body.data.attributes) || !Array.isArray(body.data.attributes.holders)) throw new UpstreamFailed('the top holders are not a list');
  const shares = body.data.attributes.holders.slice(0, TOP_HOLDERS).map((h) => (isObj(h) ? pct(gtNumber(h.percentage)) : null));
  if (!shares.length || shares.some((x) => x === null)) return null;
  return pct(Math.round((shares as number[]).reduce((t, x) => t + x, 0) * 100) / 100);
};

/** The card's numbers: CoinGecko's aggregated price, change and market cap first, the on-chain ones for a long-tail token. */
export const mergeContext = (point: MarketPoint | null, token: OnchainToken | null, info: OnchainInfo | null, top10: number | null): MarketContext | null => {
  if (!point && !token) return null;
  const priceUsd = point?.usd ?? token?.priceUsd ?? null;
  return {
    priceUsd,
    priceSource: point ? 'aggregated' : priceUsd !== null ? 'onchain' : null,
    change24hPct: point?.change24hPct ?? token?.change24hPct ?? null,
    marketCapUsd: point?.marketCapUsd ?? token?.marketCapUsd ?? null,
    fdvUsd: token?.fdvUsd ?? null,
    liquidityUsd: token?.liquidityUsd ?? null,
    volume24hUsd: token?.volume24hUsd ?? null,
    holders: info?.holders ?? null,
    top10Pct: top10 ?? info?.top10Pct ?? null,
    score: info?.score ?? null,
  };
};

// ---- the provider ----

/** What a request needs besides the settings: replaced in tests. */
export interface MarketDeps {
  fetch: typeof fetch;
  now: () => number;
  /** One call to CoinGecko, counted by the Durable Object. */
  take: () => Promise<MarketTake>;
  block: (until: number) => Promise<void>;
  /**
   * CoinGecko answered 401 or 403 to the key `keyId` (keyIdOf): the Durable Object rejects it if it
   * still holds it; how long, in seconds, 0 when the key was changed meanwhile.
   */
  rejectKey: (keyId: string) => Promise<number>;
  /** How long the key stays rejected, 0 when it is not (read only). */
  keyRejectedForSecs: () => Promise<number>;
  cache: BoundedCache<unknown>;
}

const isolateCache = new BoundedCache<unknown>(ISOLATE_CACHE_BYTES);

export const defaultDeps = (env: CoingeckoEnv): MarketDeps => {
  const budget = () => {
    if (!env.COINGECKO_BUDGET) throw new CoingeckoConfigError('COINGECKO_BUDGET is not bound');
    return env.COINGECKO_BUDGET.get(env.COINGECKO_BUDGET.idFromName('coingecko'));
  };
  return {
    fetch: (input, init) => fetch(input, init),
    now: () => Date.now(),
    take: () => budget().take() as Promise<MarketTake>,
    block: (until) => budget().block(until) as Promise<void>,
    rejectKey: (keyId) => budget().rejectKey(keyId) as Promise<number>,
    keyRejectedForSecs: () => budget().keyRejectedForSecs() as Promise<number>,
    cache: isolateCache,
  };
};

const KEY_STATE = 'k:rejectedForSecs';

const keep = (deps: MarketDeps, key: string, value: unknown, ttlMs: number): void =>
  deps.cache.set(key, value, utf8Bytes(JSON.stringify(value) ?? 'null') + key.length, ttlMs, deps.now());

/** The key's state as this isolate last read it, for a minute at most and never past a rejection's end. */
const keepKeyState = (deps: MarketDeps, rejectedForSecs: number): void =>
  keep(deps, KEY_STATE, rejectedForSecs, rejectedForSecs > 0 ? Math.min(rejectedForSecs * 1000, KEY_STATE_TTL_MS) : KEY_STATE_TTL_MS);

/**
 * One call to CoinGecko through the budget: the parsed body, null on a 404, or a throw. `side`: a
 * side call of the card made right after the same key was served (the token's own call), so a 401 or
 * 403 to it says the plan lacks that endpoint (`top_holders` is the Analyst plan's), not that the key
 * is rejected: it leaves those numbers out and every other market element served.
 */
const upstream = async (cfg: CoingeckoConfig, deps: MarketDeps, path: string, side = false): Promise<unknown> => {
  const taken = await deps.take();
  if (!taken.ok) throw new MarketUnavailable(taken.retryAfterSecs);
  let res: Response;
  try {
    res = await deps.fetch(`${COINGECKO_BASE_URL}${path}`, {
      headers: { accept: 'application/json', 'x-cg-pro-api-key': cfg.apiKey },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'manual',
    });
  } catch {
    await deps.block(deps.now() + BACKOFF_MS);
    throw new UpstreamFailed('unreachable');
  }
  if (res.status === 404) return null;
  if ((res.status === 401 || res.status === 403) && side) throw new UpstreamFailed(`HTTP ${res.status} (not in the plan)`);
  if (res.status === 401 || res.status === 403) {
    // the key is rejected (the plan ended, the key was revoked): nobody calls until the end of the UTC day
    // named by its id, so an answer to a key changed meanwhile never rejects the new one
    const secs = await deps.rejectKey(await keyIdOf(cfg.apiKey));
    if (secs > 0) keepKeyState(deps, secs);
    // only fixed text and an HTTP status: the key is never logged
    console.error(
      secs > 0
        ? `coingecko: key rejected (HTTP ${res.status}), market data off until 00:00 UTC or a new key`
        : `coingecko: key rejected (HTTP ${res.status}), a key the Worker no longer holds`,
    );
    throw new MarketUnavailable(secs > 0 ? secs : BACKOFF_MS / 1000);
  }
  if (res.status !== 200) {
    await deps.block(deps.now() + BACKOFF_MS);
    throw new UpstreamFailed(`HTTP ${res.status}`);
  }
  if (Number(res.headers.get('content-length')) > MAX_BODY_BYTES) throw new UpstreamFailed('too large');
  const bytes = await res.arrayBuffer();
  if (bytes.byteLength > MAX_BODY_BYTES) throw new UpstreamFailed('too large');
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new UpstreamFailed('not JSON');
  }
};

// precision=full (no extra credit): by default CoinGecko rounds a price to a number of decimals, so a
// token near 1e-7 would come back with one or two digits and the page's price hint would misread it
const PRICE_QUERY = 'vs_currencies=usd&precision=full&include_market_cap=true&include_24hr_change=true&include_last_updated_at=true';

/** Served per mint from the cache; the mints it lacks in at most two calls (wrapped SOL is read as the coin). */
const prices = async (cfg: CoingeckoConfig, deps: MarketDeps, mints: readonly string[]): Promise<Record<string, MarketPoint | null>> => {
  const out: Record<string, MarketPoint | null> = {};
  const missing: string[] = [];
  for (const m of mints) {
    const hit = deps.cache.get(`p:${m}`, deps.now());
    if (hit !== undefined) out[m] = hit as MarketPoint | null;
    else missing.push(m);
  }
  const tokens = missing.filter((m) => m !== WSOL).sort();
  if (tokens.length) {
    const body = await upstream(cfg, deps, `/simple/token_price/solana?contract_addresses=${tokens.join(',')}&${PRICE_QUERY}`);
    const got = body === null ? Object.fromEntries(tokens.map((m) => [m, null])) : tokenPrices(body, tokens);
    for (const m of tokens) {
      out[m] = got[m] ?? null;
      keep(deps, `p:${m}`, out[m], PRICE_TTL_MS);
    }
  }
  if (missing.includes(WSOL)) {
    const body = await upstream(cfg, deps, `/simple/price?ids=solana&${PRICE_QUERY}`);
    out[WSOL] = body === null ? null : coinPrice(body, 'solana');
    keep(deps, `p:${WSOL}`, out[WSOL], PRICE_TTL_MS);
  }
  return Object.fromEntries(mints.map((m) => [m, out[m] ?? null]));
};

const chartOf = async (cfg: CoingeckoConfig, deps: MarketDeps, mint: string): Promise<MarketChart | null> => {
  const hit = deps.cache.get(`c:${mint}`, deps.now());
  if (hit !== undefined) return hit as MarketChart | null;
  const path = mint === WSOL ? '/coins/solana/market_chart?vs_currency=usd&days=1' : `/coins/solana/contract/${mint}/market_chart?vs_currency=usd&days=1`;
  const body = await upstream(cfg, deps, path);
  const out = body === null ? null : chart(body);
  keep(deps, `c:${mint}`, out, CHART_TTL_MS);
  return out;
};

/** A side call of the card (info, top holders): a failure leaves its numbers out (a partial card); unavailable stops it all. */
const optional = async <T>(run: () => Promise<T>): Promise<T | null> => {
  try {
    return await run();
  } catch (e) {
    if (e instanceof UpstreamFailed) return null;
    throw e;
  }
};

const contextOf = async (cfg: CoingeckoConfig, deps: MarketDeps, mint: string): Promise<MarketContext | null> => {
  const hit = deps.cache.get(`x:${mint}`, deps.now());
  if (hit !== undefined) return hit as MarketContext | null;
  const base = `/onchain/networks/solana/tokens/${mint}`;
  const tokenBody = await upstream(cfg, deps, `${base}?include=top_pools`);
  const token = tokenBody === null ? null : onchainToken(tokenBody, mint);
  // GeckoTerminal does not list it: no pool, nothing to show
  if (!token) {
    keep(deps, `x:${mint}`, null, CONTEXT_TTL_MS);
    return null;
  }
  const [point, info, top10] = await Promise.all([
    optional(async () => (await prices(cfg, deps, [mint]))[mint] ?? null),
    optional(async () => {
      const b = await upstream(cfg, deps, `${base}/info`, true);
      return b === null ? null : onchainInfo(b);
    }),
    optional(async () => {
      const b = await upstream(cfg, deps, `${base}/top_holders?holders=${TOP_HOLDERS}`, true);
      return b === null ? null : topHoldersPct(b);
    }),
  ]);
  const out = mergeContext(point, token, info, top10);
  keep(deps, `x:${mint}`, out, CONTEXT_TTL_MS);
  return out;
};

/** Every feature while the key is not rejected (read from the Durable Object, kept a minute per isolate), none after. */
const features = async (deps: MarketDeps): Promise<readonly MarketFeature[]> => {
  let secs = deps.cache.get(KEY_STATE, deps.now()) as number | undefined;
  if (secs === undefined) {
    secs = await deps.keyRejectedForSecs();
    keepKeyState(deps, secs);
  }
  return secs > 0 ? [] : MARKET_FEATURES;
};

/** CoinGecko as the routes' provider, for settings already read and found on. */
export const coingeckoProvider = (cfg: CoingeckoConfig, deps: MarketDeps): MarketProvider => ({
  features: () => features(deps),
  prices: (mints) => prices(cfg, deps, mints),
  chart: (mint) => chartOf(cfg, deps, mint),
  context: (mint) => contextOf(cfg, deps, mint),
  keyRejected: async () => (await features(deps)).length === 0,
});
