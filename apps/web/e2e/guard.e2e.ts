// The suite's own guards (e2e/fixtures.ts), shown to bite: a request or a WebSocket that leaves the
// app's origin unanswered is aborted and fails its test (a planted leak), what the server would
// forward to Fade counts as leaving, a test's route answers, the page starts on the fixed clock,
// Chrome resolves no host but localhost, and every spec takes `test` from fixtures.ts, so none runs
// without them.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { FONTS_STYLESHEET, T0, describeLeak, expect, leakFailure, test } from './fixtures.ts';
import { RESOLVER_RULE } from './mode.ts';
import config from '../playwright.config.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

/** A page on the app's origin that asks nothing else: the favicon, not the app. */
const onOrigin = (page: Page) => page.goto('/favicon.svg');

/** Asks `url` from the page; true when an answer came, false when the request failed. */
const reached = (page: Page, url: string) =>
  page.evaluate(
    (u) =>
      fetch(u, { mode: 'no-cors' }).then(
        () => true,
        () => false,
      ),
    url,
  );

/** Opens a WebSocket from the page; resolves how it ended: "open" or "closed". */
const socket = (page: Page, url: string) =>
  page.evaluate(
    (u) =>
      new Promise<string>((done) => {
        const ws = new WebSocket(u);
        ws.onopen = () => done('open');
        ws.onclose = () => done('closed');
      }),
    url,
  );

