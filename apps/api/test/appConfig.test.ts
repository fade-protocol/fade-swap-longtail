// The app's dynamic settings (src/appConfig/, @swapback/app-config): the registry, the store and
// its hash chain, GET /v1/config (defaults when the store fails, cache headers and ETag, CORS on
// devnet only) and the ConfigAdmin entrypoint (the founder's Access assertion verified again,
// strict validation, 409 on a stale version, requestId idempotency). Offline, on a fixed clock;
// the store runs on Node's SQLite, as the Durable Object's.
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APP_CONFIG, APP_CONFIG_KEYS, CRITICALITIES, appConfigDefaults, parseAppConfigValue, parseAppConfigValues } from '@swapback/app-config';
import { JwksSource, fetchAccessJwks, rs256Keys, verifyAssertion, type AccessDeps } from '../src/appConfig/access';
import { configRead, configUpdate, parseChangeRequest, type ConfigAdminDeps, type ConfigObject } from '../src/appConfig/configAdmin';
import { configNetwork } from '../src/appConfig/durableObject';
import { CACHE_CONTROL, FALLBACK_TTL_MS, MEMO_TTL_MS, SNAPSHOT_TIMEOUT_MS, handleConfig, type ConfigDeps, type ConfigMemo } from '../src/appConfig/route';
import { sha256Hex } from '../src/appConfig/sha256';
import { AppConfigStore, GENESIS_HASH, noticeText, registryView, type ChangeRequest, type Network, type Snapshot, type StoreSql } from '../src/appConfig/store';
import type { Env } from '../src/config';
import worker from '../src/index';
import { baseVars } from './helpers';

const T0 = Date.UTC(2026, 11, 9, 12, 0, 0);
const TEAM = 'your-team.cloudflareaccess.com';
const AUD = 'aud-tag-0123456789abcdef0123456789abcdef';
const FOUNDER = 'founder@fade.test';
const OTHER = 'guardian@fade.test';
const DEVNET_DEMO = 'https://swap-devnet.fade.finance';

afterEach(() => vi.restoreAllMocks());

// --- helpers ------------------------------------------------------------------------------------

const sqlite = (): { sql: StoreSql; db: DatabaseSync } => {
  const db = new DatabaseSync(':memory:');
  const sql: StoreSql = {
    exec: (query, ...bindings) => {
      const rows = db.prepare(query).all(...bindings) as unknown[];
      return { toArray: () => rows };
    },
  };
  return { sql, db };
};

/** A store on a fresh database, its transaction a SQLite one (rolled back on a throw). */
const newStore = (network: Network = 'devnet') => {
  const { sql, db } = sqlite();
  const tx = <T>(fn: () => T): T => {
    db.exec('BEGIN');
    try {
      const v = fn();
      db.exec('COMMIT');
      return v;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };
  return { store: new AppConfigStore(sql, tx, network), db };
};

const change = (over: Partial<ChangeRequest> = {}): ChangeRequest => ({
  network: 'devnet',
  key: 'defaultShare',
  value: 'random',
  expectedVersion: 0,
  requestId: 'req-0001-aaaa',
  reason: 'study on devnet',
  ...over,
});

const b64url = (bytes: Uint8Array | string): string => {
  const b = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const keyPair = () =>
  crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as Promise<CryptoKeyPair>;

const sign = async (key: CryptoKey, claims: Record<string, unknown>, header: Record<string, unknown> = { alg: 'RS256', kid: 'k1', typ: 'JWT' }): Promise<string> => {
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(claims));
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${h}.${p}`)));
  return `${h}.${p}.${b64url(sig)}`;
};

const claims = (over: Record<string, unknown> = {}) => ({
  iss: `https://${TEAM}`,
  aud: [AUD],
  email: FOUNDER,
  exp: Math.floor(T0 / 1000) + 3600,
  nbf: Math.floor(T0 / 1000) - 10,
  iat: Math.floor(T0 / 1000) - 10,
  ...over,
});

const accessEnv = (over: Record<string, string | undefined> = {}) => ({
  ACCESS_TEAM_DOMAIN: TEAM,
  ACCESS_AUD: AUD,
  CONFIG_EDITORS: `${FOUNDER}, other-founder@fade.test`,
  NETWORK: 'devnet',
  ...over,
});

