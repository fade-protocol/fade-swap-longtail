// GET /v1/status (src/status.ts): flags, limits and counts for Fade's admin, read only, and never a
// secret, a caller or an error's text; on mainnet (any NETWORK but "devnet") booleans and modes
// only. Offline, on a fixed clock.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Budget, WINDOW_MS } from '../src/budget';
import { CoingeckoBudgetCore, marketStatus, type CoingeckoEnv } from '../src/coingecko/cg';
import type { Env } from '../src/config';
import worker from '../src/index';
import { RpcBudgetCore } from '../src/rpcBudgetCore';
import { STATUS_TTL_MS, handleStatus, readStatus, statusDetail, type StatusCache, type StatusSources } from '../src/status';
import wrangler from '../wrangler.jsonc?raw';
import { baseVars, harness, KEY, ORIGIN, quotePath, SECRET } from './helpers';

const T0 = Date.UTC(2026, 11, 5, 12, 0, 0);
const RPC_URL = 'https://rpc-provider.test/?api-key=rpc-credential-0123456789abcdef';
const CG_KEY = 'CG-coingecko-credential-0123';
const IP = '203.0.113.7';
const SECRETS = [KEY, SECRET, RPC_URL, 'rpc-credential', CG_KEY, 'coingecko-credential', IP];

const vars = (over: Partial<Env> = {}): Env =>
  ({
    ...baseVars,
    JUPITER_API_KEY: KEY,
    SIGN_TOKEN_SECRET: SECRET,
    RPC_UPSTREAM_URL: RPC_URL,
    RPC_MINUTE_CAP: '1000',
    RPC_DAILY_CAP: '100000',
    RPC_PER_IP_RPM: '120',
    NETWORK: 'devnet',
    ...over,
  }) as Env;

const GATE = {
  planRpm: 60,
  budget: 48,
  reserved: 12,
  signCap: 24,
  perCallerReserved: 4,
  perIpRpm: 1000,
  used: 3,
  signUsed: 1,
  blockedForSecs: 0,
  trackedIps: 2,
  refusals: { thisMinute: { ip: 0, budget: 1, sign: 0, caller: 0, upstream: 0 }, lastMinute: { ip: 2, budget: 0, sign: 0, caller: 0, upstream: 0 } },
};

interface Rig {
  env: Env;
  sources: StatusSources;
  reads: { gate: number; rpc: number; market: number };
  limiter: { calls: number; allow: boolean };
  cache: StatusCache;
  get: (init?: { method?: string; origin?: string; at?: number }) => Promise<Response>;
}

const rig = (over: Partial<Env> = {}, sources: Partial<StatusSources> = {}): Rig => {
  const reads = { gate: 0, rpc: 0, market: 0 };
  const limiter = { calls: 0, allow: true };
  const env = vars(over);
  env.IP_LIMIT = {
    limit: async () => {
      limiter.calls++;
      return { success: limiter.allow };
    },
  };
  const s: StatusSources = {
    gate: async () => {
      reads.gate++;
      return sources.gate ? sources.gate() : structuredClone(GATE);
    },
    rpc: async () => {
      reads.rpc++;
      return sources.rpc ? sources.rpc() : { minute: 7, day: 420 };
    },
    market: async () => {
      reads.market++;
      return sources.market ? sources.market() : { state: 'off' };
    },
  };
  const cache: StatusCache = { body: null, atMs: 0, detail: null };
  return {
    env,
    sources: s,
    reads,
    limiter,
    cache,
    get: (init = {}) => {
      const headers: Record<string, string> = { 'cf-connecting-ip': IP };
      if (init.origin) headers.origin = init.origin;
      return handleStatus(new Request('https://swapback-api.example/v1/status', { method: init.method ?? 'GET', headers }), env, IP, s, init.at ?? T0, cache);
    },
  };
};

const read = async (res: Response) => (await res.json()) as Record<string, any>;

const noSecret = (text: string) => {
  for (const s of SECRETS) expect(text).not.toContain(s);
};

afterEach(() => vi.restoreAllMocks());

