import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEVNET_API_DOMAIN, DEVNET_APP_ORIGIN, checkDevnetRoutes } from '../scripts/check-devnet-routes.mjs';
import { readWrangler } from '../scripts/check-site.mjs';

const config = readWrangler(readFileSync(join(import.meta.dirname, '..', 'wrangler.jsonc'), 'utf8'));
const devnet = config.env.devnet;
const withDevnet = (extra) => ({ ...config, env: { ...config.env, devnet: { ...devnet, ...extra } } });
const domain = { pattern: 'swap-api-devnet.fade.finance', custom_domain: true };

describe('check-devnet-routes: env devnet routes swap-api-devnet.fade.finance only', () => {
  it('passes wrangler.jsonc as committed', () => {
    expect(DEVNET_API_DOMAIN).toBe('swap-api-devnet.fade.finance');
    expect(DEVNET_APP_ORIGIN).toBe('https://swap-devnet.fade.finance');
    expect(checkDevnetRoutes(config)).toEqual([]);
  });

  it.each([
    ["mainnet's hostname", [{ pattern: 'swap.fade.finance', custom_domain: true }]],
    ["mainnet's hostname beside its own", [domain, { pattern: 'swap.fade.finance', custom_domain: true }]],
    ["a zone route on mainnet's hostname", [{ pattern: 'swap.fade.finance/*', zone_name: 'fade.finance' }]],
    ["the devnet demo's hostname", [{ pattern: 'swap-devnet.fade.finance', custom_domain: true }]],
    ['its hostname twice', [domain, domain]],
    ['its hostname with a zone besides', [{ ...domain, zone_name: 'fade.finance' }]],
    ['its hostname not as a custom domain', [{ ...domain, custom_domain: false }]],
    ['its hostname as a bare string', ['swap-api-devnet.fade.finance']],
    ['a wildcard', [{ pattern: '*.fade.finance', custom_domain: true }]],
    ['no route', undefined],
    ['an empty list', []],
  ])('refuses env devnet routes other than exactly its custom domain: %s', (_, routes) => {
    const found = checkDevnetRoutes(withDevnet({ routes }));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^env devnet's routes are not exactly the custom domain swap-api-devnet\.fade\.finance: /);
  });

  it("refuses a 'route' in env devnet and any route at the top level", () => {
    expect(checkDevnetRoutes(withDevnet({ route: 'swap.fade.finance/*' }))).toEqual([
      "env devnet sets 'route': only 'routes' with the custom domain swap-api-devnet.fade.finance",
    ]);
    expect(checkDevnetRoutes({ ...config, routes: [{ pattern: 'swap.fade.finance', custom_domain: true }] })).toEqual(['the top level (a template) sets a route']);
    expect(checkDevnetRoutes({ ...config, route: 'swap.fade.finance/*' })).toEqual(['the top level (a template) sets a route']);
  });

  it("refuses an ALLOWED_ORIGINS without the devnet demo's origin or with mainnet's", () => {
    const vars = (o) => withDevnet({ vars: { ...devnet.vars, ALLOWED_ORIGINS: o } });
    expect(checkDevnetRoutes(vars('http://localhost:5173'))).toEqual([
      "env devnet's ALLOWED_ORIGINS does not hold the devnet demo's origin https://swap-devnet.fade.finance",
    ]);
    expect(checkDevnetRoutes(vars('https://swap-devnet.fade.finance,https://swap.fade.finance'))).toEqual([
      "env devnet's ALLOWED_ORIGINS holds mainnet's origin https://swap.fade.finance",
    ]);
  });

  it('refuses a configuration without env devnet', () => {
    expect(checkDevnetRoutes({ ...config, env: { mainnet: config.env.mainnet } })).toEqual(['wrangler.jsonc has no env devnet']);
  });
});