/** The founder's keys, a JWKS that serves the public one as `k1`, and the deps over a store. */
const setup = async (network: Network = 'devnet') => {
  const pair = await keyPair();
  const jwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
  const jwks = { keys: [{ kty: 'RSA', kid: 'k1', n: jwk.n, e: jwk.e, alg: 'RS256', use: 'sig' }] };
  const source = new JwksSource(TEAM, async () => jwks, () => T0);
  const { store } = newStore(network);
  const obj: ConfigObject = {
    apply: async (r, actor) => store.apply(r, actor, T0),
    read: async (limit) => ({ ...store.snapshot(), network, registry: registryView(), history: store.history(limit), chain: store.verifyChain() }),
  };
  const deps: ConfigAdminDeps = { keys: () => source, now: () => T0, store: () => obj };
  const token = await sign(pair.privateKey, claims());
  return { pair, deps, store, token };
};

// --- the registry -------------------------------------------------------------------------------

describe('the registry (@swapback/app-config)', () => {
  it('defaultShare: random, 10, 25, 50 or 100, 100 by default, an info notice', () => {
    expect(APP_CONFIG.defaultShare.values).toEqual(['random', '10', '25', '50', '100']);
    expect(appConfigDefaults()).toEqual({ defaultShare: '100' });
    expect(APP_CONFIG.defaultShare.criticality).toBe('info');
  });

  it('every key is a closed enum with its default among its values, a level and a label per value', () => {
    for (const k of APP_CONFIG_KEYS) {
      const def = APP_CONFIG[k];
      expect(def.type).toBe('enum');
      expect(def.values as readonly string[]).toContain(def.default);
      expect(CRITICALITIES).toContain(def.criticality);
      expect(Object.keys(def.valueLabels).sort()).toEqual([...def.values].sort());
    }
  });

  it('parses each key on its own: out of the enum or missing is the default, unknown keys are dropped', () => {
    expect(parseAppConfigValue('defaultShare', '25')).toBe('25');
    expect(parseAppConfigValue('defaultShare', 25)).toBeNull();
    expect(parseAppConfigValue('defaultShare', 'full')).toBeNull();
    expect(parseAppConfigValues({ defaultShare: '50', banner: '<script>' })).toEqual({ defaultShare: '50' });
    expect(parseAppConfigValues({ defaultShare: 'all' })).toEqual({ defaultShare: '100' });
    for (const junk of [null, undefined, 'x', 3, [], { defaultShare: null }]) expect(parseAppConfigValues(junk)).toEqual({ defaultShare: '100' });
  });
});

describe('sha256Hex', () => {
  it('matches WebCrypto, across block boundaries and on UTF-8', async () => {
    for (const text of ['', 'abc', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'a'.repeat(1000), 'reason: 100 % → é']) {
      const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
      expect(sha256Hex(text)).toBe(Array.from(d, (x) => x.toString(16).padStart(2, '0')).join(''));
    }
  });
});

// --- the store ----------------------------------------------------------------------------------

