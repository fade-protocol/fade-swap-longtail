// Whether apps/web/dist may go out as env mainnet's site (scripts/wrangler-env.sh runs it before a
// mainnet deploy): a clean, deployable mainnet bundle (apps/web/scripts/check-bundle.mjs), whose
// hosts are this Worker's own: the route (swap.fade.finance) serves the app, its /v1/* and its /rpc,
// so the bundle's Worker URL is that origin and its RPC URL that origin's /rpc; Fade's API in the
// bundle is the one the page's Content Security Policy allows (FADE_API_ORIGIN); the app's origin
// is in ALLOWED_ORIGINS (the RPC proxy answers no other). Reads only: never removes the bundle.
//   node apps/api/scripts/check-site.mjs [--dark] [apps/web/dist]
// --dark (scripts/wrangler-env.sh mainnet-dark, before the opening): the same bundle for a Worker
// that is reachable nowhere: env mainnet has no route at all, workers.dev and preview URLs are off
// and SWAP_PAUSED is "true"; the app's origin is then ALLOWED_ORIGINS' one origin.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundledConfig, checkBundle, checkDeployable, readDist } from '../../web/scripts/check-bundle.mjs';

const here = dirname(fileURLToPath(import.meta.url));

/** apps/api/wrangler.jsonc, its whole-line comments stripped (none sits inside a string). */
export const readWrangler = (text) => JSON.parse(text.replace(/^\s*\/\/.*$/gm, ''));

/**
 * @param {{ name: string; text: string }[]} files the bundle (check-bundle's readDist)
 * @param {Record<string, any>} wrangler the parsed wrangler.jsonc
 * @returns {string[]} one line per finding, empty when the bundle may be deployed as env mainnet's site
 */
export const checkSite = (files, wrangler, { dark = false } = {}) => {
  const found = [...checkBundle(files, 'mainnet'), ...checkDeployable(files, false)];
  const env = wrangler.env?.mainnet;
  if (!env) return [...found, 'wrangler.jsonc has no env mainnet'];
  if (env.assets?.directory !== '../web/dist') found.push('env mainnet does not serve ../web/dist');
  const origins = String(env.vars?.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim());
  let site;
  if (dark) {
    // reachable nowhere: no route of any kind, no workers.dev, no preview URL, paused
    if ([env.routes, env.route, wrangler.routes, wrangler.route].some((r) => r !== undefined))
      return [...found, 'env mainnet has a route: a dark deploy is for before the opening only, while the route is commented out (docs/mainnet-values.md)'];
    if (env.workers_dev !== false) found.push('env mainnet does not set workers_dev to false: the Worker would answer on workers.dev');
    if (env.preview_urls !== false) found.push('env mainnet does not set preview_urls to false: each version would answer on a preview URL');
    if (env.vars?.SWAP_PAUSED !== 'true') found.push('env mainnet is not paused (SWAP_PAUSED "true") before the opening');
    if (origins.length !== 1 || !/^https:\/\/[a-z0-9.-]+$/.test(origins[0])) return [...found, 'ALLOWED_ORIGINS is not the app\'s one https origin'];
    site = origins[0];
  } else {
    const routes = env.routes ?? (env.route ? [env.route] : []);
    const domains = routes.map((r) => (typeof r === 'string' ? r : r.pattern)).filter((p) => typeof p === 'string');
    if (domains.length !== 1 || !routes.every((r) => typeof r === 'object' && r.custom_domain === true))
      return [...found, 'env mainnet has no route, or more than one: uncomment its swap.fade.finance custom domain (docs/mainnet-values.md)'];
    site = `https://${domains[0]}`;
  }
  const carried = Object.fromEntries(Object.entries(bundledConfig(files)).map(([k, v]) => [k, v[0]]));
  if (carried.VITE_MAINNET_SWAP_API_URL !== site) found.push(`the bundle's Worker is ${carried.VITE_MAINNET_SWAP_API_URL}, not the route's ${site}`);
  if (carried.VITE_MAINNET_RPC_URL !== `${site}/rpc`) found.push(`the bundle's RPC is ${carried.VITE_MAINNET_RPC_URL}, not the route's ${site}/rpc`);
  let api = null;
  try {
    api = new URL(carried.VITE_MAINNET_FADE_API_URL).origin;
  } catch {
    // reported by checkDeployable
  }
  if (api !== env.vars?.FADE_API_ORIGIN) found.push(`the bundle's Fade API is ${api}, the policy allows ${env.vars?.FADE_API_ORIGIN}`);
  if (!origins.includes(site)) found.push(`ALLOWED_ORIGINS does not hold ${site}: the RPC proxy would refuse the app`);
  return found;
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const dark = args.includes('--dark');
  const dist = args.find((a) => a !== '--dark') ?? join(here, '..', '..', 'web', 'dist');
  let files;
  try {
    files = readDist(dist);
  } catch {
    console.error(`check-site: no bundle in ${dist}: run pnpm build:mainnet first`);
    process.exit(1);
  }
  const found = checkSite(files, readWrangler(readFileSync(join(here, '..', 'wrangler.jsonc'), 'utf8')), { dark });
  const what = dark ? "env mainnet's site, dark (no route, paused)" : "env mainnet's site";
  if (found.length) {
    console.error(`check-site: ${dist} is not ${what}:\n  ${found.join('\n  ')}`);
    process.exit(1);
  }
  console.log(`check-site: ${dist} may be deployed as ${what}`);
}
