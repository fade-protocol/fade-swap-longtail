import { BoundedCache } from '../src/cache';
import { readConfig, type Env } from '../src/config';
import { GateCore } from '../src/gateCore';
import tokensSearch from './fixtures/tokens-search.json';
import price from './fixtures/price.json';
import quoteUsdcSol from './fixtures/quote-usdc-sol.json';
import buildUsdcSol from './fixtures/build-usdc-sol-v1.json';
import buildSolUsdc from './fixtures/build-sol-usdc-v1.json';

export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const SOL = 'So11111111111111111111111111111111111111112';
/** The fixtures' taker: a fresh random address that holds nothing. */
export const TAKER = '321eh8it77bybx3eE5usWnpao99dhNKbgkkFxSh638fo';
export const ORIGIN = 'http://localhost:5173';
export const KEY = 'test-jupiter-key-not-a-real-one';
export const SECRET = 'test-sign-token-secret-0123456789abcdef';

export const fixtures = { tokensSearch, price, quoteUsdcSol, buildUsdcSol, buildSolUsdc };

export const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export interface Upstream {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

export interface Harness {
  env: Env;
  core: GateCore;
  calls: { url: URL; headers: Headers }[];
  /** Calls that reached the Durable Object. */
  gateCalls: number;
  /** Calls to the rate-limiting binding. */
  limiterCalls: number;
  clock: { now: number };
  /** Replaces the answer for one upstream path prefix. */
  answer: (prefix: string, a: Upstream | ((url: URL) => Upstream)) => void;
  get: (path: string, init?: { ip?: string; origin?: string | null; method?: string }) => Promise<Response>;
}

export const baseVars = {
  JUPITER_BASE_URL: 'https://api.jup.ag',
  JUPITER_PLAN_RPM: '60',
  BUDGET_BPS: '8000',
  PER_IP_RPM: '1000',
  ALLOWED_ORIGINS: `${ORIGIN},http://localhost:4173`,
  SWAP_PAUSED: 'false',
  MAX_SLIPPAGE_BPS: '300',
  CACHE_TTL_SECS: '10',
  TOKEN_CACHE_TTL_SECS: '300',
  SIGN_TOKEN_TTL_SECS: '60',
};

export const harness = async (vars: Partial<Env> = {}, limiterLimit?: number): Promise<Harness> => {
  const { handle } = await import('../src/handler');
  const clock = { now: Date.UTC(2026, 10, 30, 12, 0, 0) };
  const calls: Harness['calls'] = [];
  const answers = new Map<string, Upstream | ((url: URL) => Upstream)>([
    ['/tokens/v2/', { status: 200, body: fixtures.tokensSearch.body }],
    ['/price/v3', { status: 200, body: fixtures.price.body }],
    ['/swap/v1/quote', { status: 200, body: fixtures.quoteUsdcSol.body }],
    ['/swap/v2/build', (url) => ({ status: 200, body: url.searchParams.get('inputMint') === SOL ? fixtures.buildSolUsdc.body : fixtures.buildUsdcSol.body })],
  ]);
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, headers: new Headers(init?.headers) });
    const prefix = [...answers.keys()].filter((p) => url.pathname.startsWith(p)).sort((a, b) => b.length - a.length)[0];
    if (!prefix) return new Response('{"error":"not found"}', { status: 404 });
    const a = answers.get(prefix)!;
    const r = typeof a === 'function' ? a(url) : a;
    return new Response(JSON.stringify(r.body), { status: r.status, headers: r.headers });
  }) as typeof fetch;
  const core = new GateCore(fetcher, () => clock.now);
  const iso = { cache: new BoundedCache<unknown>(8 * 1024 * 1024) };
  // Cloudflare's binding, approximated by a fixed 60 s window per key at PER_IP_RPM (or the
  // `limiter` override).
  const hits = new Map<string, { start: number; n: number }>();
  const env = {
    ...baseVars,
    JUPITER_API_KEY: KEY,
    SIGN_TOKEN_SECRET: SECRET,
    ...vars,
  } as Env;
  const h = {} as Harness;
  env.GATE = {
    idFromName: () => ({}) as DurableObjectId,
    get: () => ({
      call: (c: Parameters<GateCore['call']>[2]) => {
        h.gateCalls++;
        return core.call(readConfig(env), env.JUPITER_API_KEY, c);
      },
    }),
  } as unknown as Env['GATE'];
  env.IP_LIMIT = {
    limit: async ({ key }: { key: string }) => {
      h.limiterCalls++;
      const limit = limiterLimit ?? Number(env.PER_IP_RPM);
      const w = hits.get(key);
      if (!w || clock.now - w.start >= 60_000) {
        hits.set(key, { start: clock.now, n: 1 });
        return { success: true };
      }
      w.n++;
      return { success: w.n <= limit };
    },
  };
  return Object.assign(h, {
    env,
    core,
    gateCalls: 0,
    limiterCalls: 0,
    calls,
    clock,
    answer: (prefix: string, a: Upstream | ((url: URL) => Upstream)) => void answers.set(prefix, a),
    get: (path: string, init: { ip?: string; origin?: string | null; method?: string } = {}) => {
      const headers: Record<string, string> = { 'cf-connecting-ip': init.ip ?? '203.0.113.7' };
      if (init.origin !== null) headers.origin = init.origin ?? ORIGIN;
      return handle(new Request(`https://swapback-api.example${path}`, { method: init.method ?? 'GET', headers }), env, clock.now, iso);
    },
  });
};

export const quotePath = (o: Record<string, string> = {}): string =>
  '/v1/quote?' + new URLSearchParams({ inputMint: USDC, outputMint: SOL, amount: '100000000', slippageBps: '50', maxAccounts: '40', ...o });

export const buildPath = (o: Record<string, string> = {}): string =>
  '/v1/build?' +
  new URLSearchParams({ inputMint: USDC, outputMint: SOL, amount: '100000000', slippageBps: '50', maxAccounts: '40', taker: TAKER, transactionVersion: '1', ...o });

/** A refresh quote's token, then the fresh quote right before a signature: its build token. */
export const buildToken = async (h: Harness, ip?: string, taker = TAKER): Promise<string> => {
  const q = (await (await h.get(quotePath(), { ip })).json()) as { signToken: string };
  const s = (await (await h.get(quotePath({ signToken: q.signToken, taker }), { ip })).json()) as { signToken: string; signTokenStage: string };
  if (s.signTokenStage !== 'build') throw new Error(`no build token: ${JSON.stringify(s)}`);
  return s.signToken;
};
