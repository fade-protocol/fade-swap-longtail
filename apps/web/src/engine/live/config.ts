// The mainnet build's configuration, one place for every value the live engine needs that is not
// decided yet or must not be guessed: Fade's mainnet program (not decided, Q8), its USDC mint, Fade
// Swap's share account (the USDC account of the founders' cold key, A10), Fade Swap's Worker,
// Fade's mainnet API and the RPC endpoint. Read from the build's environment by vite.config.ts and
// src/engine/live/network.ts. Fails closed: a value that is set but malformed, or a set that is
// incomplete, fails the build; no value set at all builds the stub that refuses every swap. A devnet
// value (program, USDC, share account) is refused: one build never mixes the two networks.
// Plain TypeScript with no import of the app, so the Vite config can run it.

export const MAINNET_ENV = {
  program: 'VITE_MAINNET_FADE_PROGRAM',
  usdcMint: 'VITE_MAINNET_USDC_MINT',
  shareAccount: 'VITE_MAINNET_SHARE_ACCOUNT',
  swapApiUrl: 'VITE_MAINNET_SWAP_API_URL',
  apiUrl: 'VITE_MAINNET_FADE_API_URL',
  rpcUrl: 'VITE_MAINNET_RPC_URL',
} as const;

export type MainnetKey = keyof typeof MAINNET_ENV;

/** The one place the mainnet build takes its values from: committed, public (they all end up in the bundle). */
export const MAINNET_VALUES_FILE = 'mainnet-values.json';

/** Circle's USDC on mainnet: public, set in MAINNET_VALUES_FILE, checked here so that it never drifts. */
export const MAINNET_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

/** The Worker's RPC proxy route (apps/api src/rpc.ts): the only RPC URL a mainnet bundle may name. */
export const RPC_PROXY_PATH = '/rpc';

/** The explorer link of a mainnet transaction (explorer.solana.com defaults to mainnet). */
export const MAINNET_EXPLORER_TX = 'https://explorer.solana.com/tx/';

/**
 * MAINNET_VALUES_FILE's content: an object naming exactly the `VITE_MAINNET_*` names, each a
 * string, "" for a value not supplied yet. Throws on any other shape.
 */
export const parseMainnetValues = (text: string): Record<string, string> => {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new MainnetConfigError(`${MAINNET_VALUES_FILE} is not JSON`);
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new MainnetConfigError(`${MAINNET_VALUES_FILE} is not an object`);
  const names = Object.values(MAINNET_ENV) as string[];
  const keys = Object.keys(v);
  const unknown = keys.filter((k) => !names.includes(k));
  if (unknown.length) throw new MainnetConfigError(`${MAINNET_VALUES_FILE} names ${unknown.join(', ')}, which the build does not read`);
  const missing = names.filter((n) => !keys.includes(n));
  if (missing.length) throw new MainnetConfigError(`${MAINNET_VALUES_FILE} lacks ${missing.join(', ')}`);
  for (const [k, x] of Object.entries(v)) if (typeof x !== 'string') throw new MainnetConfigError(`${MAINNET_VALUES_FILE}: ${k} is not a string`);
  return v as Record<string, string>;
};

/** The names MAINNET_VALUES_FILE leaves empty: what the founders still have to supply. */
export const unsuppliedValues = (values: Record<string, string>): string[] => Object.entries(values).filter(([, x]) => x.trim() === '').map(([k]) => k);
export type MainnetConfig = Record<MainnetKey, string>;

/** Devnet's own addresses (Fade's devnet program and USDC, Fade Swap's devnet share account). */
const DEVNET_ADDRESSES = new Set([
  'FADEqXiuK5nK2KgigvUXMKRxccN27Nq7CwSLggwoWT3z',
  '4Bhynkq8NVXwijur3SBuyZoDzAaMpqsD1XPdTY3kCxWQ',
  'GAqHCA1hqFYUzD18CsK5Rz1q7XWHZAnwLkUdDmLavGvA',
]);

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** Base58 that decodes to exactly 32 bytes, in its canonical spelling. */
export const isBase58Address = (s: string): boolean => {
  if (s.length < 32 || s.length > 44) return false;
  let n = 0n;
  for (const c of s) {
    const v = ALPHABET.indexOf(c);
    if (v < 0) return false;
    n = n * 58n + BigInt(v);
  }
  let bytes = 0;
  while (n > 0n) {
    bytes++;
    n >>= 8n;
  }
  for (const c of s) {
    if (c !== '1') break;
    bytes++;
  }
  return bytes === 32;
};

const httpsOrigin = (s: string): boolean => {
  try {
    const u = new URL(s);
    return u.protocol === 'https:' && u.username === '' && u.password === '' && u.search === '' && u.hash === '';
  } catch {
    return false;
  }
};

export class MainnetConfigError extends Error {}

/**
 * The mainnet configuration from `env`: null when none of it is set (the live engine stays the stub
 * that refuses every swap), the values when all are set and valid; throws otherwise.
 */
