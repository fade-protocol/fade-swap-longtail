// The request handler of Fade Swap's Jupiter proxy (docs/architecture.md §2): tokens, prices, quote and build, with the
// Jupiter key held here, one global budget, per-IP limits, a sign token and a kill switch. It holds
// no Solana key, signs nothing and sends nothing: the buyer's wallet and the page's ephemeral swap
// authority (Jupiter's `taker`) sign the one transaction the browser composes and checks. A build
// may name where the output goes (`destinationTokenAccount`) and who pays Jupiter's account rent
// (`payer`), each validated as an address; the browser's verifier pins them. Every routed answer
// carries a Server-Timing header: the per-IP limit's time and the Gate's (the global budget and,
// when it called one, Jupiter), durations only, and whether Jupiter was called for it, the Gate
// refused it itself, or its cache answered (`serverTiming`).
import { BoundedCache, utf8Bytes } from './cache';
import { ConfigError, readConfig, type Config, type Env } from './config';
import type { GateAnswer, GateCall } from './gateCore';
import * as clean from './sanitize';
import { withExtensions, type MintReadContext } from './mintExtensions';
import { checkSignToken, issueSignToken, usableSecret, type SignClaims, type SignStage } from './signToken';
import {
  BadRequest,
  MAX_MINTS_PRICE,
  address,
  integer,
  mintList,
  oneOf,
  readQuery,
  searchQuery,
  swapParams,
  type SwapParams,
} from './validate';


const SECURITY_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

/** What one isolate keeps between requests: the answers it served, so cache hits never reach the Durable Object. */
export interface Isolate {
  cache: BoundedCache<unknown>;
}

export const ISOLATE_CACHE_BYTES = 8 * 1024 * 1024;
const isolate: Isolate = { cache: new BoundedCache(ISOLATE_CACHE_BYTES) };

/**
 * What the Gate's answer was: a Jupiter call made for this request (whatever Jupiter answered, its
 * 429 included), the Gate's own refusal with Jupiter not called (its per-IP window, its budget, or
 * the block after a Jupiter 429), no answer from the Gate at all, or its cache (or a call in flight
 * for another request).
 */
type GateOutcome = 'jupiter' | 'refused' | 'failed' | 'cached';
/** The outcome a request's header names when it made more than one Gate call: the first here. */
const OUTCOME_ORDER: readonly GateOutcome[] = ['jupiter', 'refused', 'failed', 'cached'];

/** Where a call's time went: the per-IP limit, and the Gate's calls (Jupiter's among them). */
interface Timing {
  ipMs: number;
  gateMs: number;
  gateCalls: number;
  /** What the Gate's answers were (`OUTCOME_ORDER`); null when it was not called. */
  gate: GateOutcome | null;
}

interface Ctx {
  cfg: Config;
  env: Env;
  ip: string;
  cors: Record<string, string>;
  nowMs: number;
  nowSecs: number;
  isolate: Isolate;
  timing: Timing;
}

/**
 * The Server-Timing header of a routed answer: durations, and whether Jupiter was called for it
 * ("jupiter"), the Gate refused it without calling Jupiter ("refused": Fade Swap's own limits, never
 * Jupiter's plan), the Gate gave no answer ("failed"), or its cache answered ("cached"); nothing else.
 */
export const serverTiming = (t: Timing): string =>
  [`ip;dur=${t.ipMs}`, t.gate === null ? 'gate;desc="not called"' : `gate;dur=${t.gateMs};desc="${t.gate}"`].join(', ');

const json = (ctx: Pick<Ctx, 'cors'>, status: number, body: unknown, extra: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { ...SECURITY_HEADERS, ...ctx.cors, ...extra } });

/**
 * The per-IP key: an IPv4 address as is, an IPv6 address cut to its /56, the usual allocation of
 * one subscriber (a /64 is one of their 256 networks and costs an attacker nothing to change).
 */