describe('GET /v1/status', () => {
  it('answers flags, limits and counts, in exactly this shape, and no secret', async () => {
    const r = rig();
    const res = await r.get();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    const text = await res.text();
    noSecret(text);
    expect(JSON.parse(text)).toEqual({
      service: 'swapback-api',
      at: '2026-12-05T12:00:00.000Z',
      detail: 'counts',
      swap: { state: 'ok', paused: false, jupiterKey: true, buildRoute: true },
      jupiter: { state: 'ok', ...GATE },
      rpc: { state: 'ok', minuteCap: 1000, dailyCap: 100000, readShareBps: 9000, perIpRpm: 120, used: { minute: 7, day: 420 } },
      market: { state: 'off' },
    });
  });

  it('shows the kill switch, a missing Jupiter key and a build route without its secret', async () => {
    const r = rig({ SWAP_PAUSED: 'true', JUPITER_API_KEY: undefined, SIGN_TOKEN_SECRET: 'too-short' });
    const body = await read(await r.get());
    expect(body.swap).toEqual({ state: 'ok', paused: true, jupiterKey: false, buildRoute: false });
    expect(body.jupiter.state).toBe('ok');
  });

  it('reports the RPC proxy off when its upstream is not set, without reading its counter', async () => {
    const r = rig({ RPC_UPSTREAM_URL: undefined });
    expect((await read(await r.get())).rpc).toEqual({ state: 'off' });
    expect(r.reads.rpc).toBe(0);
  });

  it('keeps each section on its own: one bad setting marks its section only, and names no setting or value', async () => {
    const bad = rig({ JUPITER_PLAN_RPM: 'lots' });
    const a = await read(await bad.get());
    expect(a.swap).toEqual({ state: 'misconfigured' });
    expect(a.jupiter).toEqual({ state: 'misconfigured' });
    expect(a.rpc.state).toBe('ok');
    expect(bad.reads.gate).toBe(0);

    const rpc = rig({ RPC_UPSTREAM_URL: 'http://rpc-provider.test/?api-key=rpc-credential-0123456789abcdef' });
    const text = await (await rpc.get()).text();
    expect(text).not.toContain('rpc-credential');
    expect(text).not.toContain('RPC_UPSTREAM_URL');
    const b = JSON.parse(text);
    expect(b.rpc).toEqual({ state: 'misconfigured' });
    expect(b.swap.state).toBe('ok');
  });

  it('marks a Durable Object that does not answer as unreachable, never quoting its error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const boom = () => Promise.reject(new Error(`failed with ${KEY} at ${RPC_URL}`));
    const r = rig({}, { gate: boom, rpc: boom, market: boom });
    const res = await r.get();
    expect(res.status).toBe(200);
    const text = await res.text();
    noSecret(text);
    const body = JSON.parse(text);
    expect([body.jupiter, body.rpc, body.market]).toEqual([{ state: 'unreachable' }, { state: 'unreachable' }, { state: 'unreachable' }]);
    expect(body.swap.state).toBe('ok');
    expect(warn).toHaveBeenCalledTimes(3);
    for (const [line] of warn.mock.calls) noSecret(String(line));
  });

  it('runs the per-IP limit first: a refused caller reads no Durable Object', async () => {
    const r = rig();
    r.limiter.allow = false;
    const res = await r.get();
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
    expect(r.reads).toEqual({ gate: 0, rpc: 0, market: 0 });
  });

  it('serves one answer per isolate for STATUS_TTL_MS, then reads again', async () => {
    const r = rig();
    await r.get();
    const second = await read(await r.get({ at: T0 + STATUS_TTL_MS - 1 }));
    expect(second.at).toBe('2026-12-05T12:00:00.000Z');
    expect(r.reads).toEqual({ gate: 1, rpc: 1, market: 1 });
    expect(r.limiter.calls).toBe(2);
    const third = await read(await r.get({ at: T0 + STATUS_TTL_MS }));
    expect(third.at).toBe('2026-12-05T12:00:05.000Z');
    expect(r.reads).toEqual({ gate: 2, rpc: 2, market: 2 });
  });

  it('serves GET only, and no CORS header, whatever the origin', async () => {
    const r = rig();
    for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
      const res = await r.get({ method });
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('GET');
    }
    expect(r.limiter.calls).toBe(0);
    const res = await r.get({ origin: ORIGIN });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('is routed by the Worker, which reads the three counters through their read-only methods', async () => {
    const called: string[] = [];
    const ns = (name: string, method: string, answer: unknown) => ({
      idFromName: (n: string) => {
        called.push(`${name}:${n}`);
        return {};
      },
      get: () => ({
        [method]: async () => {
          called.push(`${name}.${method}`);
          return answer;
        },
      }),
    });
    const env = {
      ...vars(),
      COINGECKO_ENABLED: 'true',
      COINGECKO_API_KEY: CG_KEY,
      COINGECKO_MINUTE_CAP: '100',
      COINGECKO_DAILY_CAP: '5000',
      COINGECKO_PER_IP_RPM: '20',
      COINGECKO_IP_LIMIT: { limit: async () => ({ success: true }) },
      IP_LIMIT: { limit: async () => ({ success: true }) },
      GATE: ns('gate', 'status', GATE),
      RPC_BUDGET: {
        idFromName: (n: string) => {
          called.push(`rpc:${n}`);
          return {};
        },
        get: () => ({
          counts: async () => {
            called.push('rpc.counts');
            return { minute: 1, day: 2 };
          },
          days: async () => {
            called.push('rpc.days');
            return [{ day: '2026-12-07', n: 2, byKind: { read: 1, swap: 0, send: 1 } }];
          },
        }),
      },
      COINGECKO_BUDGET: ns('coingecko', 'counts', { minute: 3, day: 4, blockedForSecs: 0 }),
    } as unknown as Env & CoingeckoEnv;
    const res = await worker.fetch(new Request('https://swapback-api.example/v1/status', { headers: { 'cf-connecting-ip': '198.51.100.9' } }), env);
    expect(res.status).toBe(200);
    const text = await res.text();
    noSecret(text);
    const body = JSON.parse(text);
    expect(body.jupiter.state).toBe('ok');
    expect(body.rpc.used).toEqual({ minute: 1, day: 2 });
    expect(body.rpc.days).toEqual([{ day: '2026-12-07', n: 2, byKind: { read: 1, swap: 0, send: 1 } }]);
    expect(body.market).toEqual({ state: 'ok', minuteCap: 100, dailyCap: 5000, perIpRpm: 20, used: { minute: 3, day: 4 }, blockedForSecs: 0 });
    expect(called.sort()).toEqual(['coingecko.counts', 'coingecko:coingecko', 'gate.status', 'gate:global', 'rpc.counts', 'rpc.days', 'rpc:rpc', 'rpc:rpc']);
  });
});

