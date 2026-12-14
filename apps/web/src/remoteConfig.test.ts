// The app's settings client (remoteConfig.ts): each key parsed on its own, a failure or a slow
// Worker never in the way, the last good answer kept a day on the device, and nothing on the money
// path reading it.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CACHE_TTL_MS, COMPILED_CONFIG, FETCH_TIMEOUT_MS, fetchConfig, parseConfigAnswer, readCachedConfig, refreshConfig, startingConfig } from './remoteConfig';
import { memoryStorage } from './testStorage';

const answer = (body: unknown, status = 200): typeof fetch => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
const doc = (values: unknown, version = 7) => ({ schema: 1, network: 'devnet', version, updatedAt: '2026-12-09T10:00:00Z', values });

beforeEach(() => vi.stubGlobal('localStorage', memoryStorage()));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the settings answer', () => {
  it('reads each key on its own: a value out of its enum or missing takes its default, an unknown key is dropped', () => {
    expect(parseConfigAnswer(doc({ defaultShare: '25' }))).toEqual({ values: { defaultShare: '25' }, version: 7 });
    expect(parseConfigAnswer(doc({ defaultShare: '75', banner: 'hi' }))).toEqual({ values: { defaultShare: '100' }, version: 7 });
    expect(parseConfigAnswer(doc({}))).toEqual({ values: { defaultShare: '100' }, version: 7 });
    expect(parseConfigAnswer(doc(null, 0))).toEqual({ values: { defaultShare: '100' }, version: 0 });
  });

  it('is no answer without a version', () => {
    for (const body of [null, 'x', [], {}, { version: '7', values: {} }, { version: -1, values: {} }, { version: 1.5, values: {} }]) expect(parseConfigAnswer(body)).toBeNull();
  });
});

describe('fetchConfig', () => {
  it('keeps a good answer on the device, under the network’s own key', async () => {
    expect(await fetchConfig('/v1/config', 'devnet', answer(doc({ defaultShare: 'random' }, 3)), () => 1_000)).toEqual({ values: { defaultShare: 'random' }, version: 3 });
    expect(JSON.parse(localStorage.getItem('swapback.config.v1.devnet')!)).toEqual({ values: { defaultShare: 'random' }, version: 3, savedAt: 1_000 });
    expect(localStorage.getItem('swapback.config.v1.mainnet')).toBeNull();
  });

  it('is null, and keeps nothing, on an error status, a body that is not JSON, or a failed request', async () => {
    expect(await fetchConfig('/v1/config', 'mainnet', answer(doc({ defaultShare: '10' }), 503))).toBeNull();
    expect(await fetchConfig('/v1/config', 'mainnet', (async () => new Response('<!doctype html>', { status: 200 })) as unknown as typeof fetch)).toBeNull();
    expect(await fetchConfig('/v1/config', 'mainnet', (async () => Promise.reject(new TypeError('offline'))) as unknown as typeof fetch)).toBeNull();
    expect(localStorage.length).toBe(0);
  });

  it('is null, and keeps nothing, on the Worker’s fallback (version 0): the device’s copy of a real version stays', async () => {
    localStorage.setItem('swapback.config.v1.mainnet', JSON.stringify({ values: { defaultShare: '25' }, version: 5, savedAt: 1_000 }));
    expect(await fetchConfig('/v1/config', 'mainnet', answer(doc({ defaultShare: '100' }, 0)), () => 2_000)).toBeNull();
    expect(readCachedConfig('mainnet', 2_000)).toEqual({ values: { defaultShare: '25' }, version: 5 });
  });

  it(`gives up after ${FETCH_TIMEOUT_MS} ms`, async () => {
    vi.useFakeTimers();
    let aborted = false;
    const slow = ((_: string, init: RequestInit) =>
      new Promise((_resolve, reject) =>
        init.signal!.addEventListener('abort', () => {
          aborted = true;
          reject(new DOMException('aborted', 'AbortError'));
        }),
      )) as unknown as typeof fetch;
    const read = fetchConfig('/v1/config', 'mainnet', slow);
    await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS - 1);
    expect(aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await read).toBeNull();
    expect(aborted).toBe(true);
  });
});

describe('the device’s copy', () => {
  it('starts the app for a day, then the compiled defaults do', () => {
    localStorage.setItem('swapback.config.v1.mainnet', JSON.stringify({ values: { defaultShare: '50' }, version: 4, savedAt: 10_000 }));
    expect(readCachedConfig('mainnet', 10_000 + CACHE_TTL_MS - 1)).toEqual({ values: { defaultShare: '50' }, version: 4 });
    expect(readCachedConfig('mainnet', 10_000 + CACHE_TTL_MS)).toBeNull();
    // a copy from the future (a clock set back) is not trusted either
    expect(readCachedConfig('mainnet', 9_999)).toBeNull();
    expect(readCachedConfig('devnet', 10_000)).toBeNull();
  });

  it('is read again key by key, and a broken copy is none', () => {
    localStorage.setItem('swapback.config.v1.devnet', JSON.stringify({ values: { defaultShare: 'all' }, version: 2, savedAt: 1 }));
    expect(readCachedConfig('devnet', 2)).toEqual({ values: { defaultShare: '100' }, version: 2 });
    localStorage.setItem('swapback.config.v1.devnet', '{');
    expect(readCachedConfig('devnet', 2)).toBeNull();
    localStorage.setItem('swapback.config.v1.devnet', JSON.stringify({ values: {}, version: 'x', savedAt: 1 }));
    expect(readCachedConfig('devnet', 2)).toBeNull();
  });

  it('starts the app at once; without a copy, or in the simulation, the compiled defaults (100 %)', () => {
    expect(startingConfig('mainnet', '/v1/config')).toBe(COMPILED_CONFIG);
    expect(COMPILED_CONFIG).toEqual({ values: { defaultShare: '100' }, version: null });
    localStorage.setItem('swapback.config.v1.mainnet', JSON.stringify({ values: { defaultShare: '25' }, version: 9, savedAt: Date.now() }));
    expect(startingConfig('mainnet', '/v1/config')).toEqual({ values: { defaultShare: '25' }, version: 9 });
    expect(startingConfig('mainnet', null)).toBe(COMPILED_CONFIG);
  });

  it('the simulation asks nothing', async () => {
    const f = vi.fn();
    expect(await refreshConfig('simulated', null, f as unknown as typeof fetch)).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });
});

const src = fileURLToPath(new URL('.', import.meta.url)).replace(/\/$/, '');
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(f) && !/\.test\.tsx?$/.test(f) ? [p] : [];
  });

describe('the settings never reach the money path', () => {
  it('no engine file but the share choice imports them, and that one only for their type', () => {
    const engine = files(join(src, 'engine'));
    for (const f of ['compose.ts', 'verify.ts', 'entryPlan.ts', 'live/jupiterCheck.ts', 'live/preflight.ts', 'live/effects.ts', 'live/engine.ts']) expect(engine).toContain(join(src, 'engine', f));
    const importers = engine.filter((f) => /from ['"](?:[^'"]*\/remoteConfig|@swapback\/app-config)['"]/.test(readFileSync(f, 'utf8')));
    expect(importers.map((f) => relative(src, f))).toEqual(['engine/shapeChoice.ts']);
    for (const line of readFileSync(join(src, 'engine/shapeChoice.ts'), 'utf8').split('\n').filter((l) => /remoteConfig|app-config/.test(l) && /^import/.test(l))) expect(line).toMatch(/^import type /);
  });
});