export const readMainnetConfig = (env: Record<string, string | undefined>): MainnetConfig | null => {
  const keys = Object.keys(MAINNET_ENV) as MainnetKey[];
  const raw = Object.fromEntries(keys.map((k) => [k, env[MAINNET_ENV[k]]?.trim() || undefined])) as Record<MainnetKey, string | undefined>;
  const unset = keys.filter((k) => raw[k] === undefined);
  if (unset.length === keys.length) return null;
  if (unset.length > 0) throw new MainnetConfigError(`the mainnet configuration is incomplete: set ${unset.map((k) => MAINNET_ENV[k]).join(', ')}`);
  const cfg = raw as MainnetConfig;
  for (const k of ['program', 'usdcMint', 'shareAccount'] as const) {
    if (!isBase58Address(cfg[k])) throw new MainnetConfigError(`${MAINNET_ENV[k]} is not a Solana address`);
    if (DEVNET_ADDRESSES.has(cfg[k])) throw new MainnetConfigError(`${MAINNET_ENV[k]} is a devnet address`);
  }
  if (cfg.usdcMint !== MAINNET_USDC) throw new MainnetConfigError(`${MAINNET_ENV.usdcMint} is not Circle's USDC (${MAINNET_USDC})`);
  if (new Set([cfg.program, cfg.usdcMint, cfg.shareAccount]).size !== 3) throw new MainnetConfigError('the mainnet program, USDC mint and share account must differ');
  for (const k of ['swapApiUrl', 'apiUrl', 'rpcUrl'] as const) {
    if (!httpsOrigin(cfg[k])) throw new MainnetConfigError(`${MAINNET_ENV[k]} is not an https URL without credentials or query`);
    if (/devnet/i.test(cfg[k])) throw new MainnetConfigError(`${MAINNET_ENV[k]} names devnet`);
    cfg[k] = cfg[k].replace(/\/$/, '');
  }
  // the browser reaches the chain only through Fade Swap's own Worker (apps/api, its /rpc route):
  // never a provider's URL, which would carry its key or spend Fade's own budget
  if (cfg.rpcUrl !== `${cfg.swapApiUrl}${RPC_PROXY_PATH}`) throw new MainnetConfigError(`${MAINNET_ENV.rpcUrl} is not Fade Swap's RPC proxy, ${MAINNET_ENV.swapApiUrl} followed by ${RPC_PROXY_PATH}`);
  return cfg;
};

/** Hosts reserved for tests and examples (RFC 2606, RFC 6761), loopback and IP literals: never a deployed endpoint. */
const PLACEHOLDER_HOST = /(^|\.)(invalid|test|example|localhost|local)$|(^|\.)example\.(com|net|org)$|\.trycloudflare\.com$|^[\d.]+$|^\[/i;
/** The test suite's placeholder mainnet addresses (`live/testing.ts`, `live/live.test.ts`). */
const PLACEHOLDER_ADDRESSES = new Set([
  'GA5jhYrymnpMNrprG2qHQxEkztgYoNqvfKzvJWpLYAYW',
  'A4pPqkjBTD65xVqhWjPUvuYswBTo7PD24rf6HhcagUe4',
  '2Xa1Jjj35FvWuspDiJP2N4pomKfKMWeri9yxHciGq6nM',
]);

/**
 * Why a valid configuration is still not one to deploy: a value that is a placeholder (a reserved
 * test host, a dev tunnel, an IP literal, or an address of the test suite). Empty when deployable.
 * The tests build with such values on purpose; vite.config.ts and scripts/check-bundle.mjs refuse them.
 */
export const mainnetPlaceholders = (cfg: MainnetConfig): string[] => {
  const found: string[] = [];
  for (const k of ['program', 'usdcMint', 'shareAccount'] as const)
    if (PLACEHOLDER_ADDRESSES.has(cfg[k])) found.push(`${MAINNET_ENV[k]} is a placeholder address of the test suite`);
  for (const k of ['swapApiUrl', 'apiUrl', 'rpcUrl'] as const) {
    const host = hostOf(cfg[k]);
    if (PLACEHOLDER_HOST.test(host)) found.push(`${MAINNET_ENV[k]} is a placeholder host (${host})`);
  }
  return found;
};

// `rpc.example.invalid.` is the same host as `rpc.example.invalid`
const hostOf = (url: string) => new URL(url).hostname.replace(/\.$/, '');

/** The end-to-end suite's own values file (apps/web/e2e), for the bundle it builds with MAINNET_E2E=1. */
export const E2E_VALUES_FILE = 'e2e/live/values.json';

/**
 * Why a configuration is not one the end-to-end suite may build with (MAINNET_E2E=1, into
 * dist-e2e): every value but Circle's USDC must be a placeholder (a test suite address, a reserved
 * test host), so that the bundle the suite runs can never reach a real endpoint nor be mistaken for
 * a deployable one. Empty when every value is a placeholder.
 */
export const e2eNonPlaceholders = (cfg: MainnetConfig): string[] => {
  const found: string[] = [];
  for (const k of ['program', 'shareAccount'] as const) if (!PLACEHOLDER_ADDRESSES.has(cfg[k])) found.push(`${MAINNET_ENV[k]} is not a placeholder address of the test suite`);
  for (const k of ['swapApiUrl', 'apiUrl', 'rpcUrl'] as const) if (!/(^|\.)invalid$/i.test(hostOf(cfg[k]))) found.push(`${MAINNET_ENV[k]} is not a reserved .invalid host`);
  return found;
};
