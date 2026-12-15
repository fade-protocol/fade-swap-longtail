// Fails a build whose bundle carries what it must not run or show (docs/architecture.md §2, §6):
// - every build: the simulated engine (it runs in the dev server only), its made-up stats
//   (BASE_STATS) and its controls, and verbose console output (console.log, info, debug: the wallet
//   session is never logged);
// - a mainnet build: devnet-only code (Fade Swap's devnet pool, the SPL Token Swap program it trades
//   on, dSOL, the faucet, the wallet check), any UI string that names devnet or a simulation,
//   points, which are not live (src/features.ts), a claim the app cannot back ("audited", "test
//   USDC", a test build), or an em dash in copy;
// - a devnet build: mainnet-only links (the mainnet Fade app: a devnet page never sends a visitor
//   where USDC is real, src/fadeLinks.ts);
// - a mainnet build that names an endpoint it must not reach: any Solana RPC provider, and any URL
//   whose host is neither one of its configured ones (the Worker, whose /rpc route is the only RPC
//   it may use, and Fade's API) nor one of ALLOWED_URL_HOSTS; and a URL that carries a key;
// - a mainnet build that is not deployable, judged on the configuration the bundle carries: none
//   (the stub that refuses every swap, accepted only with MAINNET_STUB=1, built into dist-stub and
//   never deployed), an invalid one, or a placeholder value (a reserved test host such as
//   `.invalid`, a dev tunnel, the test suite's addresses). A bundle that fails is removed.
// A "UI string" is a string literal or template text of the app's JavaScript that reads as copy:
// it holds a space or starts with a capital letter, and holds no braces; or any string rendered as
// an element's text (`children`), such as a one-word lowercase label. Lowercase tokens such as
// `solana:devnet` (a wallet library's chain id) and style sheets (the wallet library's
// `@keyframes spin`) are not copy.
//   VITE_FADE_NETWORK=<mainnet|devnet> [MAINNET_STUB=1] node scripts/check-bundle.mjs [dist]
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAst } from 'vite';
import { MAINNET_ENV, e2eNonPlaceholders, mainnetPlaceholders, readMainnetConfig } from '../src/engine/live/config.ts';
import { ASSET_LINKS_PATH, assetLinks } from '../src/shell/assetLinks.ts';

/** The simulated engine's made-up figures (sent back, swaps, swapped), as numbers in the code. */
export const BASE_STATS_VALUES = [18_300, 1_240, 1_870_000];

const DEVNET_ONLY = [
  'SwaPpA9LAaLfeLi3a68M4DjnLqgtticKg6CnyNwgAC8',
  '6XPLHWAtCmyW44WuNEGquVJrKtoB6L9wd7njy6aaoNyZ',
  '8H75FNsqWgpT6y6vEqKNbczy1awm7sSsZmhzYn7i6STV',
  // Fade's devnet USDC, Fade Swap's devnet share account and the devnet RPC: a mainnet build never mixes networks
  '4Bhynkq8NVXwijur3SBuyZoDzAaMpqsD1XPdTY3kCxWQ',
  'GAqHCA1hqFYUzD18CsK5Rz1q7XWHZAnwLkUdDmLavGvA',
  'api.devnet.solana.com',
  // Fade's devnet index, where the points come from (src/engine/points.ts): no points on mainnet
  'index.fade.finance',
  'Wallet check',
];

/** Raw text a devnet build may not hold: the mainnet Fade app's link (src/fadeLinks.ts). */
const MAINNET_ONLY = ['https://app.fade.finance'];

/** Raw text no build may hold: the simulated engine's tag and copy. */
const EVERY_BUILD_TEXT = [/simulated/i];
/** UI strings no build may show: the simulation's chip and sheet. */
const EVERY_BUILD_UI = [/^SIM$/, /simulat/i];
/**
 * Verbose console output: no build logs the wallet session (accounts, requests, transactions) or
 * anything else as it runs; only warnings and errors reach the console (and, in the Android shell's
 * debug builds only, logcat: the Android shell WebShellChromeClient).
 */