export const ipKey = (raw: string | null): string => {
  if (!raw) return 'unknown';
  if (!raw.includes(':')) return /^[\d.]{7,15}$/.test(raw) ? raw : 'unknown';
  const [head, tail] = raw.toLowerCase().split('::', 2) as [string, string | undefined];
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  if (groups.length < 4 || !groups.slice(0, 4).every((g) => /^[0-9a-f]{1,4}$/.test(g))) return 'unknown';
  const g = groups.slice(0, 4).map((x) => x.padStart(4, '0'));
  g[3] = `${g[3]!.slice(0, 2)}00`;
  return g.map((x) => x.replace(/^0+(?=.)/, '')).join(':') + '::/56';
};

const gate = async (ctx: Ctx, call: GateCall): Promise<GateAnswer> => {
  const start = Date.now();
  let outcome: GateOutcome = 'failed';
  try {
    const a = (await ctx.env.GATE.get(ctx.env.GATE.idFromName('global')).call(call)) as GateAnswer;
    outcome = a.called ? 'jupiter' : a.cached ? 'cached' : 'refused';
    return a;
  } finally {
    ctx.timing.gateMs += Date.now() - start;
    ctx.timing.gateCalls += 1;
    const t = ctx.timing;
    if (t.gate === null || OUTCOME_ORDER.indexOf(outcome) < OUTCOME_ORDER.indexOf(t.gate)) t.gate = outcome;
  }
};

/** The gate's answer when it is not a 200 from Jupiter. */
const failure = (ctx: Ctx, a: GateAnswer, paused?: boolean): Response => {
  const extra = paused === undefined ? {} : { paused };
  if (a.status === 429) return json(ctx, 429, { error: JSON.parse(a.body).error, ...extra }, { 'retry-after': String(a.retryAfterSecs ?? 1) });
  if (a.status === 422) {
    let upstream = '';
    try {
      const e = JSON.parse(a.body) as { error?: unknown };
      upstream = typeof e.error === 'string' ? e.error : '';
    } catch {
      // not JSON: treated as a refusal without a reason
    }
    return json(ctx, 422, { error: /no route/i.test(upstream) ? 'no_route' : 'upstream_refused', ...extra });
  }
  return json(ctx, 502, { error: 'upstream_failed', ...extra });
};

const parse = (a: GateAnswer): unknown => {
  try {
    return JSON.parse(a.body);
  } catch {
    throw new clean.UpstreamRefused('the answer is not JSON');
  }
};

const qs = (p: Record<string, string | number | bigint>): string =>
  Object.entries(p)
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join('&');

const claims = (s: SwapParams, ip: string, stage: SignStage, taker = ''): SignClaims => ({
  stage,
  taker,
  inputMint: s.inputMint,
  outputMint: s.outputMint,
  amount: s.amount,
  slippageBps: s.slippageBps,
  caller: ip,
});

/**
 * A shared read: from this isolate's cache, else through the Durable Object, reshaped, then kept
 * here for `ttlMs`. Returns the reshaped answer, or the failure to send.
 */
const shared = async <T>(ctx: Ctx, path: string, ttlMs: number, shape: (body: unknown) => T, paused?: boolean): Promise<T | Response> => {
  const hit = ctx.isolate.cache.get(path, ctx.nowMs);
  if (hit !== undefined) return hit as T;
  const a = await gate(ctx, { kind: 'refresh', ip: ctx.ip, path, cacheTtlMs: ttlMs });
  if (a.status !== 200) return failure(ctx, a, paused);
  const out = shape(parse(a));
  ctx.isolate.cache.set(path, out, utf8Bytes(JSON.stringify(out)) + path.length, ttlMs, ctx.nowMs);
  return out;
};

/**
 * The token list's Token-2022 mints read for their extensions (mintExtensions.ts), display only:
 * kept as long as the list, counted against the RPC proxy's caps as one read.
 */