describe('the store', () => {
  it('starts at version 0 with the compiled defaults and an empty, valid chain', () => {
    const { store } = newStore();
    expect(store.snapshot()).toEqual({ version: 0, updatedAt: null, values: { defaultShare: '100' } });
    expect(store.history()).toEqual([]);
    expect(store.verifyChain()).toEqual({ ok: true, rows: 0, brokenAtSeq: null });
  });

  it('a change: the new version, the history row chained from genesis, and its summary with the notice', () => {
    const { store } = newStore();
    const r = store.apply(change(), FOUNDER, T0);
    expect(r).toMatchObject({ ok: true, replayed: false, version: 1 });
    if (!r.ok) throw new Error('refused');
    expect(r.change).toMatchObject({
      network: 'devnet',
      version: 1,
      seq: 1,
      actor: FOUNDER,
      key: 'defaultShare',
      label: 'Default reward share',
      criticality: 'info',
      old: '100',
      new: 'random',
      oldLabel: '100 %',
      newLabel: 'random per wallet',
      reason: 'study on devnet',
      requestId: 'req-0001-aaaa',
      at: new Date(T0).toISOString(),
    });
    expect(r.change.notice).toBe('Fade Swap devnet, setting changed by founder. Default reward share: 100 % -> random per wallet. Reason: "study on devnet". (v1)');
    expect(r.change.notice).not.toContain(FOUNDER);
    expect(store.snapshot()).toEqual({ version: 1, updatedAt: new Date(T0).toISOString(), values: { defaultShare: 'random' } });
    const [row] = store.history();
    expect(row!.prevHash).toBe(GENESIS_HASH);
    expect(row!.hash).toBe(r.change.hash);
    expect(row!.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('a stale expectedVersion is a 409 that names the current version; nothing is written', () => {
    const { store } = newStore();
    store.apply(change(), FOUNDER, T0);
    const r = store.apply(change({ value: '50', expectedVersion: 0, requestId: 'req-0002-bbbb' }), FOUNDER, T0 + 1);
    expect(r).toEqual({ ok: false, status: 409, error: 'version-conflict', detail: 'the settings are at version 1', version: 1 });
    expect(store.snapshot().values.defaultShare).toBe('random');
    expect(store.history()).toHaveLength(1);
  });

  it('the same requestId again answers its stored change, writes nothing; reused for another change it is a 409', () => {
    const { store } = newStore();
    const first = store.apply(change(), FOUNDER, T0);
    const again = store.apply(change(), FOUNDER, T0 + 5_000);
    expect(again).toEqual({ ...first, replayed: true });
    expect(store.history()).toHaveLength(1);
    expect(store.apply(change({ value: '25', expectedVersion: 1 }), FOUNDER, T0)).toMatchObject({ ok: false, status: 409, error: 'request-id-reused' });
    expect(store.apply(change(), OTHER, T0)).toMatchObject({ ok: false, status: 409, error: 'request-id-reused' });
  });

  it('refuses a value already in force, a value out of the enum, an unknown key and an author that is not an e-mail', () => {
    const { store } = newStore();
    expect(store.apply(change({ value: '100' }), FOUNDER, T0)).toMatchObject({ ok: false, status: 400, error: 'no-change' });
    expect(store.apply(change({ value: 'full' }), FOUNDER, T0)).toMatchObject({ ok: false, status: 400, error: 'bad-value' });
    expect(store.apply(change({ key: 'banner' as never }), FOUNDER, T0)).toMatchObject({ ok: false, status: 400, error: 'unknown-setting' });
    expect(store.apply(change(), 'founder', T0)).toMatchObject({ ok: false, status: 400, error: 'bad-actor' });
    expect(store.snapshot().version).toBe(0);
  });

  it('chains every row and detects an edited one', () => {
    const { store, db } = newStore();
    store.apply(change(), FOUNDER, T0);
    store.apply(change({ value: '25', expectedVersion: 1, requestId: 'req-0002-bbbb' }), FOUNDER, T0 + 1);
    store.apply(change({ value: '100', expectedVersion: 2, requestId: 'req-0003-cccc' }), FOUNDER, T0 + 2);
    const h = store.history();
    expect(h.map((r) => r.seq)).toEqual([3, 2, 1]);
    expect(h[0]!.prevHash).toBe(h[1]!.hash);
    expect(h[1]!.prevHash).toBe(h[2]!.hash);
    expect(h[0]).toMatchObject({ old: '25', new: '100' });
    expect(store.verifyChain()).toEqual({ ok: true, rows: 3, brokenAtSeq: null });
    db.prepare("UPDATE config_history SET reason = 'edited' WHERE seq = 2").run();
    expect(store.verifyChain()).toEqual({ ok: false, rows: 3, brokenAtSeq: 2 });
  });

  it('a stored value no longer in the enum reads as the default', () => {
    const { store, db } = newStore();
    db.prepare("INSERT INTO config_values (key, value) VALUES ('defaultShare', 'tenth'), ('retired', 'x')").run();
    expect(store.snapshot().values).toEqual({ defaultShare: '100' });
  });

  it('the notice is calm and scales with the level: who, what, old -> new, network, reason', () => {
    const base = {
      network: 'mainnet' as const,
      version: 4,
      seq: 4,
      at: new Date(T0).toISOString(),
      actor: FOUNDER,
      key: 'defaultShare' as const,
      label: 'Default reward share',
      old: '100',
      new: '25',
      oldLabel: '100 %',
      newLabel: '25 %',
      reason: 'back to the study',
      requestId: 'r',
      hash: 'ab'.repeat(32),
    };
    expect(noticeText({ ...base, criticality: 'info' })).toBe('Fade Swap mainnet, setting changed by founder. Default reward share: 100 % -> 25 %. Reason: "back to the study". (v4)');
    expect(noticeText({ ...base, criticality: 'notice' })).toBe(
      'Fade Swap mainnet, setting changed by founder.\nDefault reward share: 100 % -> 25 %.\nReason: "back to the study".\nVersion 4, history in the admin.',
    );
    const important = noticeText({ ...base, criticality: 'important' });
    expect(important).toContain('Fade Swap MAINNET, important setting changed by founder.');
    expect(important).toContain('history head abababababab');
    for (const level of CRITICALITIES) expect(noticeText({ ...base, criticality: level })).not.toMatch(/ALERT|🔴|🚨/);
  });
});

// --- GET /v1/config -----------------------------------------------------------------------------

const routeEnv = (over: Partial<Env> = {}): Env => {
  let n = 0;
  return {
    ...baseVars,
    ALLOWED_ORIGINS: `http://localhost:5173,${DEVNET_DEMO}`,
    NETWORK: 'devnet',
    IP_LIMIT: { limit: async () => ({ success: ++n <= 1000 }) },
    ...over,
  } as unknown as Env;
};

const snap = (over: Partial<Snapshot> = {}): Snapshot => ({ version: 7, updatedAt: new Date(T0).toISOString(), values: { defaultShare: '25' }, ...over });

/** An in-memory `caches.default`. */
const memCache = () => {
  const m = new Map<string, Response>();
  return {
    m,
    cache: {
      match: async (req: Request) => m.get(req.url)?.clone(),
      put: async (req: Request, res: Response) => void m.set(req.url, res.clone()),
    } as unknown as Cache,
  };
};

const deps = (over: Partial<ConfigDeps> = {}): ConfigDeps => ({ snapshot: async () => snap(), edge: null, nowMs: T0, memo: { current: null }, ...over });

const get = (init: { origin?: string; method?: string; inm?: string } = {}, host = 'https://swap-api-devnet.fade.finance') =>
  new Request(`${host}/v1/config`, {
    method: init.method ?? 'GET',
    headers: { ...(init.origin ? { origin: init.origin } : {}), ...(init.inm ? { 'if-none-match': init.inm } : {}) },
  });

describe('GET /v1/config', () => {
  it('answers the registry’s values, the version and the network; never an author or a reason', async () => {
    const res = await handleConfig(get(), routeEnv(), 'ip', deps());
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ schema: 1, network: 'devnet', version: 7, updatedAt: new Date(T0).toISOString(), values: { defaultShare: '25' } });
    expect(res.headers.get('cache-control')).toBe(CACHE_CONTROL);
    expect(res.headers.get('cache-control')).toBe('public, max-age=60, s-maxage=60, stale-while-revalidate=600');
    expect(res.headers.get('etag')).toMatch(/^"v7-[0-9a-f]{16}"$/);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('a stored value out of the enum is served as its default', async () => {
    const res = await handleConfig(get(), routeEnv(), 'ip', deps({ snapshot: async () => snap({ values: { defaultShare: 'all' as never } }) }));
    expect(((await res.json()) as { values: unknown }).values).toEqual({ defaultShare: '100' });
  });

  it.each([
    ['throws', () => Promise.reject(new Error('object reset'))],
    ['does not answer in time', () => new Promise<Snapshot>(() => {})],
  ])('the store %s: the compiled defaults at version 0, still a 200, cached briefly', async (_, snapshot) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      const memo = { current: null as ConfigMemo };
      const p = handleConfig(get(), routeEnv(), 'ip', deps({ snapshot, memo }));
      await vi.advanceTimersByTimeAsync(SNAPSHOT_TIMEOUT_MS + 1);
      const res = await p;
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ schema: 1, network: 'devnet', version: 0, updatedAt: null, values: { defaultShare: '100' } });
      expect(res.headers.get('cache-control')).toBe('public, max-age=10');
      expect(memo.current?.fallback).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('If-None-Match with the current ETag is a 304 without a body', async () => {
    const first = await handleConfig(get(), routeEnv(), 'ip', deps());
    const etag = first.headers.get('etag')!;
    const res = await handleConfig(get({ inm: etag }), routeEnv(), 'ip', deps());
    expect(res.status).toBe(304);
    expect(await res.text()).toBe('');
    expect(res.headers.get('etag')).toBe(etag);
    expect((await handleConfig(get({ inm: '"v6-0000000000000000"' }), routeEnv(), 'ip', deps())).status).toBe(200);
  });

  it('the ETag changes with the version and with the body', async () => {
    const a = (await handleConfig(get(), routeEnv(), 'ip', deps())).headers.get('etag');
    const b = (await handleConfig(get(), routeEnv(), 'ip', deps({ snapshot: async () => snap({ version: 8 }) }))).headers.get('etag');
    const c = (await handleConfig(get(), routeEnv(), 'ip', deps({ snapshot: async () => snap({ values: { defaultShare: '50' } }) }))).headers.get('etag');
    expect(new Set([a, b, c]).size).toBe(3);
  });

  it('keeps one answer per isolate for 30 s, then reads the store again', async () => {
    const memo = { current: null as ConfigMemo };
    const snapshot = vi.fn(async () => snap());
    await handleConfig(get(), routeEnv(), 'ip', deps({ snapshot, memo }));
    await handleConfig(get(), routeEnv(), 'ip', deps({ snapshot, memo, nowMs: T0 + MEMO_TTL_MS - 1 }));
    expect(snapshot).toHaveBeenCalledTimes(1);
    await handleConfig(get(), routeEnv(), 'ip', deps({ snapshot, memo, nowMs: T0 + MEMO_TTL_MS }));
    expect(snapshot).toHaveBeenCalledTimes(2);
  });

  it('the fallback is kept 5 s only, and never in the colo’s cache', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const memo = { current: null as ConfigMemo };
    const { cache, m } = memCache();
    const snapshot = vi.fn(() => Promise.reject(new Error('down')));
    await handleConfig(get(), routeEnv(), 'ip', deps({ snapshot, memo, edge: cache }));
    expect(m.size).toBe(0);
    await handleConfig(get(), routeEnv(), 'ip', deps({ snapshot, memo, edge: cache, nowMs: T0 + FALLBACK_TTL_MS }));
    expect(snapshot).toHaveBeenCalledTimes(2);
  });

  it('a fresh isolate is served from the colo’s cache, one key per host whatever the caller sent', async () => {
    const { cache, m } = memCache();
    const first = await handleConfig(get({ origin: DEVNET_DEMO }), routeEnv(), 'ip', deps({ edge: cache }));
    expect([...m.keys()]).toEqual(['https://swap-api-devnet.fade.finance/v1/config']);
    const snapshot = vi.fn(async () => snap({ version: 99 }));
    const res = await handleConfig(get(), routeEnv(), 'ip', deps({ edge: cache, snapshot }));
    expect(snapshot).not.toHaveBeenCalled();
    expect(await res.text()).toBe(await first.text());
    expect(res.headers.get('etag')).toBe(first.headers.get('etag'));
  });

  it('CORS on devnet: an allowed origin is echoed, another gets none; a preflight is answered', async () => {
    const ok = await handleConfig(get({ origin: DEVNET_DEMO }), routeEnv(), 'ip', deps());
    expect(ok.headers.get('access-control-allow-origin')).toBe(DEVNET_DEMO);
    expect(ok.headers.get('vary')).toBe('Origin');
    const other = await handleConfig(get({ origin: 'https://evil.test' }), routeEnv(), 'ip', deps());
    expect(other.status).toBe(200);
    expect(other.headers.get('access-control-allow-origin')).toBeNull();
    const pre = await handleConfig(get({ origin: DEVNET_DEMO, method: 'OPTIONS' }), routeEnv(), 'ip', deps());
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-methods')).toBe('GET');
  });

  it('no CORS on mainnet (same origin as the app), even for a listed origin', async () => {
    const env = routeEnv({ NETWORK: 'mainnet', ALLOWED_ORIGINS: 'https://swap.fade.finance' });
    const res = await handleConfig(get({ origin: 'https://swap.fade.finance' }, 'https://swap.fade.finance'), env, 'ip', deps());
    expect(res.status).toBe(200);
    expect(((await res.json()) as { network: string }).network).toBe('mainnet');
    for (const h of ['access-control-allow-origin', 'vary']) expect(res.headers.get(h)).toBeNull();
    expect((await handleConfig(get({ origin: 'https://swap.fade.finance', method: 'OPTIONS' }, 'https://swap.fade.finance'), env, 'ip', deps())).status).toBe(405);
  });

  it('GET and HEAD only; rate limited before the store; a Worker without a network serves nothing', async () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const res = await handleConfig(get({ method }), routeEnv(), 'ip', deps());
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('GET');
    }
    const head = await handleConfig(get({ method: 'HEAD' }), routeEnv(), 'ip', deps());
    expect(head.status).toBe(200);
    const snapshot = vi.fn(async () => snap());
    const limited = await handleConfig(get(), routeEnv({ IP_LIMIT: { limit: async () => ({ success: false }) } } as Partial<Env>), 'ip', deps({ snapshot }));
    expect(limited.status).toBe(429);
    expect(snapshot).not.toHaveBeenCalled();
    expect((await handleConfig(get(), routeEnv({ NETWORK: undefined }), 'ip', deps({ snapshot }))).status).toBe(503);
    expect(configNetwork({ NETWORK: 'Mainnet' })).toBeNull();
  });

  it('the Worker routes /v1/config to its AppConfig object, and nothing writes through fetch', async () => {
    const { store } = newStore();
    const names: string[] = [];
    const env = routeEnv({
      APP_CONFIG: {
        idFromName: (n: string) => (names.push(n), n),
        get: () => ({ snapshot: async () => store.snapshot() }),
      },
    } as unknown as Partial<Env>);
    const res = await worker.fetch(new Request('https://swap-api-devnet.fade.finance/v1/config'), env as never);
    expect(res.status).toBe(200);
    expect(names).toEqual(['config']);
    expect(((await res.json()) as { values: unknown }).values).toEqual({ defaultShare: '100' });
    const post = await worker.fetch(new Request('https://swap-api-devnet.fade.finance/v1/config', { method: 'POST', body: '{}' }), env as never);
    expect(post.status).toBe(405);
  });
});