export const VERBOSE_CONSOLE = /\bconsole\.(log|info|debug|trace|dir|table)\b/;
/** Raw text a mainnet build may not hold. */
const MAINNET_TEXT = [/faucet/i, /wallet-check/i];
/** Claims a mainnet build cannot back: no external audit, no test build or test USDC. */
export const UNBACKED_CLAIMS = /\b(audited|audit in progress|test)\b/i;
/** No em dash in user-facing text. */
export const EM_DASH = /\u2014/;
/** Points are not live in a mainnet build (src/features.ts). */
const POINTS = /\bpoints\b/i;
/** UI strings a mainnet build may not show: devnet, points, and the words above. */
const MAINNET_UI = [/devnet/i, POINTS, UNBACKED_CLAIMS, EM_DASH];
/** Library messages that read as copy and match a rule above, never shown in the app's UI. */
const LIBRARY_STRINGS = new Set([
  // @noble/curves, through @solana/kit's signatures
  'arrays of points and scalars must have equal length',
]);
/** The page and its web manifest: their copy may not name devnet or a simulation in a mainnet build. */
const MAINNET_HTML = [/devnet/i, /simulat/i, /faucet/i, /wallet-check/i, POINTS, UNBACKED_CLAIMS, EM_DASH];

/**
 * Hosts a mainnet bundle may name besides its configured ones, each for what it is: links the app
 * opens (the explorer, X, fade.finance, the CoinGecko attribution), the fonts the page and the mobile wallet adapter's modal
 * load, the adapter's "find a wallet" link and its loopback (the wallet on the same Android device),
 * React's error decoder link and the SVG namespace. None of them is called with the buyer's data
 * but a link the buyer opens.
 */
export const ALLOWED_URL_HOSTS = new Set([
  'explorer.solana.com',
  'x.com',
  'fade.finance',
  // the header's and the footer's links to the mainnet Fade app and to Fade's docs (src/fadeLinks.ts);
  // never the devnet app, devnet.app.fade.finance, which only a devnet build links to
  'app.fade.finance',
  'docs.fade.finance',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'solanamobile.com',
  'localhost',
  'react.dev',
  'www.w3.org',
  // the "Data by Coingecko API" attribution link (src/market, docs/architecture.md §15): a link
  // the buyer may open, never called by the page, which reads market data from its own Worker
  'www.coingecko.com',
]);
/**
 * The CoinGecko attribution, word for word as the hackathon's rule asks (src/market/Market.tsx
 * `ATTRIBUTION_TEXT`): a script that links to CoinGecko shows it, and no other wording.
 */
export const COINGECKO_ATTRIBUTION = 'Data by Coingecko API';
const COINGECKO_LINK = /^https:\/\/www\.coingecko\.com\/?$/;
/** Solana RPC endpoints: the public clusters and the commercial providers. */
export const RPC_HOST =
  /(^|\.)(api\.(mainnet-beta|mainnet|devnet|testnet)\.solana\.com|helius-rpc\.com|helius\.xyz|quiknode\.pro|quicknode\.(com|pro)|alchemy\.com|alchemyapi\.io|ankr\.com|rpcpool\.com|triton\.one|syndica\.io|chainstack\.com|extrnode\.com|getblock\.io|blockdaemon\.com|shyft\.to|nownodes\.io|drpc\.org|publicnode\.com|onfinality\.io|solanavibestation\.com|ironforge\.network|lavanet\.xyz|tatum\.io)$/i;
