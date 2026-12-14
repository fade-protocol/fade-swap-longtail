// `GET /v1/config`: the settings in force on this Worker's network, for the app (presentation and
// UX only, @swapback/app-config). Public and read only: it reads the AppConfig Durable Object, never
// an RPC, Jupiter or CoinGecko, and answers only the registry's keys, never who changed them or why.
//
//   { "schema": 1, "network": "mainnet", "version": 7, "updatedAt": "<ISO>", "values": { "defaultShare": "100" } }
//
// - If the Durable Object does not answer (an error, or not within SNAPSHOT_TIMEOUT_MS), the answer
//   is still a 200: the compiled defaults at `version` 0, cached for a short while only. The app
//   never waits on its settings.
// - Cached: `Cache-Control: public, max-age=60, s-maxage=60, stale-while-revalidate=600` and an
//   ETag (`"v<version>-<body hash>"`, so a deploy that adds a key changes it too) that a matching
//   `If-None-Match` answers with a 304; server side, one body is kept per isolate for MEMO_TTL_MS and
//   in the colo's cache (`caches.default`) for EDGE_TTL_SECS. A change reaches every app within
//   about two minutes.
// - Rate limited by IP_LIMIT before anything else, as every /v1/* route.
// - CORS on devnet only (NETWORK "devnet"): the devnet demo (swap-devnet.fade.finance) is another
//   origin, allowed when listed in ALLOWED_ORIGINS. Mainnet's app is on this Worker's own origin
//   (swap.fade.finance): no CORS header there.
// - The Worker never reads its own settings for a quote, a build or the RPC proxy.
import { APP_CONFIG_SCHEMA, appConfigDefaults, parseAppConfigValues, type AppConfigDocument } from '@swapback/app-config';
import type { Env } from '../config';
import { configNetwork } from './durableObject';
import { sha256Hex } from './sha256';
import type { Snapshot } from './store';

export const CONFIG_PATH = '/v1/config';
export const MEMO_TTL_MS = 30_000;
export const EDGE_TTL_SECS = 60;
/** The fallback (defaults, version 0) is kept this long in the isolate, and cached this long by clients. */
export const FALLBACK_TTL_MS = 5_000;
export const FALLBACK_MAX_AGE_SECS = 10;
export const SNAPSHOT_TIMEOUT_MS = 1_000;
const IP_LIMIT_RETRY_SECS = 60;
export const CACHE_CONTROL = `public, max-age=60, s-maxage=${EDGE_TTL_SECS}, stale-while-revalidate=600`;
const FALLBACK_CACHE_CONTROL = `public, max-age=${FALLBACK_MAX_AGE_SECS}`;

const BASE_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'x-content-type-options': 'nosniff',
};

/** One kept answer: its body, its ETag, whether it is the fallback, and when it was made. */
export type ConfigMemo = { body: string; etag: string; fallback: boolean; atMs: number } | null;

export interface ConfigDeps {
  snapshot: () => Promise<Snapshot>;
  /** The colo's cache (`caches.default`), or null (tests, or no cache). */
  edge: Cache | null;
  nowMs: number;
  memo: { current: ConfigMemo };
}

/** This isolate's kept answer (the entry point passes it; tests pass their own). */
export const isolateConfigMemo: { current: ConfigMemo } = { current: null };

/** The document for `snapshot`, each value parsed again against the registry. */
export const configDocument = (network: 'devnet' | 'mainnet', snapshot: Snapshot | null): AppConfigDocument => ({
  schema: APP_CONFIG_SCHEMA,
  network,
  version: snapshot?.version ?? 0,
  updatedAt: snapshot?.updatedAt ?? null,
  values: snapshot ? parseAppConfigValues(snapshot.values) : appConfigDefaults(),
});

export const etagOf = (doc: AppConfigDocument, body: string): string => `"v${doc.version}-${sha256Hex(body).slice(0, 16)}"`;

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error('failed'));
      },
    );
  });