// --- ConfigAdmin --------------------------------------------------------------------------------

describe('ConfigAdmin: the founder’s assertion', () => {
  it('a valid assertion of a listed editor passes; the author is its e-mail, lowercased', async () => {
    const { pair, deps: d } = await setup();
    const token = await sign(pair.privateKey, claims({ email: ' Founder@Fade.Test ' }));
    expect(await verifyAssertion(token, accessEnv(), d)).toEqual({ ok: true, email: FOUNDER });
  });

  it('refuses a missing, malformed, forged, expired, early, foreign or unlisted assertion', async () => {
    const { pair, deps: d, token } = await setup();
    const other = await keyPair();
    const nowS = Math.floor(T0 / 1000);
    const cases: [unknown, string][] = [
      [undefined, 'no-assertion'],
      ['', 'no-assertion'],
      ['a.b', 'bad-assertion'],
      ['x'.repeat(9000), 'bad-assertion'],
      [`${token.split('.').slice(0, 2).join('.')}.${b64url('forged')}`, 'bad-assertion'],
      [await sign(other.privateKey, claims()), 'bad-assertion'],
      [await sign(pair.privateKey, claims(), { alg: 'HS256', kid: 'k1' }), 'bad-assertion'],
      [await sign(pair.privateKey, claims(), { alg: 'RS256', kid: 'unknown' }), 'bad-assertion'],
      [await sign(pair.privateKey, claims({ exp: nowS })), 'bad-assertion'],
      [await sign(pair.privateKey, claims({ nbf: nowS + 60 })), 'bad-assertion'],
      [await sign(pair.privateKey, claims({ aud: ['another-application-aud'] })), 'bad-assertion'],
      [await sign(pair.privateKey, claims({ iss: 'https://other.cloudflareaccess.com' })), 'bad-assertion'],
      [await sign(pair.privateKey, claims({ email: undefined })), 'no-email'],
      [await sign(pair.privateKey, claims({ email: OTHER })), 'email-not-allowed'],
    ];
    for (const [assertion, reason] of cases) expect([reason, await verifyAssertion(assertion, accessEnv(), d)]).toEqual([reason, { ok: false, reason }]);
  });

  it('fails closed without its team, audience or editors, and when the key set cannot be fetched', async () => {
    const { deps: d, token } = await setup();
    for (const over of [{ ACCESS_TEAM_DOMAIN: '' }, { ACCESS_TEAM_DOMAIN: 'evil.example.com' }, { ACCESS_AUD: undefined }, { CONFIG_EDITORS: ' , ' }]) {
      expect(await verifyAssertion(token, accessEnv(over), d)).toEqual({ ok: false, reason: 'not-configured' });
    }
    const down: AccessDeps = { now: () => T0, keys: () => new JwksSource(TEAM, () => Promise.reject(new Error('down')), () => T0) };
    expect(await verifyAssertion(token, accessEnv(), down)).toEqual({ ok: false, reason: 'jwks-unavailable' });
  });

  it('fetches the key set with redirect "manual" (workerd refuses "error") and refuses any 3xx', async () => {
    const { pair, token } = await setup();
    const jwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
    const jwks = { keys: [{ kty: 'RSA', kid: 'k1', n: jwk.n, e: jwk.e, alg: 'RS256', use: 'sig' }] };
    const seen: { url: string; redirect: string | undefined }[] = [];
    let answer = (): Response => Response.json(jwks);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      seen.push({ url: String(input), redirect: init?.redirect });
      return answer();
    });
    const live = (): AccessDeps => ({ now: () => T0, keys: () => new JwksSource(TEAM, fetchAccessJwks, () => T0) });

    expect(await fetchAccessJwks(TEAM)).toEqual(jwks);
    expect(seen).toEqual([{ url: `https://${TEAM}/cdn-cgi/access/certs`, redirect: 'manual' }]);
    expect(await verifyAssertion(token, accessEnv(), live())).toEqual({ ok: true, email: FOUNDER });

    for (const status of [301, 302, 307, 308]) {
      answer = () => new Response(JSON.stringify(jwks), { status, headers: { location: 'https://evil.example.com/certs', 'content-type': 'application/json' } });
      await expect(fetchAccessJwks(TEAM)).rejects.toThrow(`the key set redirected (${status})`);
      expect(await verifyAssertion(token, accessEnv(), live())).toEqual({ ok: false, reason: 'jwks-unavailable' });
    }
    answer = () => Object.defineProperty(new Response(JSON.stringify(jwks)), 'type', { value: 'opaqueredirect' });
    await expect(fetchAccessJwks(TEAM)).rejects.toThrow('the key set redirected');
    expect(seen.every((r) => r.redirect === 'manual')).toBe(true);
  });

  it('keeps only RS256 signing keys of 2048 bits or more from the key set', () => {
    const n2048 = b64url(new Uint8Array(256).fill(1));
    const n1024 = b64url(new Uint8Array(128).fill(1));
    expect(
      rs256Keys({
        keys: [
          { kty: 'RSA', kid: 'a', n: n2048, e: 'AQAB' },
          { kty: 'RSA', kid: 'short', n: n1024, e: 'AQAB' },
          { kty: 'EC', kid: 'ec', x: 'x', y: 'y' },
          { kty: 'RSA', kid: 'enc', n: n2048, e: 'AQAB', use: 'enc' },
          { kty: 'RSA', kid: 'ps', n: n2048, e: 'AQAB', alg: 'PS256' },
        ],
      }).map((k) => k.kid),
    ).toEqual(['a']);
    expect(() => rs256Keys({})).toThrow();
  });
});