/** Every number anywhere in a JSON value, with its path: none may reach a mainnet answer. */
const numbers = (v: unknown, path = '$'): string[] => {
  if (typeof v === 'number') return [path];
  if (Array.isArray(v)) return v.flatMap((x, i) => numbers(x, `${path}[${i}]`));
  if (v && typeof v === 'object') return Object.entries(v).flatMap(([k, x]) => numbers(x, `${path}.${k}`));
  return [];
};

/** Every leaf is a boolean or a string (a state, the service, the time), never a figure. */
const onlyFlags = (text: string) => {
  const body = JSON.parse(text);
  expect(numbers(body)).toEqual([]);
  // no figure written as a string either: the only digits are the answer's time
  const { at, ...rest } = body;
  expect(typeof at).toBe('string');
  expect(JSON.stringify(rest)).not.toMatch(/\d/);
  return body;
};

const COUNTED_KEYS = ['planRpm', 'budget', 'reserved', 'signCap', 'perCallerReserved', 'perIpRpm', 'used', 'signUsed', 'blockedForSecs', 'trackedIps', 'refusals', 'minuteCap', 'dailyCap', 'readShareBps'];

describe('GET /v1/status on mainnet: booleans and modes only', () => {
  const CG_OK = { state: 'ok' as const, minuteCap: 100, dailyCap: 5000, perIpRpm: 20, used: { minute: 3, day: 4 }, blockedForSecs: 0 };

  it('answers each state, the kill switch, the secrets set or not and the blocks, in exactly this shape: no budget, cap or count', async () => {
    const r = rig({ NETWORK: 'mainnet' }, { market: async () => CG_OK });
    const res = await r.get();
    expect(res.status).toBe(200);
    const text = await res.text();
    noSecret(text);
    for (const k of COUNTED_KEYS) expect(text).not.toContain(`"${k}"`);
    expect(onlyFlags(text)).toEqual({
      service: 'swapback-api',
      detail: 'flags',
      at: '2026-12-05T12:00:00.000Z',
      swap: { state: 'ok', paused: false, jupiterKey: true, buildRoute: true },
      jupiter: { state: 'ok', blocked: false },
      rpc: { state: 'ok' },
      market: { state: 'ok', blocked: false },
    });
  });

  it('a 429 block reads as blocked, never as its seconds', async () => {
    const r = rig({ NETWORK: 'mainnet' }, { gate: async () => ({ ...GATE, blockedForSecs: 17 }), market: async () => ({ ...CG_OK, blockedForSecs: 30 }) });
    const body = onlyFlags(await (await r.get()).text());
    expect(body.jupiter).toEqual({ state: 'ok', blocked: true });
    expect(body.market).toEqual({ state: 'ok', blocked: true });
  });

  it('a figure the counters add later stays out: the answer is built from named fields only', async () => {
    const r = rig({ NETWORK: 'mainnet' }, { gate: async () => ({ ...GATE, newCount: 99 }) as typeof GATE, market: async () => ({ ...CG_OK, newCount: 5 }) as typeof CG_OK });
    const text = await (await r.get()).text();
    expect(text).not.toContain('newCount');
    onlyFlags(text);
  });

  it('never serves a counted answer from the cache of the isolate where flags are due', async () => {
    const r = rig();
    expect(JSON.parse(await (await r.get()).text()).detail).toBe('counts');
    r.env.NETWORK = 'mainnet';
    const text = await (await r.get({ at: T0 + 1 })).text();
    expect(JSON.parse(text).detail).toBe('flags');
    onlyFlags(text);
  });

  it('keeps off, misconfigured and unreachable as they are', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const boom = () => Promise.reject(new Error('down'));
    const a = onlyFlags(await (await rig({ NETWORK: 'mainnet', RPC_UPSTREAM_URL: undefined }, { gate: boom }).get()).text());
    expect([a.jupiter, a.rpc, a.market]).toEqual([{ state: 'unreachable' }, { state: 'off' }, { state: 'off' }]);
    const b = onlyFlags(await (await rig({ NETWORK: 'mainnet', JUPITER_PLAN_RPM: 'lots' }, { rpc: boom, market: boom }).get()).text());
    expect([b.swap, b.jupiter, b.rpc, b.market]).toEqual([{ state: 'misconfigured' }, { state: 'misconfigured' }, { state: 'unreachable' }, { state: 'unreachable' }]);
    expect(warn).toHaveBeenCalled();
  });

  it.each([['mainnet'], [undefined], [''], ['Devnet'], ['devnet '], ['testnet']])('NETWORK %j answers flags: only "devnet" answers counts', async (network) => {
    expect(statusDetail({ NETWORK: network })).toBe('flags');
    const text = await (await rig({ NETWORK: network }).get()).text();
    expect(JSON.parse(text).detail).toBe('flags');
    onlyFlags(text);
  });

  it('wrangler.jsonc: devnet answers counts, mainnet and the top level answer flags', () => {
    const config = JSON.parse(wrangler.replace(/^\s*\/\/.*$/gm, '')) as Record<string, any>;
    expect(config.env.devnet.vars.NETWORK).toBe('devnet');
    expect(config.env.mainnet.vars.NETWORK).toBe('mainnet');
    expect(config.vars.NETWORK).toBeUndefined();
    expect(statusDetail(config.env.mainnet.vars)).toBe('flags');
    expect(statusDetail(config.vars)).toBe('flags');
    expect(statusDetail(config.env.devnet.vars)).toBe('counts');
  });

  it('routed by the Worker on the vars of env mainnet, with CoinGecko on and every counter answering: no figure leaks', async () => {
    const config = JSON.parse(wrangler.replace(/^\s*\/\/.*$/gm, '')) as Record<string, any>;
    const ns = (method: string, answer: unknown) => ({ idFromName: () => ({}), get: () => ({ [method]: async () => answer }) });
    const env = {
      ...config.env.mainnet.vars,
      SWAP_PAUSED: 'false',
      JUPITER_API_KEY: KEY,
      SIGN_TOKEN_SECRET: SECRET,
      RPC_UPSTREAM_URL: RPC_URL,
      COINGECKO_API_KEY: CG_KEY,
      COINGECKO_IP_LIMIT: { limit: async () => ({ success: true }) },
      IP_LIMIT: { limit: async () => ({ success: true }) },
      GATE: ns('status', { ...GATE, blockedForSecs: 3 }),
      RPC_BUDGET: ns('counts', { minute: 1, day: 2 }),
      COINGECKO_BUDGET: ns('counts', { minute: 3, day: 4, blockedForSecs: 0 }),
    } as unknown as Env & CoingeckoEnv;
    const res = await worker.fetch(new Request('https://swapback-api.example/v1/status', { headers: { 'cf-connecting-ip': '198.51.100.10' } }), env);
    expect(res.status).toBe(200);
    const text = await res.text();
    noSecret(text);
    for (const k of COUNTED_KEYS) expect(text).not.toContain(`"${k}"`);
    const body = onlyFlags(text);
    expect(body).toMatchObject({ detail: 'flags', swap: { state: 'ok' }, jupiter: { state: 'ok', blocked: true }, rpc: { state: 'ok' }, market: { state: 'ok', blocked: false } });
  });
});

