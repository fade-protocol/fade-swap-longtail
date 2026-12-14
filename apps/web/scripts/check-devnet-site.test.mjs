import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FADE_PROGRAM_ADDRESS } from '@swapback/fade';
import { DEVNET } from '../src/engine/devnet/network.ts';
import { TOKEN_SWAP_PROGRAM } from '../src/engine/devnet/pool.ts';
import { DEVNET_MARKERS, DEVNET_SITE_DOMAIN, DEVNET_SITE_WORKER, checkDevnetBundle, checkDevnetConfig, readWrangler } from './check-devnet-site.mjs';

const here = import.meta.dirname;
const config = readWrangler(readFileSync(join(here, '..', 'wrangler.devnet.jsonc'), 'utf8'));
const MAINNET_PROGRAM = JSON.parse(readFileSync(join(here, '..', 'mainnet-values.json'), 'utf8')).VITE_MAINNET_FADE_PROGRAM;
const apiConfig = readWrangler(readFileSync(join(here, '..', '..', 'api', 'wrangler.jsonc'), 'utf8'));

const js = (text) => [{ name: 'assets/index.js', text }];
/** What a devnet bundle names: the markers, as string literals. */
const DEVNET_JS = DEVNET_MARKERS.map(([, s], i) => `const m${i}="${s}";`).join('');

describe('the devnet demo configuration (wrangler.devnet.jsonc)', () => {
  it('is the Worker swapback-devnet, static files of ./dist on workers.dev and swap-devnet.fade.finance with an index.html fallback, nothing else', () => {
    expect(checkDevnetConfig(config)).toEqual([]);
    expect(config.name).toBe('swapback-devnet');
    expect(DEVNET_SITE_DOMAIN).toBe('swap-devnet.fade.finance');
    expect(config.routes).toEqual([{ pattern: 'swap-devnet.fade.finance', custom_domain: true }]);
    expect(config.assets).toEqual({ directory: './dist', not_found_handling: 'single-page-application' });
    expect(config.workers_dev).toBe(true);
    expect(config.main).toBeUndefined();
    expect(config.env).toBeUndefined();
  });

  it('names none of the API Workers', () => {
    const api = [apiConfig.name, apiConfig.env.devnet.name, apiConfig.env.mainnet.name];
    expect(api).not.toContain(DEVNET_SITE_WORKER);
    for (const name of api) expect(checkDevnetConfig({ ...config, name })).toEqual([`the configuration names Worker '${name}', not 'swapback-devnet'`]);
  });

  it.each([
    ['main', { main: 'src/index.ts' }],
    ['env', { env: { mainnet: { name: 'swapback-devnet' } } }],
    ['route', { route: 'swap.fade.finance/*' }],
    ['vars', { vars: { NETWORK: 'mainnet' } }],
    ['durable_objects', { durable_objects: { bindings: [] } }],
  ])('refuses a configuration that sets %s', (key, extra) => {
    expect(checkDevnetConfig({ ...config, ...extra })).toContain(`the configuration sets '${key}': the devnet demo is static files on workers.dev and swap-devnet.fade.finance only`);
  });

  const domain = { pattern: 'swap-devnet.fade.finance', custom_domain: true };
  it.each([
    ['mainnet\'s hostname', [{ pattern: 'swap.fade.finance', custom_domain: true }]],
    ['mainnet\'s hostname beside its own', [domain, { pattern: 'swap.fade.finance', custom_domain: true }]],
    ['its own hostname twice', [domain, domain]],
    ['the API Worker\'s hostname', [{ pattern: 'swap-api-devnet.fade.finance', custom_domain: true }]],
    ['a zone route on mainnet\'s hostname', [{ pattern: 'swap.fade.finance/*', zone_name: 'fade.finance' }]],
    ['a zone route on its own hostname', [{ pattern: 'swap-devnet.fade.finance/*', zone_name: 'fade.finance' }]],
    ['its hostname with a zone besides', [{ ...domain, zone_name: 'fade.finance' }]],
    ['its hostname not as a custom domain', [{ pattern: 'swap-devnet.fade.finance', custom_domain: false }]],
    ['its hostname as a bare string', ['swap-devnet.fade.finance']],
    ['a wildcard', [{ pattern: '*.fade.finance', custom_domain: true }]],
    ['a lookalike', [{ pattern: 'swap-devnet.fade.finance.evil.test', custom_domain: true }]],
    ['no route', undefined],
    ['an empty list', []],
    ['an object, not a list', domain],
  ])('refuses routes other than exactly its custom domain: %s', (_, routes) => {
    const found = checkDevnetConfig({ ...config, routes });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^the configuration's routes are not exactly the custom domain swap-devnet\.fade\.finance: /);
  });

  it('refuses another directory, no workers.dev, no fallback, or a binding on the assets', () => {
    expect(checkDevnetConfig({ ...config, assets: { ...config.assets, directory: '../web/dist-stub' } })).toEqual(['the configuration serves ../web/dist-stub, not ./dist']);
    expect(checkDevnetConfig({ ...config, workers_dev: false })).toEqual(['the configuration does not set workers_dev true']);
    expect(checkDevnetConfig({ ...config, assets: { directory: './dist' } })).toEqual(['the configuration does not answer index.html for every path that is not a file']);
    expect(checkDevnetConfig({ ...config, assets: { ...config.assets, binding: 'ASSETS' } })).toEqual(['the configuration sets assets.binding']);
  });
});

describe('checkDevnetBundle', () => {
  it("names the devnet build's own addresses", () => {
    expect(Object.fromEntries(DEVNET_MARKERS.map(([, s]) => [s, true]))).toEqual({
      [FADE_PROGRAM_ADDRESS]: true,
      [DEVNET.usdcMint]: true,
      [DEVNET.shareAccount]: true,
      [TOKEN_SWAP_PROGRAM]: true,
    });
    expect(MAINNET_PROGRAM).toMatch(/^FADE/);
    expect(MAINNET_PROGRAM).not.toBe(FADE_PROGRAM_ADDRESS);
  });

  it('passes a devnet bundle', () => {
    expect(checkDevnetBundle(js(DEVNET_JS), MAINNET_PROGRAM)).toEqual([]);
  });

  it('refuses a bundle without every devnet address: a mainnet build, the stub or an empty one', () => {
    const found = checkDevnetBundle(js('const a="Swap. Your whole swap can come back.";'), MAINNET_PROGRAM);
    expect(found).toHaveLength(DEVNET_MARKERS.length);
    for (const f of found) expect(f).toMatch(/: not a devnet build$/);
    expect(checkDevnetBundle([], MAINNET_PROGRAM)).toHaveLength(DEVNET_MARKERS.length);
  });

  it("refuses a bundle that names Fade's mainnet program or carries mainnet values", () => {
    expect(checkDevnetBundle(js(`${DEVNET_JS}const p="${MAINNET_PROGRAM}";`), MAINNET_PROGRAM)).toEqual([`the bundle names Fade's mainnet program (${MAINNET_PROGRAM})`]);
    const found = checkDevnetBundle(js(`${DEVNET_JS}const e={VITE_MAINNET_SWAP_API_URL:"https://swap.fade.finance"};`), MAINNET_PROGRAM);
    expect(found).toEqual(['the bundle carries mainnet values (VITE_MAINNET_SWAP_API_URL): a mainnet build']);
  });

  it('refuses what no build may hold (the simulation)', () => {
    expect(checkDevnetBundle(js(`${DEVNET_JS}const s="simulated";`), MAINNET_PROGRAM).length).toBeGreaterThan(0);
  });
});
