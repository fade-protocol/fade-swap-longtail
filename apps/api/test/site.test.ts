import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/config';
import { IMMUTABLE_ASSETS, contentSecurityPolicy, serveSite } from '../src/site';
import worker from '../src/index';
import wrangler from '../wrangler.jsonc?raw';
import values from '../../web/mainnet-values.json';
// @ts-expect-error: a plain ES module without types
import { checkSite, readWrangler } from '../scripts/check-site.mjs';

const config = readWrangler(wrangler) as Record<string, any>;
const mainnet = config.env.mainnet as Record<string, any>;
const FADE_API = 'https://mainnet.api.fade.finance';

/** The directives of a policy, as a map of their sources. */
const directives = (csp: string) => new Map(csp.split(';').map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k!, v]));

describe('the Content Security Policy', () => {
  const csp = directives(contentSecurityPolicy(FADE_API));

  it('connects only to the page’s own origin (its API and its RPC proxy), Fade’s API and the wallet adapter’s loopback', () => {
    expect(csp.get('connect-src')).toEqual(["'self'", FADE_API, 'ws://localhost:*', 'http://localhost']);
  });

  it('runs scripts from the page’s origin only: no inline script, no eval, no other host', () => {
    expect(csp.get('script-src')).toEqual(["'self'"]);
    expect(csp.get('default-src')).toEqual(["'none'"]);
  });

  it('loads styles and fonts from the page and Google Fonts only, and frames nothing', () => {
    expect(csp.get('style-src')).toEqual(["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com']);
    expect(csp.get('font-src')).toEqual(['https://fonts.gstatic.com']);
    for (const d of ['frame-src', 'object-src', 'base-uri', 'form-action', 'frame-ancestors', 'worker-src']) expect(csp.get(d)).toEqual(["'none'"]);
  });

  it('names no RPC provider and no wildcard but the loopback port and image hosts', () => {
    const all = [...csp.values()].flat();
    expect(all.filter((s) => s.includes('*'))).toEqual(['ws://localhost:*']);
    expect(all.join(' ')).not.toMatch(/solana\.com|helius|quiknode|quicknode|alchemy|triton|rpcpool|syndica/);
  });
});

describe('the site', () => {
  const assets = (status = 200) => ({ fetch: vi.fn(async () => new Response('<!doctype html>', { status, headers: { 'content-type': 'text/html' } })) });
  const env = (extra: Partial<Env> = {}) => ({ FADE_API_ORIGIN: FADE_API, ASSETS: assets(), ...extra }) as unknown as Env;

  it('serves the static files under the policy and the security headers', async () => {
    const e = env();
    const r = await serveSite(new Request('https://swap.fade.finance/'), e);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-security-policy')).toBe(contentSecurityPolicy(FADE_API));
    expect(r.headers.get('x-frame-options')).toBe('DENY');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('strict-transport-security')).toMatch(/max-age=\d+/);
    expect(await r.text()).toBe('<!doctype html>');
  });

  it('keeps the policy on a missing file too, refuses other methods, and fails closed without FADE_API_ORIGIN', async () => {
    const missing = await serveSite(new Request('https://swap.fade.finance/nope'), env({ ASSETS: assets(404) as unknown as Fetcher }));
    expect(missing.status).toBe(404);
    expect(missing.headers.get('content-security-policy')).toBe(contentSecurityPolicy(FADE_API));
    expect((await serveSite(new Request('https://swap.fade.finance/', { method: 'POST' }), env())).status).toBe(405);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const bad of [undefined, 'http://mainnet.api.fade.finance', 'https://mainnet.api.fade.finance/v1', "https://a.test 'unsafe-eval'"])
      expect((await serveSite(new Request('https://swap.fade.finance/'), env({ FADE_API_ORIGIN: bad }))).status).toBe(503);
  });

  it('keeps a hashed build file a year in the browser, and the page and every other file revalidated as the binding serves them', async () => {
    const revalidate = 'public, max-age=0, must-revalidate';
    const binding = (status: number, type: string) => ({ fetch: vi.fn(async () => new Response(status === 304 ? null : 'x', { status, headers: { 'cache-control': revalidate, etag: '"e"', 'content-type': type } })) }) as unknown as Fetcher;
    const at = async (path: string, status = 200, type = 'application/javascript') => (await serveSite(new Request(`https://swap.fade.finance${path}`), env({ ASSETS: binding(status, type) }))).headers.get('cache-control');
    expect(IMMUTABLE_ASSETS).toBe('public, max-age=31536000, immutable');
    expect(await at('/assets/index-z7KFBDYK.js')).toBe(IMMUTABLE_ASSETS);
    expect(await at('/assets/index-CVpkf_jc.css', 304)).toBe(IMMUTABLE_ASSETS);
    // a hashed name that is not there (yet): not kept, nor a page served in its place
    expect(await at('/assets/index-gone.js', 404)).toBe(revalidate);
    expect(await at('/assets/index-gone.js', 200, 'text/html; charset=utf-8')).toBe(revalidate);
    for (const path of ['/', '/index.html', '/tokens/usdc.webp', '/manifest.webmanifest', '/assets']) expect(await at(path)).toBe(revalidate);
  });

  it('serves no page where no assets are bound (devnet, the template)', async () => {
    expect((await serveSite(new Request('https://x.test/'), {} as Env)).status).toBe(404);
    const e = env();
    await worker.fetch(new Request('https://swap.fade.finance/index.html'), e);
    expect((e.ASSETS as unknown as { fetch: ReturnType<typeof vi.fn> }).fetch).toHaveBeenCalledTimes(1);
  });
});