describe('ConfigAdmin: update and read', () => {
  const request = (over: Record<string, unknown> = {}) => ({
    network: 'devnet',
    key: 'defaultShare',
    value: 'random',
    expectedVersion: 0,
    requestId: '3f0c1d9e-1111-4222-8333-944455556666',
    reason: 'study on devnet',
    ...over,
  });

  it('a change by a verified founder: its summary, criticality and notice for Fade admin, logged without the e-mail or the reason', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { deps: d, token } = await setup();
    const r = await configUpdate(accessEnv(), d, token, request());
    expect(r).toMatchObject({ ok: true, replayed: false, version: 1, change: { actor: FOUNDER, criticality: 'info', old: '100', new: 'random', network: 'devnet' } });
    expect(log).toHaveBeenCalledTimes(1);
    const line = String(log.mock.calls[0]![0]);
    expect(JSON.parse(line)).toEqual({ route: 'ConfigAdmin.update', network: 'devnet', status: 200, version: 1 });
    for (const secret of [FOUNDER, 'study on devnet', token]) expect(line).not.toContain(secret);
  });

  it('strict validation: an invalid enum, an unknown key, an unknown field, a bad version, id or reason is a 400; another network too', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { deps: d, token, store } = await setup();
    const bad: [Record<string, unknown> | unknown, string][] = [
      [request({ value: 'full' }), 'bad-request'],
      [request({ value: 100 }), 'bad-request'],
      [request({ key: 'banner' }), 'bad-request'],
      [request({ key: '__proto__' }), 'bad-request'],
      [request({ author: 'someone@else.test' }), 'bad-request'],
      [request({ expectedVersion: -1 }), 'bad-request'],
      [request({ expectedVersion: '0' }), 'bad-request'],
      [request({ expectedVersion: 1.5 }), 'bad-request'],
      [request({ requestId: 'short' }), 'bad-request'],
      [request({ requestId: 'has spaces in it' }), 'bad-request'],
      [request({ reason: 'ok' }), 'bad-request'],
      [request({ reason: '\u0000\u0001  ' }), 'bad-request'],
      [request({ reason: 'x'.repeat(281) }), 'bad-request'],
      [request({ reason: 12345 }), 'bad-request'],
      [request({ network: 'mainnet' }), 'network-mismatch'],
      [null, 'bad-request'],
      [[request()], 'bad-request'],
      [{ ...request(), pad: 'x'.repeat(5000) }, 'bad-request'],
    ];
    for (const [req, error] of bad) {
      const r = await configUpdate(accessEnv(), d, token, req);
      expect([req, r]).toMatchObject([req, { ok: false, status: 400, error }]);
    }
    expect(store.snapshot().version).toBe(0);
  });

  it('keeps a reason as plain text: control characters stripped, ends trimmed', () => {
    const r = parseChangeRequest(request({ reason: '  line one\nline two\u2028  ' }), 'devnet');
    expect(r).toMatchObject({ reason: 'line oneline two' });
    const spoof = parseChangeRequest(request({ reason: 'ok \u202eenil\u202c\u200b\u2066x\u2069\ufeff' }), 'devnet');
    expect(spoof).toMatchObject({ reason: 'ok enilx' });
  });

  it('a stale expectedVersion is a 409; the same requestId twice changes once and says it was replayed', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { deps: d, token, store } = await setup();
    const first = await configUpdate(accessEnv(), d, token, request());
    const again = await configUpdate(accessEnv(), d, token, request());
    expect(again).toEqual({ ...first, replayed: true });
    const stale = await configUpdate(accessEnv(), d, token, request({ value: '50', requestId: 'another-request-0002' }));
    expect(stale).toMatchObject({ ok: false, status: 409, error: 'version-conflict', version: 1 });
    expect(store.history()).toHaveLength(1);
  });

  it('refuses without a valid assertion before reading the request or the store', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { pair, deps: d } = await setup();
    const store = vi.fn();
    const guarded = { ...d, store } as unknown as ConfigAdminDeps;
    const guardian = await sign(pair.privateKey, claims({ email: OTHER }));
    for (const assertion of [undefined, 'not.a.jwt', guardian]) {
      expect(await configUpdate(accessEnv(), guarded, assertion, request())).toMatchObject({ ok: false, status: 403, error: 'access-refused', version: null });
      expect(await configRead(accessEnv(), guarded, assertion)).toMatchObject({ ok: false, status: 403, error: 'access-refused' });
    }
    expect(await configUpdate(accessEnv({ ACCESS_AUD: undefined }), guarded, guardian, request())).toMatchObject({ ok: false, status: 503, error: 'not-configured' });
    expect(await configUpdate(accessEnv({ NETWORK: undefined }), guarded, guardian, request())).toMatchObject({ ok: false, status: 503, error: 'not-configured' });
    expect(store).not.toHaveBeenCalled();
  });

  it('read: the values, the registry with each level, the newest history first and the chain’s check', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { deps: d, token } = await setup();
    await configUpdate(accessEnv(), d, token, request());
    await configUpdate(accessEnv(), d, token, request({ value: '100', expectedVersion: 1, requestId: 'back-to-full-0002' }));
    const r = await configRead(accessEnv(), d, token);
    if (!r.ok) throw new Error('refused');
    expect(r.config).toMatchObject({ network: 'devnet', version: 2, values: { defaultShare: '100' }, chain: { ok: true, rows: 2, brokenAtSeq: null } });
    expect(r.config.history.map((h) => [h.version, h.old, h.new, h.actor])).toEqual([
      [2, 'random', '100', FOUNDER],
      [1, '100', 'random', FOUNDER],
    ]);
    expect(r.config.registry).toEqual([
      {
        key: 'defaultShare',
        label: 'Default reward share',
        criticality: 'info',
        default: '100',
        values: [
          { value: 'random', label: 'random per wallet' },
          { value: '10', label: '10 %' },
          { value: '25', label: '25 %' },
          { value: '50', label: '50 %' },
          { value: '100', label: '100 %' },
        ],
      },
    ]);
    expect((await configRead(accessEnv(), d, token, { limit: 1 })).ok && true).toBe(true);
    expect(await configRead(accessEnv(), d, token, { limit: 0 })).toMatchObject({ ok: false, status: 400 });
    expect(await configRead(accessEnv(), d, token, { limit: 51 })).toMatchObject({ ok: false, status: 400 });
  });
});