const mintRead = (ctx: Ctx): MintReadContext => ({
  env: ctx.env,
  cache: ctx.isolate.cache,
  nowMs: ctx.nowMs,
  ttlMs: ctx.cfg.tokenCacheTtlMs,
  take: async () => {
    const ns = ctx.env.RPC_BUDGET;
    if (!ns) return false;
    const r = await ns.get(ns.idFromName('rpc')).take('read');
    return r.ok;
  },
});

const tokensSearch = async (ctx: Ctx, url: URL): Promise<Response> => {
  const query = searchQuery(readQuery(url, ['query']));
  const t = await shared(ctx, `/tokens/v2/search?${qs({ query })}`, ctx.cfg.tokenCacheTtlMs, clean.tokens);
  return t instanceof Response ? t : json(ctx, 200, { tokens: await withExtensions(mintRead(ctx), t) });
};

const TOP_CATEGORIES = ['toporganicscore', 'toptraded', 'toptrending'] as const;
const TOP_INTERVALS = ['5m', '1h', '6h', '24h'] as const;

const tokensTop = async (ctx: Ctx, url: URL): Promise<Response> => {
  const p = readQuery(url, ['category', 'interval', 'limit']);
  const category = oneOf(p, 'category', TOP_CATEGORIES, 'toporganicscore');
  const interval = oneOf(p, 'interval', TOP_INTERVALS, '24h');
  const limit = integer(p, 'limit', 1n, 100n, 50n);
  const t = await shared(ctx, `/tokens/v2/${category}/${interval}?${qs({ limit })}`, ctx.cfg.tokenCacheTtlMs, clean.tokens);
  return t instanceof Response ? t : json(ctx, 200, { tokens: await withExtensions(mintRead(ctx), t) });
};

const prices = async (ctx: Ctx, url: URL): Promise<Response> => {
  const ids = mintList(readQuery(url, ['ids']), 'ids', MAX_MINTS_PRICE).sort();
  const p = await shared(ctx, `/price/v3?${qs({ ids: ids.join(',') })}`, ctx.cfg.cacheTtlMs, (b) => clean.prices(b, ids));
  return p instanceof Response ? p : json(ctx, 200, { prices: p });
};

const SWAP_PARAMS = ['inputMint', 'outputMint', 'amount', 'slippageBps', 'maxAccounts', 'signToken', 'taker'] as const;

const validToken = async (ctx: Ctx, token: string | undefined, c: SignClaims): Promise<boolean> =>
  token !== undefined && usableSecret(ctx.env.SIGN_TOKEN_SECRET) && checkSignToken(ctx.env.SIGN_TOKEN_SECRET, token, c, ctx.nowSecs, ctx.cfg.signTokenTtlSecs);

/**
 * Venues every quote and build excludes, fixed here and never taken from a caller. The swap runs
 * under an ephemeral authority the browser makes per swap (docs/architecture.md §5), so:
 * - PumpSwap and Pump.fun (their `UserVolumeAccumulator`) and Manifest (its seat and market growth)
 *   open an account for their user that nobody can close afterwards: each swap would leave the
 *   buyer's SOL behind;
 * - order books (Phoenix, OpenBook V2, and Manifest again) fill whole lots and leave part of the
 *   input with the authority, an amount that moves with the book between the simulation and the
 *   landing: the authority's closes and sweep, fixed at signing, would then fail.
 * - Bonkswap names the Associated Token Account program in its swap instruction (checked on
 *   Jupiter's swap-instructions for SOL to BONK, 9 December 2026), which the browser's route check
 *   refuses in any route (`NEVER_IN_ROUTE`, engine/live/jupiterPrograms.ts): every quote through it
 *   ended on "Fade Swap could not check this route", so Jupiter is not offered it.
 * Jupiter's labels.
 */
export const EXCLUDED_DEXES = ['Pump.fun Amm', 'Pump.fun', 'Manifest', 'Phoenix', 'OpenBook V2', 'Bonkswap'] as const;

const quotePath = (s: SwapParams): string =>
  `/swap/v1/quote?${qs({
    inputMint: s.inputMint,
    outputMint: s.outputMint,
    amount: s.amount,
    slippageBps: s.slippageBps,
    maxAccounts: s.maxAccounts,
    swapMode: 'ExactIn',
    restrictIntermediateTokens: 'true',
    excludeDexes: EXCLUDED_DEXES.join(','),
  })}`;

