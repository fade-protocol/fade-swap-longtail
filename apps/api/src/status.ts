// `GET /v1/status`: what is on, off or paused in this Worker, for Fade's admin to show (Fade admin
// `sources/swapback`). Read only: it calls no upstream, takes nothing from any budget and changes
// no setting; the kill switch stays the SWAP_PAUSED var. Public, like the rest of /v1/*, so it
// answers flags (with limits and counts on devnet only), never a value of a secret (the Jupiter key, the sign
// token's secret, the RPC upstream URL, the CoinGecko key), a caller's address, a path or a
// setting's error message: a secret is reported as set or not, never more.
//
// On mainnet the answer is booleans and modes only (founders, 6 December 2026, as Fade keeper's
// /v1/status does): each section's state, the kill switch, whether the Jupiter key and the sign
// token's secret are set, and whether Jupiter or CoinGecko is blocked after a 429; no budget, cap,
// window count, caller count or refusal count, which would show anyone the Jupiter sign budget's
// headroom (the budget that an actor with more than S/K /56 prefixes can crowd out until Turnstile
// is added, docs/architecture.md §2) and live traffic. The counts and limits are answered only when
// the var NETWORK is exactly "devnet"; any other value, or none, answers the flags (`detail`
// "flags"), so a Worker that names no network fails closed.
//
// The refusal counts are the Gate Durable Object's own (gateCore.ts GateStatus): the per-IP limits
// applied at the edge (IP_LIMIT, RPC_IP_LIMIT, COINGECKO_IP_LIMIT) and the RPC cap refusals are not
// counted, so `refusals.*.ip` is not the edge limiter's count.
//
// Each section stands on its own, so one bad setting or one Durable Object that does not answer
// leaves the others readable: `state` is "ok", "off" (deliberately off: no RPC upstream, CoinGecko
// disabled), "misconfigured" (a setting out of its bounds: the routes answer 503) or "unreachable"
// (its Durable Object did not answer). The per-IP binding runs first, and one answer is kept in the
// isolate for STATUS_TTL_MS, so polling it costs the Durable Objects at most one read each per
// isolate and period. No CORS header: the admin reads it server side, and no other page may.
import { readConfig, type Env } from './config';
import type { GateStatus } from './gateCore';
import { READ_SHARE_BPS, type RpcCounts, type RpcDay } from './rpcBudgetCore';
import { readRpcConfig } from './rpcConfig';
import { usableSecret } from './signToken';

export const STATUS_PATH = '/v1/status';
export const STATUS_TTL_MS = 5_000;
const IP_LIMIT_RETRY_SECS = 60;

const HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

type Unavailable = { state: 'misconfigured' | 'unreachable' };

export type SwapSection =
  | {
      state: 'ok';
      /** The kill switch, SWAP_PAUSED: quotes, builds, simulations and sends stop; reads go on. */
      paused: boolean;
      /** JUPITER_API_KEY is set (else the Worker calls Jupiter keyless). */
      jupiterKey: boolean;
      /** SIGN_TOKEN_SECRET is usable, so /v1/build answers (else "build_disabled"). */
      buildRoute: boolean;
    }
  | { state: 'misconfigured' };

export type JupiterSection = ({ state: 'ok' } & GateStatus) | Unavailable;

export type RpcSection =
  | {
      state: 'ok';
      minuteCap: number;
      dailyCap: number;
      /** Reads and simulations stop at this share of each cap; the rest is kept for sends. */
      readShareBps: number;
      perIpRpm: number;
      used: RpcCounts;
      /**
       * The calls forwarded per UTC day by kind, today first and the 7 days before (rpcBudgetCore.ts
       * `days`): Fade's admin shows them beside the other consumers of a shared endpoint. Devnet only,
       * like every count here; absent when its counter did not answer.
       */
      days?: RpcDay[];
    }
  /** off: RPC_UPSTREAM_URL is not set, /rpc answers "rpc_disabled". */
  | { state: 'off' }
  | Unavailable;

/** CoinGecko's section, made in coingecko/cg.ts (only the entry point reads that folder, through coingecko/routes.ts). */
export type MarketSection =
  | {
      state: 'ok';
      minuteCap: number;
      dailyCap: number;
      perIpRpm: number;
      used: { minute: number; day: number };
      blockedForSecs: number;
    }
  /** off: COINGECKO_ENABLED is "false", /v1/market/* answers "market_unavailable". */
  | { state: 'off' }
  /**
   * key_rejected: CoinGecko answered 401 or 403 to the key (the plan ended, the key was revoked).
   * No call to it until the next 00:00 UTC (`blockedForSecs`) or until another key is set; the
   * capabilities list nothing and the page shows no market data. Founders: renew the plan or turn it off.
   */
  | { state: 'key_rejected'; blockedForSecs: number }
  | Unavailable;

/** "counts": every limit and count (NETWORK "devnet"); "flags": booleans and modes only (any other). */
export type StatusDetail = 'counts' | 'flags';

/** Mainnet's sections: the same states, with booleans in place of limits and counts. */
export type JupiterFlags = { state: 'ok'; blocked: boolean } | Unavailable;
export type RpcFlags = { state: 'ok' } | { state: 'off' } | Unavailable;
export type MarketFlags = { state: 'ok'; blocked: boolean } | { state: 'off' } | { state: 'key_rejected' } | Unavailable;

export interface Status {
  service: 'swapback-api';
  detail: 'counts';
  /** When this answer was made (it may be served for up to STATUS_TTL_MS). */
  at: string;
  swap: SwapSection;
  jupiter: JupiterSection;
  rpc: RpcSection;
  market: MarketSection;
}