/** The CORS headers for this request: devnet only, an origin of ALLOWED_ORIGINS only. */
const corsHeaders = (request: Request, env: Env): Record<string, string> => {
  if (configNetwork(env) !== 'devnet') return {};
  const origin = request.headers.get('origin');
  const allowed = env.ALLOWED_ORIGINS.split(',').map((s) => s.trim());
  if (origin && allowed.includes(origin)) return { 'access-control-allow-origin': origin, vary: 'Origin' };
  return { vary: 'Origin' };
};

/** The edge cache's key: one per host, never a caller's header. */
const edgeKey = (request: Request): Request => new Request(new URL(CONFIG_PATH, request.url).toString(), { method: 'GET' });

const fresh = async (request: Request, network: 'devnet' | 'mainnet', deps: ConfigDeps): Promise<NonNullable<ConfigMemo>> => {
  const m = deps.memo.current;
  if (m && deps.nowMs >= m.atMs && deps.nowMs - m.atMs < (m.fallback ? FALLBACK_TTL_MS : MEMO_TTL_MS)) return m;
  if (deps.edge) {
    try {
      const hit = await deps.edge.match(edgeKey(request));
      const etag = hit?.headers.get('etag');
      if (hit && etag) {
        const kept = { body: await hit.text(), etag, fallback: false, atMs: deps.nowMs };
        deps.memo.current = kept;
        return kept;
      }
    } catch {
      // the cache is a shortcut only: the Durable Object answers
    }
  }
  let snapshot: Snapshot | null = null;
  try {
    snapshot = await withTimeout(deps.snapshot(), SNAPSHOT_TIMEOUT_MS);
  } catch {
    console.warn('config: the store did not answer, serving the defaults');
  }
  const doc = configDocument(network, snapshot);
  const body = JSON.stringify(doc);
  const kept = { body, etag: etagOf(doc, body), fallback: snapshot === null, atMs: deps.nowMs };
  deps.memo.current = kept;
  if (!kept.fallback && deps.edge) {
    try {
      await deps.edge.put(edgeKey(request), new Response(body, { headers: { ...BASE_HEADERS, etag: kept.etag, 'cache-control': `public, max-age=${EDGE_TTL_SECS}` } }));
    } catch {
      // not cached: the next isolate reads the Durable Object again
    }
  }
  return kept;
};

/** `GET /v1/config`. `ip` is the caller's key (handler.ts `ipKey`). */
export const handleConfig = async (request: Request, env: Env, ip: string, deps: ConfigDeps): Promise<Response> => {
  const cors = corsHeaders(request, env);
  const json = (status: number, body: string | null, extra: Record<string, string> = {}) => new Response(body, { status, headers: { ...BASE_HEADERS, ...cors, ...extra } });
  const network = configNetwork(env);
  if (!network) return json(503, '{"error":"misconfigured"}', { 'cache-control': 'no-store' });
  if (request.method === 'OPTIONS' && network === 'devnet') {
    return new Response(null, { status: 204, headers: { ...cors, 'access-control-allow-methods': 'GET', 'access-control-max-age': '600' } });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') return json(405, '{"error":"method_not_allowed"}', { allow: 'GET', 'cache-control': 'no-store' });
  try {
    const { success } = await env.IP_LIMIT.limit({ key: ip });
    if (!success) return json(429, '{"error":"rate_limited"}', { 'retry-after': String(IP_LIMIT_RETRY_SECS), 'cache-control': 'no-store' });
    const m = await fresh(request, network, deps);
    const cache = { etag: m.etag, 'cache-control': m.fallback ? FALLBACK_CACHE_CONTROL : CACHE_CONTROL };
    if (request.headers.get('if-none-match') === m.etag) return json(304, null, cache);
    return json(200, request.method === 'HEAD' ? null : m.body, cache);
  } catch {
    console.error('config: failed');
    return json(200, JSON.stringify(configDocument(network, null)), { 'cache-control': FALLBACK_CACHE_CONTROL });
  }
};
