// Whether apps/api/wrangler.jsonc may go out as env devnet (scripts/wrangler-env.sh runs it before a
// devnet deploy or version upload, and the gate runs it): env devnet's one route is the custom domain
// swap-api-devnet.fade.finance, one label under fade.finance so the zone's Universal SSL certificate
// covers it; it never claims mainnet's swap.fade.finance or any other hostname, and the top level (a
// template) has no route. Its ALLOWED_ORIGINS holds the devnet demo's origin and never mainnet's.
// Reads only.
//   node apps/api/scripts/check-devnet-routes.mjs
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readWrangler } from './check-site.mjs';

const here = dirname(fileURLToPath(import.meta.url));

/** env devnet's one hostname (the Worker swapback-api-devnet). */
export const DEVNET_API_DOMAIN = 'swap-api-devnet.fade.finance';
/** The devnet demo's origin (apps/web/wrangler.devnet.jsonc, the Worker swapback-devnet). */
export const DEVNET_APP_ORIGIN = 'https://swap-devnet.fade.finance';
/** Mainnet's origin: never an origin env devnet answers. */
const MAINNET_ORIGIN = 'https://swap.fade.finance';

/**
 * @param {Record<string, any>} wrangler the parsed wrangler.jsonc
 * @returns {string[]} one line per finding, empty when env devnet's routes and origins are its own
 */
export const checkDevnetRoutes = (wrangler) => {
  const found = [];
  if (wrangler.routes !== undefined || wrangler.route !== undefined) found.push('the top level (a template) sets a route');
  const env = wrangler.env?.devnet;
  if (!env) return [...found, 'wrangler.jsonc has no env devnet'];
  if (env.route !== undefined) found.push(`env devnet sets 'route': only 'routes' with the custom domain ${DEVNET_API_DOMAIN}`);
  const r = env.routes;
  const onlyDomain =
    Array.isArray(r) &&
    r.length === 1 &&
    r[0] !== null &&
    typeof r[0] === 'object' &&
    Object.keys(r[0]).sort().join(',') === 'custom_domain,pattern' &&
    r[0].pattern === DEVNET_API_DOMAIN &&
    r[0].custom_domain === true;
  if (!onlyDomain) found.push(`env devnet's routes are not exactly the custom domain ${DEVNET_API_DOMAIN}: ${JSON.stringify(r)}`);
  const origins = String(env.vars?.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim());
  if (!origins.includes(DEVNET_APP_ORIGIN)) found.push(`env devnet's ALLOWED_ORIGINS does not hold the devnet demo's origin ${DEVNET_APP_ORIGIN}`);
  if (origins.includes(MAINNET_ORIGIN)) found.push(`env devnet's ALLOWED_ORIGINS holds mainnet's origin ${MAINNET_ORIGIN}`);
  return found;
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const found = checkDevnetRoutes(readWrangler(readFileSync(join(here, '..', 'wrangler.jsonc'), 'utf8')));
  if (found.length) {
    console.error(`check-devnet-routes: env devnet of apps/api/wrangler.jsonc may not be deployed:\n  ${found.join('\n  ')}`);
    process.exit(1);
  }
  console.log(`check-devnet-routes: env devnet routes ${DEVNET_API_DOMAIN} only`);
}