describe('the money path never reads the settings', () => {
  it('only the entry point and src/appConfig/ import the settings or their registry', () => {
    const src = new URL('../src/', import.meta.url);
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'));
    // any static or dynamic import, from any depth, of src/appConfig/ or the registry
    const reads = /(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"](?:(?:\.{1,2}\/)+(?:[\w.-]+\/)*appConfig(?:\/[^'"]*)?|@swapback\/app-config(?:\/[^'"]*)?)['"]/;
    const readers = files.filter((f) => reads.test(readFileSync(new URL(f, src), 'utf8'))).map((f) => f.replace(/\\/g, '/'));
    expect(readers.filter((f) => !f.startsWith('appConfig/')).sort()).toEqual(['config.ts', 'index.ts']);
    // config.ts names the Durable Object's type for its binding, nothing else
    const env = readFileSync(new URL('config.ts', src), 'utf8').replace("APP_CONFIG: DurableObjectNamespace<import('./appConfig/durableObject').AppConfig>;", '');
    expect(reads.test(env)).toBe(false);
    for (const planted of [
      "import { x } from '../appConfig/route';",
      "const m = await import('./appConfig/store');",
      "import { APP_CONFIG } from '@swapback/app-config';",
      "import type { Env } from '../../appConfig';",
    ])
      expect([planted, reads.test(planted)]).toEqual([planted, true]);
    expect(reads.test("import { handle } from './handler';")).toBe(false);
  });
});
