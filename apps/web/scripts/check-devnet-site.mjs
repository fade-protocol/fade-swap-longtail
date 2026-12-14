// Whether apps/web/dist may go out as the devnet demo (the Worker swapback-devnet,
// apps/web/wrangler.devnet.jsonc); scripts/wrangler-env.sh runs it before `web-devnet` deploys:
// - the configuration serves apps/web/dist as static files only, from the Worker swapback-devnet, on
//   workers.dev and on exactly one route, the custom domain swap-devnet.fade.finance: no script, no
//   binding, no variable, no other route (never swap.fade.finance, mainnet's), no environment;
// - the bundle is a devnet build: clean for devnet (check-bundle.mjs), naming Fade's devnet program,
//   Fade's devnet USDC, Fade Swap's devnet share account and the devnet pool's program, and carrying
//   no mainnet value (no `VITE_MAINNET_*` configuration, not Fade's mainnet program), and serving
//   the devnet Android shell's /.well-known/assetlinks.json (src/shell/assetLinks.ts).
// Reads only: never removes the bundle.
//   node apps/web/scripts/check-devnet-site.mjs [apps/web/dist]
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assetLinksFindings, bundledConfig, checkBundle, readAssetLinks, readDist } from './check-bundle.mjs';

const here = dirname(fileURLToPath(import.meta.url));

/** The devnet demo's Worker: never the API Workers (swapback-api, swapback-api-devnet, swapback-api-mainnet). */
export const DEVNET_SITE_WORKER = 'swapback-devnet';

/**
 * What every devnet build names and no mainnet build may (check-bundle.mjs `DEVNET_ONLY` but the
 * program): src/engine/devnet/network.ts and pool.ts, held equal by check-devnet-site.test.mjs.
 */
export const DEVNET_MARKERS = [
  ["Fade's devnet program", 'FADEqXiuK5nK2KgigvUXMKRxccN27Nq7CwSLggwoWT3z'],
  ["Fade's devnet USDC", '4Bhynkq8NVXwijur3SBuyZoDzAaMpqsD1XPdTY3kCxWQ'],
  ["Fade Swap's devnet share account", 'GAqHCA1hqFYUzD18CsK5Rz1q7XWHZAnwLkUdDmLavGvA'],
  ["the devnet pool's program (SPL Token Swap)", 'SwaPpA9LAaLfeLi3a68M4DjnLqgtticKg6CnyNwgAC8'],
];

/** wrangler.devnet.jsonc, its whole-line comments stripped (none sits inside a string). */
export const readWrangler = (text) => JSON.parse(text.replace(/^\s*\/\/.*$/gm, ''));

/** The devnet demo's one hostname: a custom domain, one label under fade.finance (Universal SSL covers it). */
export const DEVNET_SITE_DOMAIN = 'swap-devnet.fade.finance';

/** Keys an assets-only Worker on workers.dev and its custom domain may have: anything else (a script, a binding, an env) is refused. */
const ALLOWED_KEYS = new Set(['$schema', 'name', 'compatibility_date', 'workers_dev', 'preview_urls', 'send_metrics', 'assets', 'routes']);

/**
 * @param {Record<string, any>} wrangler the parsed wrangler.devnet.jsonc
 * @returns {string[]} one line per finding, empty when the configuration is the devnet demo's
 */
export const checkDevnetConfig = (wrangler) => {
  const found = [];
  if (wrangler.name !== DEVNET_SITE_WORKER) found.push(`the configuration names Worker '${wrangler.name}', not '${DEVNET_SITE_WORKER}'`);
  for (const k of Object.keys(wrangler)) if (!ALLOWED_KEYS.has(k)) found.push(`the configuration sets '${k}': the devnet demo is static files on workers.dev and ${DEVNET_SITE_DOMAIN} only`);
  if (wrangler.workers_dev !== true) found.push('the configuration does not set workers_dev true');
  const r = wrangler.routes;
  const onlyDomain =
    Array.isArray(r) &&
    r.length === 1 &&
    r[0] !== null &&
    typeof r[0] === 'object' &&
    Object.keys(r[0]).sort().join(',') === 'custom_domain,pattern' &&
    r[0].pattern === DEVNET_SITE_DOMAIN &&
    r[0].custom_domain === true;
  if (!onlyDomain) found.push(`the configuration's routes are not exactly the custom domain ${DEVNET_SITE_DOMAIN}: ${JSON.stringify(r)}`);
  const a = wrangler.assets ?? {};
  if (a.directory !== './dist') found.push(`the configuration serves ${a.directory}, not ./dist`);
  if (a.not_found_handling !== 'single-page-application') found.push('the configuration does not answer index.html for every path that is not a file');
  for (const k of Object.keys(a)) if (k !== 'directory' && k !== 'not_found_handling') found.push(`the configuration sets assets.${k}`);
  return found;
};

/**
 * @param {{ name: string; text: string }[]} files the bundle (check-bundle's readDist)
 * @param {string} mainnetProgram Fade's mainnet program (mainnet-values.json VITE_MAINNET_FADE_PROGRAM)
 * @returns {string[]} one line per finding, empty when the bundle is a clean devnet build
 */
export const checkDevnetBundle = (files, mainnetProgram) => {
  const found = checkBundle(files, 'devnet');
  const js = files.filter((f) => f.name.endsWith('.js')).map((f) => f.text).join('\n');
  for (const [what, s] of DEVNET_MARKERS) if (!js.includes(s)) found.push(`the bundle does not name ${what} (${s}): not a devnet build`);
  if (mainnetProgram && js.includes(mainnetProgram)) found.push(`the bundle names Fade's mainnet program (${mainnetProgram})`);
  const carried = Object.keys(bundledConfig(files));
  if (carried.length) found.push(`the bundle carries mainnet values (${carried.join(', ')}): a mainnet build`);
  // link previews ignore a relative og:image: the demo's page names its own absolute origin
  const index = files.find((f) => /(^|[\\/])index\.html$/.test(f.name));
  if (index) {
    const og = (p) => new RegExp(`<meta property="og:${p}" content="([^"]*)"`).exec(index.text)?.[1] ?? null;
    if (og('url') !== `https://${DEVNET_SITE_DOMAIN}/`) found.push(`index.html's og:url is ${og('url')}, not https://${DEVNET_SITE_DOMAIN}/`);
    if (!og('image')?.startsWith(`https://${DEVNET_SITE_DOMAIN}/og-card.png`)) found.push(`index.html's og:image is ${og('image')}, not on https://${DEVNET_SITE_DOMAIN}/`);
  }
  return found;
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dist = process.argv[2] ?? join(here, '..', 'dist');
  const found = checkDevnetConfig(readWrangler(readFileSync(join(here, '..', 'wrangler.devnet.jsonc'), 'utf8')));
  let files;
  try {
    files = readDist(dist);
  } catch {
    found.push(`no bundle in ${dist}: run pnpm build:devnet first`);
  }
  if (files) {
    const values = JSON.parse(readFileSync(join(here, '..', 'mainnet-values.json'), 'utf8'));
    found.push(...checkDevnetBundle(files, values.VITE_MAINNET_FADE_PROGRAM));
    found.push(...assetLinksFindings(readAssetLinks(dist), 'devnet'));
  }
  if (found.length) {
    console.error(`check-devnet-site: ${dist} is not the devnet demo's site:\n  ${found.join('\n  ')}`);
    process.exit(1);
  }
  console.log(`check-devnet-site: ${dist} may be deployed as the devnet demo (${DEVNET_SITE_WORKER})`);
}