/**
 * Two kinds of quote, both carrying the kill switch:
 * - a refresh, cached 10 s and shared, with a quote-stage sign token;
 * - with that token and the taker, the fresh quote taken right before a signature, from the sign
 *   budget (K per caller), with a build-stage token bound to the taker.
 */
const quote = async (ctx: Ctx, url: URL): Promise<Response> => {
  const p = readQuery(url, SWAP_PARAMS);
  if (ctx.cfg.paused) return json(ctx, 200, { paused: true });
  const s = swapParams(p, ctx.cfg.maxSlippageBps);
  const secret = ctx.env.SIGN_TOKEN_SECRET;
  const answer = async (q: clean.QuoteOut, stage: SignStage, taker: string): Promise<Response> => {
    const signToken = usableSecret(secret) ? await issueSignToken(secret, claims(s, ctx.ip, stage, taker), ctx.nowSecs) : null;
    return json(ctx, 200, {
      paused: false,
      quote: q,
      signToken,
      signTokenStage: signToken ? stage : null,
      signTokenExpiresAt: signToken ? ctx.nowSecs + ctx.cfg.signTokenTtlSecs : null,
    });
  };
  if (p.signToken === undefined) {
    if (p.taker !== undefined) address(p, 'taker');
    const q = await shared(ctx, quotePath(s), ctx.cfg.cacheTtlMs, (b) => clean.quote(b, s), false);
    return q instanceof Response ? q : answer(q, 'quote', '');
  }
  const taker = address(p, 'taker');
  if (!(await validToken(ctx, p.signToken, claims(s, ctx.ip, 'quote')))) return json(ctx, 403, { error: 'sign_token_invalid', paused: false });
  const a = await gate(ctx, { kind: 'sign', ip: ctx.ip, path: quotePath(s), cacheTtlMs: 0 });
  if (a.status !== 200) return failure(ctx, a, false);
  const q = clean.quote(parse(a), s);
  // Only a quote that reached Jupiter for this caller opens a build.
  return answer(q, a.cached ? 'quote' : 'build', a.cached ? '' : taker);
};

/** Jupiter's raw instructions for one swap (`/swap/v2/build`), with a build-stage token only. */
const build = async (ctx: Ctx, url: URL): Promise<Response> => {
  const p = readQuery(url, [...SWAP_PARAMS, 'transactionVersion', 'destinationTokenAccount', 'payer']);
  if (ctx.cfg.paused) return json(ctx, 503, { error: 'paused', paused: true });
  if (!usableSecret(ctx.env.SIGN_TOKEN_SECRET)) return json(ctx, 503, { error: 'build_disabled', paused: false });
  const s = swapParams(p, ctx.cfg.maxSlippageBps);
  const taker = address(p, 'taker');
  const transactionVersion = Number(oneOf(p, 'transactionVersion', ['0', '1'] as const)) as 0 | 1;
  // where the output goes, and who pays Jupiter's account rent: optional, each a Solana address;
  // the browser's verifier pins the destination to the buyer's own account
  const destinationTokenAccount = p.destinationTokenAccount === undefined ? undefined : address(p, 'destinationTokenAccount');
  const payer = p.payer === undefined ? undefined : address(p, 'payer');
  if (!(await validToken(ctx, p.signToken, claims(s, ctx.ip, 'build', taker)))) return json(ctx, 403, { error: 'sign_token_invalid', paused: false });
  // Only these parameters reach Jupiter: no fee, tip or other parameter can be asked for.
  const path = `/swap/v2/build?${qs({
    inputMint: s.inputMint,
    outputMint: s.outputMint,
    amount: s.amount,
    slippageBps: s.slippageBps,
    maxAccounts: s.maxAccounts,
    taker,
    transactionVersion,
    wrapAndUnwrapSol: 'true',
    excludeDexes: EXCLUDED_DEXES.join(','),
    ...(destinationTokenAccount ? { destinationTokenAccount } : {}),
    ...(payer ? { payer } : {}),
  })}`;
  const a = await gate(ctx, { kind: 'sign', ip: ctx.ip, path, cacheTtlMs: 0 });
  if (a.status !== 200) return failure(ctx, a, false);
  return json(ctx, 200, { paused: false, build: clean.build(parse(a), { ...s, taker, transactionVersion }) });
};

