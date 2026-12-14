// The Worker's settings, read from its vars (wrangler.jsonc) and secrets. A setting out of its
// bounds fails closed: the Worker answers 503 rather than run with a budget nobody chose.

export interface Env {
  GATE: DurableObjectNamespace<import('./gate').Gate>;
  /** Cloudflare's rate-limiting binding, keyed by the caller's prefix, checked before the Durable Object. */
  IP_LIMIT: RateLimit;
  /** Secret: the Jupiter Developer Platform key (header `x-api-key`). Absent: keyless calls. */
  JUPITER_API_KEY?: string;
  /** Secret: the HMAC key of the sign token, at least 32 bytes. Absent: no build route. */
  SIGN_TOKEN_SECRET?: string;
  JUPITER_BASE_URL: string;
  JUPITER_PLAN_RPM: string;
  BUDGET_BPS: string;
  PER_IP_RPM: string;
  ALLOWED_ORIGINS: string;
  SWAP_PAUSED: string;
  MAX_SLIPPAGE_BPS: string;
  CACHE_TTL_SECS: string;
  TOKEN_CACHE_TTL_SECS: string;
  SIGN_TOKEN_TTL_SECS: string;
  /** The RPC proxy's caps (rpc.ts): its Durable Object, the per-IP binding and the vars. */
  RPC_BUDGET: DurableObjectNamespace<import('./rpcBudget').RpcBudget>;
  RPC_IP_LIMIT: RateLimit;
  /** Secret, set by a founder: the provider endpoint with its credential. Absent: /rpc answers rpc_disabled. */
  RPC_UPSTREAM_URL?: string;
  RPC_MINUTE_CAP: string;
  RPC_DAILY_CAP: string;
  RPC_PER_IP_RPM: string;
  /** The app's static files (env mainnet only, site.ts). */
  ASSETS?: Fetcher;
  /** Fade's API origin, the only other host the page connects to (site.ts' policy). */
  FADE_API_ORIGIN?: string;
  /** "devnet" or "mainnet": GET /v1/status answers its counts on "devnet" only (status.ts). */
  NETWORK?: string;
  /** The app's dynamic settings (appConfig/): GET /v1/config reads them, ConfigAdmin changes them. */
  APP_CONFIG: DurableObjectNamespace<import('./appConfig/durableObject').AppConfig>;
  /** The Access team Fade admin is behind, `<team>.cloudflareaccess.com` (appConfig/access.ts). */
  ACCESS_TEAM_DOMAIN?: string;
  /** Secret, set by a founder: Fade admin's Access audience tag. Absent: ConfigAdmin refuses every call. */
  ACCESS_AUD?: string;
  /** Secret, set by a founder: the e-mails that may change a setting, comma separated. Absent: ConfigAdmin refuses every call. */
  CONFIG_EDITORS?: string;
}

export interface Config {
  jupiterBaseUrl: string;
  /** Requests a minute the Jupiter plan allows for the whole organisation (Free 60, Developer 600). */
  planRpm: number;
  /** B: the share of the plan this Worker may spend a minute. */
  budget: number;
  /** R: the part of B kept for the quote and build taken right before a signature. */
  reserved: number;
  /** K: reserved calls one caller may take a minute. */
  perCallerReserved: number;
  perIpRpm: number;
  allowedOrigins: ReadonlySet<string>;
  paused: boolean;
  maxSlippageBps: number;
  cacheTtlMs: number;
  tokenCacheTtlMs: number;
  signTokenTtlSecs: number;
}

export class ConfigError extends Error {}

const int = (raw: string | undefined, name: string, min: number, max: number): number => {
  if (raw === undefined || !/^\d{1,9}$/.test(raw)) throw new ConfigError(`${name} is not an integer`);
  const n = Number(raw);
  if (n < min || n > max) throw new ConfigError(`${name} is outside [${min}, ${max}]`);
  return n;
};

const origin = (raw: string): string => {
  const url = new URL(raw);
  if (url.origin !== raw) throw new ConfigError(`ALLOWED_ORIGINS entry ${raw} is not an origin`);
  if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
    throw new ConfigError(`ALLOWED_ORIGINS entry ${raw} is not https`);
  }
  return raw;
};

export const readConfig = (env: Env): Config => {
  const base = new URL(env.JUPITER_BASE_URL);
  if (base.protocol !== 'https:' || base.pathname !== '/' || base.search !== '') {
    throw new ConfigError('JUPITER_BASE_URL must be an https origin');
  }
  if (env.SWAP_PAUSED !== 'true' && env.SWAP_PAUSED !== 'false') throw new ConfigError('SWAP_PAUSED is not "true" or "false"');
  const planRpm = int(env.JUPITER_PLAN_RPM, 'JUPITER_PLAN_RPM', 1, 1_000_000);
  const budgetBps = int(env.BUDGET_BPS, 'BUDGET_BPS', 1, 10_000);
  const budget = Math.floor((planRpm * budgetBps) / 10_000);
  const reserved = Math.floor(budget / 4);
  if (budget < 4 || reserved < 1) throw new ConfigError('the budget leaves no reserved call');
  const origins = env.ALLOWED_ORIGINS.split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map(origin);
  return {
    jupiterBaseUrl: base.origin,
    planRpm,
    budget,
    reserved,
    perCallerReserved: Math.max(1, Math.floor(reserved / 3)),
    perIpRpm: int(env.PER_IP_RPM, 'PER_IP_RPM', 1, 100_000),
    allowedOrigins: new Set(origins),
    paused: env.SWAP_PAUSED === 'true',
    maxSlippageBps: int(env.MAX_SLIPPAGE_BPS, 'MAX_SLIPPAGE_BPS', 1, 5_000),
    cacheTtlMs: int(env.CACHE_TTL_SECS, 'CACHE_TTL_SECS', 0, 60) * 1000,
    tokenCacheTtlMs: int(env.TOKEN_CACHE_TTL_SECS, 'TOKEN_CACHE_TTL_SECS', 0, 3_600) * 1000,
    signTokenTtlSecs: int(env.SIGN_TOKEN_TTL_SECS, 'SIGN_TOKEN_TTL_SECS', 5, 300),
  };
};