describe('env mainnet and the mainnet values agree', () => {
  const site = new URL(values.VITE_MAINNET_SWAP_API_URL).origin;

  it('the policy allows the Fade API the bundle calls, and the RPC proxy answers the app’s origin', () => {
    expect(mainnet.vars.FADE_API_ORIGIN).toBe(new URL(values.VITE_MAINNET_FADE_API_URL).origin);
    expect(mainnet.vars.ALLOWED_ORIGINS.split(',')).toEqual([site]);
    expect(values.VITE_MAINNET_RPC_URL).toBe(`${site}/rpc`);
  });

  it('serves apps/web/dist on its one route, the app’s host as a custom domain, uncommented at the opening (docs/mainnet-values.md step 5)', () => {
    expect(mainnet.assets).toEqual({ directory: '../web/dist', binding: 'ASSETS', run_worker_first: true });
    expect(mainnet.routes).toEqual([{ pattern: new URL(site).host, custom_domain: true }]);
    expect(mainnet.route).toBeUndefined();
    expect(mainnet.workers_dev).toBe(false);
    expect(wrangler.split('\n').filter((l) => /^\s*\/\/\s*"routes":/.test(l))).toEqual([]);
  });
});

describe('check-site (before a mainnet deploy)', () => {
  const js = (text: string) => ({ name: 'assets/index.js', text });
  const bundle = (vars: Record<string, string>) =>
    [js(`get(u,"/v1/quote",q);const env={BASE_URL:\`/\`,${Object.entries(vars).map(([k, v]) => `${k}:\`${v}\``).join(',')}};`)];
  const VALUES = { ...values, VITE_MAINNET_FADE_PROGRAM: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin', VITE_MAINNET_SHARE_ACCOUNT: '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU' };
  const routed = config;
  // env mainnet as it stood before the opening: its route commented out, paused
  const { routes: _routes, ...rest } = mainnet;
  const unrouted = { ...rest, vars: { ...mainnet.vars, SWAP_PAUSED: 'true' } };
  const dark = { ...config, env: { ...config.env, mainnet: unrouted } };

  it('passes the mainnet values’ bundle with the committed route, and refuses it without a route', () => {
    expect(checkSite(bundle(VALUES), routed)).toEqual([]);
    expect(checkSite(bundle(VALUES), dark).join('\n')).toMatch(/no route/);
  });

  it('refuses a bundle whose hosts are not this Worker’s, or that the policy does not allow', () => {
    const other = { ...VALUES, VITE_MAINNET_SWAP_API_URL: 'https://swap-api.fixture-host.net', VITE_MAINNET_RPC_URL: 'https://swap-api.fixture-host.net/rpc' };
    expect(checkSite(bundle(other), routed).join('\n')).toMatch(/not the route's https:\/\/swap.fade.finance/);
    const api = { ...VALUES, VITE_MAINNET_FADE_API_URL: 'https://api.fixture-host.net' };
    expect(checkSite(bundle(api), routed).join('\n')).toMatch(/the policy allows https:\/\/mainnet.api.fade.finance/);
    const closed = { ...routed, env: { ...routed.env, mainnet: { ...routed.env.mainnet, vars: { ...mainnet.vars, ALLOWED_ORIGINS: '' } } } };
    expect(checkSite(bundle(VALUES), closed).join('\n')).toMatch(/ALLOWED_ORIGINS/);
  });

  it('refuses the stub and an unconfigured bundle', () => {
    expect(checkSite([js('const a=1;')], routed).join('\n')).toMatch(/not deployable/);
  });

  describe('--dark (scripts/wrangler-env.sh mainnet-dark, before the opening)', () => {
    const withMainnet = (over: Record<string, unknown>, vars: Record<string, string> = {}) => ({
      ...config,
      env: { ...config.env, mainnet: { ...unrouted, ...over, vars: { ...unrouted.vars, ...vars } } },
    });

    it('passes the configuration as it stood before the opening (no route, no workers.dev, no preview URL, paused), and refuses the committed one, routed', () => {
      expect(checkSite(bundle(VALUES), dark, { dark: true })).toEqual([]);
      expect(checkSite(bundle(VALUES), config, { dark: true }).join('\n')).toMatch(/has a route/);
      expect(mainnet.preview_urls).toBe(false);
    });

    it('refuses once any route is set, at the top level or in env mainnet, even an empty list', () => {
      expect(checkSite(bundle(VALUES), routed, { dark: true }).join('\n')).toMatch(/has a route/);
      expect(checkSite(bundle(VALUES), withMainnet({ routes: [] }), { dark: true }).join('\n')).toMatch(/has a route/);
      expect(checkSite(bundle(VALUES), withMainnet({ route: 'swap.fade.finance/*' }), { dark: true }).join('\n')).toMatch(/has a route/);
      expect(checkSite(bundle(VALUES), { ...dark, routes: [{ pattern: 'swap.fade.finance', custom_domain: true }] }, { dark: true }).join('\n')).toMatch(/has a route/);
    });

    it('refuses a Worker that would answer on workers.dev or a preview URL, or that is not paused', () => {
      for (const workers_dev of [true, undefined]) expect(checkSite(bundle(VALUES), withMainnet({ workers_dev }), { dark: true }).join('\n')).toMatch(/workers_dev/);
      for (const preview_urls of [true, undefined]) expect(checkSite(bundle(VALUES), withMainnet({ preview_urls }), { dark: true }).join('\n')).toMatch(/preview_urls/);
      expect(checkSite(bundle(VALUES), withMainnet({}, { SWAP_PAUSED: 'false' }), { dark: true }).join('\n')).toMatch(/not paused/);
    });

    it('holds the bundle to ALLOWED_ORIGINS\' one origin, and refuses the stub', () => {
      const other = { ...VALUES, VITE_MAINNET_SWAP_API_URL: 'https://swap-api.fixture-host.net', VITE_MAINNET_RPC_URL: 'https://swap-api.fixture-host.net/rpc' };
      expect(checkSite(bundle(other), dark, { dark: true }).join('\n')).toMatch(/not the route's https:\/\/swap.fade.finance/);
      expect(checkSite(bundle(VALUES), withMainnet({}, { ALLOWED_ORIGINS: 'https://swap.fade.finance,https://x.test' }), { dark: true }).join('\n')).toMatch(/one https origin/);
      expect(checkSite([js('const a=1;')], dark, { dark: true }).join('\n')).toMatch(/not deployable/);
    });
  });
});