export interface FlagStatus {
  service: 'swapback-api';
  detail: 'flags';
  at: string;
  swap: SwapSection;
  jupiter: JupiterFlags;
  rpc: RpcFlags;
  market: MarketFlags;
}

/** Only NETWORK "devnet" answers counts: mainnet, a typo or no NETWORK answers flags. */
export const statusDetail = (env: Pick<Env, 'NETWORK'>): StatusDetail => (env.NETWORK === 'devnet' ? 'counts' : 'flags');

/**
 * Mainnet's answer, built field by field from the full one (never by deleting fields from it), so a
 * figure added to a section later stays out of it until it is named here.
 */
export const toFlags = (s: Status): FlagStatus => ({
  service: s.service,
  detail: 'flags',
  at: s.at,
  swap: s.swap.state === 'ok' ? { state: 'ok', paused: s.swap.paused, jupiterKey: s.swap.jupiterKey, buildRoute: s.swap.buildRoute } : { state: s.swap.state },
  jupiter: s.jupiter.state === 'ok' ? { state: 'ok', blocked: s.jupiter.blockedForSecs > 0 } : { state: s.jupiter.state },
  rpc: { state: s.rpc.state },
  market: s.market.state === 'ok' ? { state: 'ok', blocked: s.market.blockedForSecs > 0 } : { state: s.market.state },
});

/** The Durable Objects' read-only figures; `market` is absent once CoinGecko is removed. */
export interface StatusSources {
  gate: () => Promise<GateStatus>;
  rpc: () => Promise<RpcCounts>;
  /** The RPC counter's days (optional: a source without it answers no `days`). */
  rpcDays?: () => Promise<RpcDay[]>;
  market?: () => Promise<MarketSection>;
}

/** What one isolate keeps: its last answer, when it was made and at which detail. */
export interface StatusCache {
  body: string | null;
  atMs: number;
  /** An answer made at another detail is never served (a counted one never where flags are due). */
  detail: StatusDetail | null;
}

const isolateCache: StatusCache = { body: null, atMs: 0, detail: null };

const json = (status: number, body: string, extra: Record<string, string> = {}): Response => new Response(body, { status, headers: { ...HEADERS, ...extra } });

/** A Durable Object's answer, or "unreachable": the error's text is never logged nor answered. */
const reach = async <T>(name: string, read: () => Promise<T>): Promise<T | null> => {
  try {
    return await read();
  } catch {
    console.warn(`status: the ${name} counter did not answer`);
    return null;
  }
};

export const readStatus = async (env: Env, sources: StatusSources, nowMs: number): Promise<Status> => {
  let swap: SwapSection;
  let jupiter: JupiterSection;
  try {
    const cfg = readConfig(env);
    swap = { state: 'ok', paused: cfg.paused, jupiterKey: Boolean(env.JUPITER_API_KEY), buildRoute: usableSecret(env.SIGN_TOKEN_SECRET) };
    const g = await reach('Jupiter', sources.gate);
    jupiter = g ? { state: 'ok', ...g } : { state: 'unreachable' };
  } catch {
    swap = { state: 'misconfigured' };
    jupiter = { state: 'misconfigured' };
  }

  let rpc: RpcSection;
  try {
    const cfg = readRpcConfig(env);
    if (!cfg.upstreamUrl) rpc = { state: 'off' };
    else {
      const used = await reach('RPC', sources.rpc);
      const days = sources.rpcDays && used ? await reach('RPC days', sources.rpcDays) : null;
      rpc = used
        ? { state: 'ok', minuteCap: cfg.minuteCap, dailyCap: cfg.dailyCap, readShareBps: READ_SHARE_BPS, perIpRpm: cfg.perIpRpm, used, ...(days ? { days } : {}) }
        : { state: 'unreachable' };
    }
  } catch {
    rpc = { state: 'misconfigured' };
  }

  const market: MarketSection = sources.market ? ((await reach('CoinGecko', sources.market)) ?? { state: 'unreachable' }) : { state: 'off' };

  return { service: 'swapback-api', detail: 'counts', at: new Date(nowMs).toISOString(), swap, jupiter, rpc, market };
};

/** `GET /v1/status`. `ip` is the caller's key (handler.ts `ipKey`). */
export const handleStatus = async (
  request: Request,
  env: Env,
  ip: string,
  sources: StatusSources,
  nowMs: number = Date.now(),
  cache: StatusCache = isolateCache,
): Promise<Response> => {
  if (request.method !== 'GET') return json(405, '{"error":"method_not_allowed"}', { allow: 'GET' });
  try {
    // before anything that reaches a Durable Object: a refused caller never costs one a read
    const { success } = await env.IP_LIMIT.limit({ key: ip });
    if (!success) return json(429, '{"error":"rate_limited"}', { 'retry-after': String(IP_LIMIT_RETRY_SECS) });
    const detail = statusDetail(env);
    if (cache.body === null || cache.detail !== detail || nowMs - cache.atMs >= STATUS_TTL_MS || nowMs < cache.atMs) {
      // the days are counts: never read where only flags are answered
      const { rpcDays, ...flagSources } = sources;
      const full = await readStatus(env, detail === 'counts' ? sources : flagSources, nowMs);
      cache.body = JSON.stringify(detail === 'counts' ? full : toFlags(full));
      cache.atMs = nowMs;
      cache.detail = detail;
    }
    return json(200, cache.body);
  } catch {
    console.error('status: failed');
    return json(500, '{"error":"internal"}');
  }
};