/** A credential in a URL: never in a bundle anyone can read. */
const URL_CREDENTIAL = /[?&](api[-_]?key|apikey|key|token|access[-_]?token|secret)=/i;
const URL_IN_TEXT = /\b(https?|wss?):\/\/([^/?#\s"'`:]*)(:[^/?#\s"'`]*)?([^\s"'`]*)/gi;

/**
 * What a mainnet bundle names that it must not reach: an RPC provider (the proxy, `rpcUrl`, is the
 * only RPC), a host that is neither configured nor in ALLOWED_URL_HOSTS, or a URL with a credential.
 * `cfg` null (the stub): only ALLOWED_URL_HOSTS.
 * @param {{ name: string; text: string }[]} files
 * @param {{ swapApiUrl: string; apiUrl: string; rpcUrl: string } | null} cfg
 */
export const urlFindings = (files, cfg) => {
  const own = new Set(cfg ? [cfg.swapApiUrl, cfg.apiUrl, cfg.rpcUrl].map((u) => new URL(u).hostname) : []);
  const found = new Set();
  for (const { name, text } of files) {
    const scanned = name.endsWith('.js') ? literals(text).strings : [text];
    for (const s of scanned)
      for (const m of s.matchAll(URL_IN_TEXT)) {
        const host = m[2].toLowerCase().replace(/\.$/, '');
        const url = m[0].length > 80 ? `${m[0].slice(0, 77)}...` : m[0];
        if (URL_CREDENTIAL.test(m[0])) found.add(`${name}: names a URL with a credential (${url})`);
        // a template's head (`wss://${relay}`): its host is not in the text
        if (host === '') continue;
        if (RPC_HOST.test(host)) found.add(`${name}: names an RPC endpoint other than Fade Swap's proxy (${url})`);
        // the wallet adapter's loopback names no port (`ws://localhost:${port}`): a local validator does
        else if (host === 'localhost' && m[3] && m[3] !== ':') found.add(`${name}: names a local endpoint (${url})`);
        else if (!own.has(host) && !ALLOWED_URL_HOSTS.has(host)) found.add(`${name}: names ${host}, neither a configured host nor an allowed one (${url})`);
      }
  }
  return [...found];
};

/** The Worker route only the live engine calls (src/engine/live/api.ts). */
const LIVE_ENGINE_ROUTE = '/v1/quote';
/** Properties whose string values an element shows or reads out: copy whatever their case. */
const COPY_KEYS = new Set(['children', 'aria-label', 'alt', 'title', 'placeholder', 'label']);

const isUiString = (s) => (/\s/.test(s) || /^[A-Z]/.test(s)) && !/[{}]/.test(s);

/** The strings an expression can evaluate to or is built from: literals, templates, branches. */
const exprStrings = (node, out = []) => {
  if (!node || typeof node !== 'object') return out;
  if (node.type === 'Literal' && typeof node.value === 'string') out.push(node.value);
  else if (node.type === 'TemplateLiteral') {
    for (const q of node.quasis) out.push(q.value.cooked ?? q.value.raw);
    for (const e of node.expressions) exprStrings(e, out);
  } else if (node.type === 'ConditionalExpression') {
    exprStrings(node.consequent, out);
    exprStrings(node.alternate, out);
  } else if (node.type === 'LogicalExpression' || node.type === 'BinaryExpression') {
    exprStrings(node.left, out);
    exprStrings(node.right, out);
  } else if (node.type === 'ArrayExpression') for (const e of node.elements) exprStrings(e, out);
  return out;
};

/**
 * Every string literal, template text and number literal in a script; the strings an element
 * shows or reads out (`children`, `aria-label`, `alt`, `title`, `placeholder`, `label`, through
 * branches and arrays): copy even as one lowercase word; and the class names, which are not copy.
 */
export const literals = (code) => {
  const strings = [];
  const numbers = [];
  const children = [];
  const classNames = [];
  const stack = [parseAst(code)];
  while (stack.length) {
    const node = stack.pop();
    if (Array.isArray(node)) {
      stack.push(...node);
      continue;
    }
    if (!node || typeof node !== 'object') continue;
    if (node.type === 'Property') {
      const key = node.key?.name ?? node.key?.value;
      if (COPY_KEYS.has(key)) exprStrings(node.value, children);
      else if (key === 'className') exprStrings(node.value, classNames);
    }
    if (node.type === 'Literal') {
      if (typeof node.value === 'string') strings.push(node.value);
      else if (typeof node.value === 'number') numbers.push(node.value);
    } else if (node.type === 'TemplateElement') {
      strings.push(node.value.cooked ?? node.value.raw);
    }
    for (const key in node) if (key !== 'parent' && node[key] && typeof node[key] === 'object') stack.push(node[key]);
  }
  return { strings, numbers, children, classNames };
};

const short = (s) => JSON.stringify(s.length > 60 ? `${s.slice(0, 57)}...` : s);

/**
 * What the bundle holds that this network's build must not.
 * @param {{ name: string; text: string }[]} files the dist's .js and .html files
 * @param {'mainnet' | 'devnet'} network
 * @returns {string[]} one line per finding, empty when the bundle is clean
 */
export const checkBundle = (files, network) => {
  const mainnet = network !== 'devnet';
  const found = [];
  for (const { name, text } of files) {
    if (name.endsWith('.html') || name.endsWith('.webmanifest')) {
      if (mainnet) for (const re of MAINNET_HTML) if (re.test(text)) found.push(`${name}: names ${re}`);
      continue;
    }
    const textRules = mainnet ? [...EVERY_BUILD_TEXT, ...MAINNET_TEXT] : EVERY_BUILD_TEXT;
    for (const re of textRules) if (re.test(text)) found.push(`${name}: names ${re}`);
    const verbose = text.match(VERBOSE_CONSOLE);
    if (verbose) found.push(`${name}: calls ${verbose[0]}: no build logs as it runs`);
    for (const s of mainnet ? DEVNET_ONLY : MAINNET_ONLY) if (text.includes(s)) found.push(`${name}: ${mainnet ? 'devnet' : 'mainnet'}-only ${s}`);

    const { strings, numbers, children, classNames } = literals(text);
    const uiRules = mainnet ? [...EVERY_BUILD_UI, ...MAINNET_UI] : EVERY_BUILD_UI;
    // a class name (`history-outcome won`) is not copy, unless the same string is also shown
    const classes = new Set(classNames.filter((s) => !children.includes(s)));
    const copy = [...strings.filter(isUiString), ...children].filter((s) => !LIBRARY_STRINGS.has(s) && !classes.has(s));
    for (const s of new Set(copy))
      for (const re of uiRules) if (re.test(s)) found.push(`${name}: UI string ${short(s)} matches ${re}`);
    for (const n of BASE_STATS_VALUES) if (numbers.includes(n)) found.push(`${name}: the simulated stats' ${n}`);
    if (strings.some((s) => COINGECKO_LINK.test(s)) && !strings.includes(COINGECKO_ATTRIBUTION))
      found.push(`${name}: links to CoinGecko without showing ${JSON.stringify(COINGECKO_ATTRIBUTION)}`);
    for (const s of new Set(copy)) if (/coingecko/i.test(s) && /\bdata by\b/i.test(s) && s !== COINGECKO_ATTRIBUTION) found.push(`${name}: a CoinGecko attribution other than ${JSON.stringify(COINGECKO_ATTRIBUTION)}: ${short(s)}`);
  }
  return found;
};

/**
 * The mainnet configuration the bundle itself carries: Vite inlines `import.meta.env`, which
 * `src/engine/live/network.ts` reads whole, as an object whose `VITE_MAINNET_*` properties hold the
 * values the build was given. A stub build has none. Two different values for one name are both kept.
 * @returns {Record<string, string[]>}
 */
export const bundledConfig = (files) => {
  const names = new Set(Object.values(MAINNET_ENV));
  const out = {};
  for (const { name, text } of files) {
    if (!name.endsWith('.js')) continue;
    const stack = [parseAst(text)];
    while (stack.length) {
      const node = stack.pop();
      if (Array.isArray(node)) {
        stack.push(...node);
        continue;
      }
      if (!node || typeof node !== 'object') continue;
      const key = node.type === 'Property' ? (node.key?.name ?? node.key?.value) : undefined;
      if (names.has(key)) {
        const [value] = exprStrings(node.value);
        if (value !== undefined) out[key] = [...new Set([...(out[key] ?? []), value])];
      }
      for (const k in node) if (k !== 'parent' && node[k] && typeof node[k] === 'object') stack.push(node[k]);
    }
  }
  return out;
};

/**
 * Whether a mainnet bundle may be deployed, from what the bundle carries (`bundledConfig`), not
 * from the shell that checks it: the whole mainnet configuration, valid (src/engine/live/config.ts),
 * one value per name, none a placeholder. A bundle without it is the stub that refuses every swap:
 * accepted only when `stub` is asked for (MAINNET_STUB=1, a preview that is never deployed), and
 * then the bundle must carry no configuration at all.
 * @param {{ name: string; text: string }[]} files
 * @param {boolean} stub
 * @returns {string[]} one line per finding, empty when the bundle may be deployed (or is the stub asked for)
 */
export const checkDeployable = (files, stub) => {
  const carried = bundledConfig(files);
  const named = Object.keys(carried);
  // the live engine's route to the Worker, which only a configured build keeps: a second sign,
  // should the configuration ever be inlined without its names
  const live = files.some((f) => f.name.endsWith('.js') && f.text.includes(LIVE_ENGINE_ROUTE));
  if (stub) {
    const found = named.length ? [`MAINNET_STUB=1, but the bundle carries ${named.join(', ')}: it is not the stub`] : [];
    if (live) found.push(`MAINNET_STUB=1, but the bundle holds the live engine (${LIVE_ENGINE_ROUTE}): it is not the stub`);
    return [...found, ...urlFindings(files, null)];
  }
  if (!named.length)
    return [`no mainnet configuration in the bundle (${Object.values(MAINNET_ENV).join(', ')}): it is the stub that refuses every swap and is not deployable (MAINNET_STUB=1 builds it on purpose, for a preview)`];
  const found = live ? [] : [`the bundle carries a mainnet configuration but not the live engine (${LIVE_ENGINE_ROUTE})`];
  for (const [name, values] of Object.entries(carried)) if (values.length > 1) found.push(`the bundle carries ${values.length} values of ${name}`);
  let cfg;
  try {
    cfg = readMainnetConfig(Object.fromEntries(named.map((n) => [n, carried[n][0]])));
  } catch (e) {
    return [...found, `the bundle's mainnet configuration is refused: ${e.message}`, ...urlFindings(files, null)];
  }
  return [...found, ...mainnetPlaceholders(cfg), ...urlFindings(files, cfg)];
};

/**
 * Whether a bundle is the end-to-end suite's live bundle (MAINNET_E2E=1, dist-e2e) and only that:
 * the live engine with the whole configuration, valid, every value but Circle's USDC a placeholder
 * (`e2eNonPlaceholders`), so that it reaches nothing and `checkDeployable` refuses it, and no host
 * beyond its own and the allowed ones.
 * @param {{ name: string; text: string }[]} files
 * @returns {string[]} one line per finding, empty when it is the suite's bundle
 */
export const checkE2eBundle = (files) => {
  const carried = bundledConfig(files);
  const named = Object.keys(carried);
  if (!named.length) return ['MAINNET_E2E=1, but the bundle carries no mainnet configuration: it is the stub, not the end-to-end bundle'];
  const found = files.some((f) => f.name.endsWith('.js') && f.text.includes(LIVE_ENGINE_ROUTE)) ? [] : [`MAINNET_E2E=1, but the bundle does not hold the live engine (${LIVE_ENGINE_ROUTE})`];
  for (const [name, values] of Object.entries(carried)) if (values.length > 1) found.push(`the bundle carries ${values.length} values of ${name}`);
  let cfg;
  try {
    cfg = readMainnetConfig(Object.fromEntries(named.map((n) => [n, carried[n][0]])));
  } catch (e) {
    return [...found, `the bundle's mainnet configuration is refused: ${e.message}`, ...urlFindings(files, null)];
  }
  return [...found, ...e2eNonPlaceholders(cfg), ...urlFindings(files, cfg)];
};

/**
 * Whether the bundle's /.well-known/assetlinks.json is this network's (src/shell/assetLinks.ts):
 * the file the build writes when the network lists a fingerprint, byte for byte, and no file when
 * it lists none (never another network's package).
 * @param {string | null} actual the file's text, or null when the bundle has none
 * @param {'mainnet' | 'devnet'} network
 * @returns {string[]}
 */
export const assetLinksFindings = (actual, network) => {
  const expected = assetLinks(network);
  if (expected === null) return actual === null ? [] : [`${ASSET_LINKS_PATH}: ${network} lists no fingerprint, but the bundle serves one`];
  if (actual === null) return [`${ASSET_LINKS_PATH}: missing, though ${network} lists the Android shell's fingerprints`];
  return actual === expected ? [] : [`${ASSET_LINKS_PATH}: not the ${network} statement src/shell/assetLinks.ts writes`];
};

/** The bundle's /.well-known/assetlinks.json, or null. */
export const readAssetLinks = (dist) => (existsSync(join(dist, ASSET_LINKS_PATH)) ? readFileSync(join(dist, ASSET_LINKS_PATH), 'utf8') : null);

/** The .js files of `dist/assets`, and the .html and .webmanifest files of `dist`. */
export const readDist = (dist) => {
  const read = (dir, ext) =>
    readdirSync(dir)
      .filter((f) => f.endsWith(ext))
      .map((f) => ({ name: join(dir, f), text: readFileSync(join(dir, f), 'utf8') }));
  return [...read(join(dist, 'assets'), '.js'), ...read(dist, '.html'), ...read(dist, '.webmanifest')];
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const network = process.env.VITE_FADE_NETWORK || 'mainnet';
  if (network !== 'mainnet' && network !== 'devnet') {
    console.error(`check-bundle: VITE_FADE_NETWORK=${network}: only mainnet and devnet builds exist`);
    process.exit(1);
  }
  // the stub is built into its own directory, never where a deployable bundle goes (vite.config.ts)
  const stub = network === 'mainnet' && process.env.MAINNET_STUB === '1';
  // the end-to-end suite's bundle: placeholders only, in its own directory (vite.config.ts)
  const e2e = network === 'mainnet' && process.env.MAINNET_E2E === '1';
  if (stub && e2e) {
    console.error('check-bundle: MAINNET_STUB=1 and MAINNET_E2E=1 name two different bundles: set one');
    process.exit(1);
  }
  const dist = process.argv[2] ?? (stub ? 'dist-stub' : e2e ? 'dist-e2e' : 'dist');
  const files = readDist(dist);
  if (!files.some((f) => f.name.endsWith('.js'))) {
    console.error('check-bundle: no script in the bundle: build first');
    process.exit(1);
  }
  const found = checkBundle(files, network);
  found.push(...assetLinksFindings(readAssetLinks(dist), network));
  if (network === 'mainnet') found.push(...(e2e ? checkE2eBundle(files) : checkDeployable(files, stub)));
  if (found.length) {
    console.error(`check-bundle: the ${network} bundle holds what it must not:\n  ${found.join('\n  ')}`);
    // fail closed: a bundle that fails the check is not left where it could be deployed
    rmSync(dist, { recursive: true, force: true });
    console.error(`check-bundle: removed ${dist}`);
    process.exit(1);
  }
  console.log(`check-bundle: the ${network} bundle is clean`);
}