describe('the counters behind it', () => {
  it('the gate reports the window as Jupiter calls fill it, and reading it changes nothing', async () => {
    const h = await harness();
    h.clock.now = T0;
    const cfg = (await import('../src/config')).readConfig(h.env);
    expect(h.core.status(cfg)).toMatchObject({ planRpm: 60, budget: 48, reserved: 12, signCap: 24, perCallerReserved: 4, used: 0, signUsed: 0, blockedForSecs: 0 });
    expect((await h.get(quotePath())).status).toBe(200);
    const once = h.core.status(cfg);
    expect(once).toMatchObject({ used: 1, signUsed: 0, trackedIps: 1 });
    expect(h.core.status(cfg)).toEqual(once);
    expect(h.calls).toHaveLength(1);
    // a Jupiter 429 blocks every call until its reset: the status says for how long
    h.answer('/price/v3', { status: 429, body: {}, headers: { 'x-ratelimit-reset': String((T0 + 20_000) / 1000) } });
    await h.get('/v1/prices?ids=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
    expect(h.core.status(cfg).blockedForSecs).toBe(20);
    noSecret(JSON.stringify(h.core.status(cfg)));
  });

  it('the budget counts its refusals per reason, this minute and the one before, then forgets them', () => {
    const b = new Budget({ budget: 8, reserved: 2, perCallerReserved: 1, perIpRpm: 1 }, T0);
    const empty = { ip: 0, budget: 0, sign: 0, caller: 0, upstream: 0 };
    expect(b.admitIp('a', T0).ok).toBe(true);
    expect(b.admitIp('a', T0).ok).toBe(false);
    expect(b.take('sign', 'c', T0).ok).toBe(true);
    expect(b.take('sign', 'c', T0).ok).toBe(false);
    for (let i = 0; i < 6; i++) b.take('refresh', 'x', T0);
    expect(b.state(T0).refusals).toEqual({ thisMinute: { ...empty, ip: 1, caller: 1, budget: 1 }, lastMinute: empty });
    expect(b.state(T0 + WINDOW_MS).refusals).toEqual({ thisMinute: empty, lastMinute: { ...empty, ip: 1, caller: 1, budget: 1 } });
    expect(b.state(T0 + 2 * WINDOW_MS).refusals).toEqual({ thisMinute: empty, lastMinute: empty });
    expect(b.state(T0 + 2 * WINDOW_MS).signsInWindow).toBe(0);
  });

  it('the RPC counter reads this minute and this day without taking or persisting', () => {
    let now = T0;
    const saved: unknown[] = [];
    const core = new RpcBudgetCore(() => now, null, (d) => saved.push(d));
    expect(core.counts()).toEqual({ minute: 0, day: 0 });
    core.take('read', { minuteCap: 100, dailyCap: 1000 });
    core.take('send', { minuteCap: 100, dailyCap: 1000 });
    expect(core.counts()).toEqual({ minute: 2, day: 2 });
    expect(saved).toHaveLength(2);
    now = T0 + 60_000;
    expect(core.counts()).toEqual({ minute: 0, day: 2 });
    now = Date.UTC(2026, 11, 6, 0, 0, 1);
    expect(core.counts()).toEqual({ minute: 0, day: 0 });
    expect(saved).toHaveLength(2);
  });

  it('the CoinGecko counter reads its calls and its block without taking', () => {
    let now = T0;
    const core = new CoingeckoBudgetCore(() => now);
    core.take({ minuteCap: 10, dailyCap: 100 });
    core.block(T0 + 30_000);
    expect(core.counts()).toEqual({ minute: 1, day: 1, blockedForSecs: 30, keyRejectedForSecs: 0 });
    now = T0 + 61_000;
    expect(core.counts()).toEqual({ minute: 0, day: 1, blockedForSecs: 0, keyRejectedForSecs: 0 });
  });

  it('the market section says key_rejected while CoinGecko rejects the key, in counts and in flags', async () => {
    const cg = {
      ALLOWED_ORIGINS: '',
      COINGECKO_ENABLED: 'true',
      COINGECKO_API_KEY: CG_KEY,
      COINGECKO_MINUTE_CAP: '100',
      COINGECKO_DAILY_CAP: '5000',
      COINGECKO_PER_IP_RPM: '20',
      COINGECKO_IP_LIMIT: { limit: async () => ({ success: true }) },
      COINGECKO_BUDGET: { idFromName: () => ({}), get: () => ({ counts: async () => ({ minute: 0, day: 7, blockedForSecs: 0, keyRejectedForSecs: 3600 }) }) },
    } as unknown as CoingeckoEnv;
    const section = await marketStatus(cg);
    expect(section).toEqual({ state: 'key_rejected', blockedForSecs: 3600 });
    noSecret(JSON.stringify(section));
    const r = rig({ NETWORK: 'mainnet' }, { market: async () => section });
    expect(onlyFlags(await (await r.get()).text()).market).toEqual({ state: 'key_rejected' });
  });

  it('the market section: off, misconfigured without its key, never the key', async () => {
    const cg = { ALLOWED_ORIGINS: '', COINGECKO_MINUTE_CAP: '100', COINGECKO_DAILY_CAP: '5000', COINGECKO_PER_IP_RPM: '20' };
    expect(await marketStatus({ ...cg, COINGECKO_ENABLED: 'false', COINGECKO_API_KEY: CG_KEY })).toEqual({ state: 'off' });
    expect(await marketStatus({ ...cg, COINGECKO_ENABLED: 'true' })).toEqual({ state: 'misconfigured' });
    expect(await marketStatus({ ...cg, COINGECKO_ENABLED: 'yes', COINGECKO_API_KEY: CG_KEY })).toEqual({ state: 'misconfigured' });
    const unbound = await marketStatus({ ...cg, COINGECKO_ENABLED: 'true', COINGECKO_API_KEY: CG_KEY });
    expect(unbound).toEqual({ state: 'misconfigured' });
    noSecret(JSON.stringify(unbound));
  });

  it('readStatus without a market source reports it off', async () => {
    const r = rig();
    const { market, ...rest } = r.sources;
    void market;
    expect((await readStatus(r.env, rest, T0)).market).toEqual({ state: 'off' });
  });
});