test('aborts each request and socket off the origin that no route answers, and names it', async ({ page, network }) => {
  await onOrigin(page);
  expect(await reached(page, 'https://leak.invalid/x')).toBe(false);
  expect(await reached(page, 'https://lite-api.jup.ag/tokens/v2/search?query=SOL')).toBe(false);
  expect(await reached(page, 'https://fonts.googleapis.com/css2?family=Lobster')).toBe(false);
  expect(await reached(page, '/fade-api/v1/faucet')).toBe(false);
  expect(await socket(page, 'wss://leak.invalid/socket')).toBe('closed');
  const origin = new URL(page.url()).origin;
  expect([...network.leaks].sort()).toEqual(
    [
      'GET https://leak.invalid/x',
      'GET https://lite-api.jup.ag/tokens/v2/search?query=SOL (Jupiter, unrouted)',
      "GET https://fonts.googleapis.com/css2?family=Lobster (Google Fonts, not the app's stylesheet)",
      `GET ${origin}/fade-api/v1/faucet`,
      'WebSocket wss://leak.invalid/socket',
    ].sort(),
  );
  expect(leakFailure(network.leaks)?.message).toMatch(/outside the app's origin.*\(5\)/s);
  // read and checked here: emptied so that this test ends green (the next one keeps its leak)
  network.leaks.length = 0;
});

test('fails the test that let a request leave (a planted leak)', async ({ page }) => {
  // the body passes; the guard fails the test when it ends, which is the failure expected here
  test.fail();
  await onOrigin(page);
  expect(await reached(page, 'https://leak.invalid/planted')).toBe(false);
});

test("lets a test's own route answer, answers the app's fonts stylesheet empty, and nothing else", async ({ page, network }) => {
  await page.route('https://api.example.invalid/answered', (route) => route.fulfill({ status: 200, body: 'ok' }));
  await onOrigin(page);
  expect(await reached(page, 'https://api.example.invalid/answered')).toBe(true);
  // the stylesheet the guard answers is the one the app links
  expect(readFileSync(join(HERE, '../index.html'), 'utf8')).toContain(`href="${FONTS_STYLESHEET}"`);
  expect(await page.evaluate((u) => fetch(u).then((r) => r.text()), FONTS_STYLESHEET)).toBe('');
  expect(network.leaks).toEqual([]);
  expect(leakFailure(network.leaks)).toBeNull();
  expect(describeLeak('GET', 'https://api.fade.finance/v1/stats')).toBe('GET https://api.fade.finance/v1/stats (Fade, unrouted)');
});

test("starts the page on the suite's fixed time, whatever the machine's date", async ({ page }) => {
  await onOrigin(page);
  const now = await page.evaluate(() => Date.now());
  expect(now).toBeGreaterThanOrEqual(T0);
  expect(now).toBeLessThan(T0 + test.info().timeout);
  expect(new Date(now).toISOString().slice(0, 10)).toBe('2026-12-01');
});

test('lets Chrome resolve no host name but localhost', () => {
  expect(RESOLVER_RULE).toBe('MAP * ~NOTFOUND, EXCLUDE localhost');
  expect(test.info().project.use.launchOptions?.args).toContain(`--host-resolver-rules=${RESOLVER_RULE}`);
});

/** A spec that reads the guard's record, under any name: only guard.e2e.ts may. */
const READS_RECORD = /[{,]\s*network\s*[:,}]|\.network\b|\[\s*["'`]network["'`]\s*\]/;

test("finds a spec that reads the guard's record, however it names it", () => {
  for (const reads of [
    'async ({ page, network }) => {',
    'async ({ network, page }) => {',
    'async ({ page, network: n }) => { n.leaks.length = 0; }',
    'async (fixtures) => { fixtures.network.leaks.length = 0; }',
    'async (f) => { f["network"].leaks.length = 0; }',
  ])
    expect(reads).toMatch(READS_RECORD);
  for (const prose of ['// the page reaches the network, then', 'networkIdle']) expect(prose).not.toMatch(READS_RECORD);
});

test("holds every spec to the suite's test, so none runs without the guard and the clock", () => {
  const specs = readdirSync(HERE).filter((f) => f.endsWith('.e2e.ts'));
  expect(specs).toEqual(expect.arrayContaining(['guard.e2e.ts', 'wallet.e2e.ts', 'simulated.e2e.ts', 'simulated-swap.e2e.ts', 'mainnet-stub.e2e.ts', 'live.e2e.ts', 'live-states.e2e.ts']));
  for (const f of specs) {
    const src = readFileSync(join(HERE, f), 'utf8');
    // a value import from Playwright itself (types only are fine) would bypass fixtures.ts
    const direct = [...src.matchAll(/^import\s+(?!type\b)[^;]*from\s+'@playwright\/test';/gm)];
    expect(direct.map((m) => m[0]), f).toEqual([]);
    expect(src, f).toMatch(/^import\s+\{[^}]*\btest\b[^}]*\}\s+from\s+'\.\/fixtures\.ts';/m);
    if (f !== 'guard.e2e.ts') expect(src, f).not.toMatch(READS_RECORD);
  }
});

test('runs every spec in at least one project, and transaction specs on desktop only', () => {
  const specs = readdirSync(HERE).filter((f) => f.endsWith('.e2e.ts'));
  const matched = (f: string) => (config.projects ?? []).filter((p) => ([] as unknown[]).concat(p.testMatch ?? []).includes(f)).map((p) => p.name);
  for (const f of specs) expect(matched(f), f).not.toEqual([]);
  for (const f of ['simulated-swap.e2e.ts', 'wallet.e2e.ts', 'guard.e2e.ts']) expect(matched(f), f).toEqual(['simulated']);
  expect(matched('simulated.e2e.ts')).toEqual(['simulated', 'simulated-phone']);
  expect(matched('mainnet-stub.e2e.ts')).toEqual(['mainnet-stub', 'mainnet-stub-phone']);
  // the links back to Fade, on both bundles a visitor meets
  expect(matched('fade-links.e2e.ts')).toEqual(['mainnet-stub', 'mainnet-stub-phone', 'devnet', 'devnet-phone']);
  for (const f of ['live.e2e.ts', 'live-states.e2e.ts']) expect(matched(f), f).toEqual(['mainnet-live']);
  expect(config.retries).toBe(0);
  expect(config.forbidOnly).toBe(true);
});

test('the test wallet ships in no bundle: no app source imports e2e/, and none of dist-stub, dist-e2e and dist carries any of it', () => {
  const sources = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? sources(join(dir, d.name)) : /\.tsx?$/.test(d.name) ? [join(dir, d.name)] : []));
  for (const f of sources(join(HERE, '../src'))) expect(readFileSync(f, 'utf8'), f).not.toMatch(/from\s+['"][./]*e2e\//);
  // the bundles the mainnet-stub, mainnet-live and devnet projects serve, as the gate built them
  for (const dist of ['dist-stub', 'dist-e2e', 'dist']) {
    const assets = join(HERE, '..', dist, 'assets');
    const bundle = readdirSync(assets).filter((f) => f.endsWith('.js')).map((f) => readFileSync(join(assets, f), 'utf8')).join('\n');
    expect(bundle.length, dist).toBeGreaterThan(0);
    for (const marker of ['E2E Test Wallet', '__swapE2eWallet', 'The e2e test wallet', 'e2e-quote-token']) expect(bundle, dist).not.toContain(marker);
  }
});