const ROUTES: Record<string, (ctx: Ctx, url: URL) => Promise<Response>> = {
  '/v1/tokens/search': tokensSearch,
  '/v1/tokens/top': tokensTop,
  '/v1/prices': prices,
  '/v1/quote': quote,
  '/v1/build': build,
};

/** Cloudflare's binding counts a 60 s period; its refusal says nothing finer. */
const IP_LIMIT_RETRY_SECS = 60;

export const handle = async (request: Request, env: Env, nowMs: number = Date.now(), iso: Isolate = isolate): Promise<Response> => {
  let cfg: Config;
  try {
    cfg = readConfig(env);
  } catch (e) {
    if (e instanceof ConfigError) console.error(`config: ${e.message}`);
    return json({ cors: {} }, 503, { error: 'misconfigured' });
  }
  const origin = request.headers.get('origin');
  let cors: Record<string, string> = {};
  if (origin !== null) {
    if (!cfg.allowedOrigins.has(origin)) return json({ cors: {} }, 403, { error: 'origin_not_allowed' }, { vary: 'Origin' });
    // timing-allow-origin: the page may read the Server-Timing durations (never more) of its own calls
    cors = { 'access-control-allow-origin': origin, vary: 'Origin', 'access-control-expose-headers': 'Retry-After', 'timing-allow-origin': origin };
  }
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { ...cors, 'access-control-allow-methods': 'GET', 'access-control-max-age': '600' } });
  }
  if (request.method !== 'GET') return json({ cors }, 405, { error: 'method_not_allowed' }, { allow: 'GET, OPTIONS' });
  const url = new URL(request.url);
  const route = ROUTES[url.pathname];
  if (!route) return json({ cors }, 404, { error: 'not_found' });
  const ctx: Ctx = { cfg, env, ip: ipKey(request.headers.get('cf-connecting-ip')), cors, nowMs, nowSecs: Math.floor(nowMs / 1000), isolate: iso, timing: { ipMs: 0, gateMs: 0, gateCalls: 0, gate: null } };
  const res = await routed(ctx, url, route);
  res.headers.set('server-timing', serverTiming(ctx.timing));
  return res;
};

const routed = async (ctx: Ctx, url: URL, route: (ctx: Ctx, url: URL) => Promise<Response>): Promise<Response> => {
  try {
    // Before anything that reaches the Durable Object: a refused caller never costs it a call.
    const ipStart = Date.now();
    const { success } = await ctx.env.IP_LIMIT.limit({ key: ctx.ip });
    ctx.timing.ipMs = Date.now() - ipStart;
    if (!success) return json(ctx, 429, { error: 'rate_limited' }, { 'retry-after': String(IP_LIMIT_RETRY_SECS) });
    return await route(ctx, url);
  } catch (e) {
    if (e instanceof BadRequest) return json(ctx, 400, { error: 'bad_request', detail: e.message });
    if (e instanceof clean.UpstreamTooLarge) {
      console.warn(`${url.pathname}: Jupiter answer too large: ${e.message}`);
      return json(ctx, 502, { error: 'route_too_large' });
    }
    if (e instanceof clean.UpstreamRefused) {
      console.warn(`${url.pathname}: Jupiter answer refused: ${e.message}`);
      return json(ctx, 502, { error: 'upstream_answer_refused' });
    }
    console.error(`${url.pathname}: ${e instanceof Error ? e.message : 'error'}`);
    return json(ctx, 500, { error: 'internal' });
  }
};
