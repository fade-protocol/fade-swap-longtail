// The app's dynamic settings, read from Fade Swap's Worker (`GET /v1/config`, apps/api
// src/appConfig/route.ts; the registry in @swapback/app-config). Presentation and UX only: the
// first and only key today preselects a reward share (defaultShare). Nothing on the money path
// reads this module: no quote, no entry plan, no build, no check before signing
// (remoteConfig.test.ts holds the imports to it).
//
// - The URL comes from the build's network: a mainnet build asks its own origin (`/v1/config`,
//   swap.fade.finance, inside the page's connect-src 'self'), a devnet build the devnet API Worker
//   (swap-api-devnet.fade.finance, which answers the devnet demo's origin with CORS); the dev
//   server's simulation asks nothing and runs on the compiled defaults.
// - One fetch, abandoned after FETCH_TIMEOUT_MS: the app never waits on its settings.
// - Each key parsed on its own (parseAppConfigValues): a missing value, or one out of its enum,
//   takes its default; an unknown key is dropped.
// - The last good answer is kept on the device (`swapback.config.v1.<network>`) for CACHE_TTL_MS:
//   the next start reads it at once, then asks again in the background.
import { appConfigDefaults, parseAppConfigValues, type AppConfigValues } from '@swapback/app-config';
import { readJson, writeJson } from './storage';

export const FETCH_TIMEOUT_MS = 1_500;
export const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/** The settings in force: `version` null when they are the compiled defaults (never read, or too old). */
export interface RemoteConfig {
  values: AppConfigValues;
  version: number | null;
}

export const COMPILED_CONFIG: RemoteConfig = { values: appConfigDefaults(), version: null };

/** Where this build reads its settings, or null (the simulation: compiled defaults only). */
export const configUrl = (): string | null =>
  // tested in place, so a mainnet bundle carries no devnet URL (scripts/check-bundle.mjs)
  import.meta.env.VITE_FADE_NETWORK === 'mainnet'
    ? '/v1/config'
    : import.meta.env.VITE_FADE_NETWORK === 'devnet'
      ? 'https://swap-api-devnet.fade.finance/v1/config'
      : null;

const cacheKey = (network: string) => `swapback.config.v1.${network}`;

type Cached = { values: unknown; version: unknown; savedAt: unknown };

/** The answer kept on this device, when younger than CACHE_TTL_MS; otherwise null. */
export const readCachedConfig = (network: string, nowMs: number = Date.now()): RemoteConfig | null => {
  const c = readJson<Cached | null>(cacheKey(network), null);
  if (!c || typeof c !== 'object' || typeof c.savedAt !== 'number' || typeof c.version !== 'number') return null;
  if (!(nowMs - c.savedAt >= 0 && nowMs - c.savedAt < CACHE_TTL_MS)) return null;
  if (!Number.isSafeInteger(c.version) || c.version < 0) return null;
  return { values: parseAppConfigValues(c.values), version: c.version };
};

/** GET /v1/config's answer as the app reads it, or null when it is not one. */
export const parseConfigAnswer = (body: unknown): RemoteConfig | null => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const { version, values } = body as { version?: unknown; values?: unknown };
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) return null;
  return { values: parseAppConfigValues(values), version };
};

/** Asks `url` once, FETCH_TIMEOUT_MS at most; the settings, kept on the device, or null on any failure or the Worker's fallback (version 0). */
export const fetchConfig = async (url: string, network: string, fetchFn: typeof fetch = fetch, nowMs: () => number = Date.now): Promise<RemoteConfig | null> => {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), FETCH_TIMEOUT_MS);
  try {
    const r = await fetchFn(url, { signal: abort.signal, headers: { accept: 'application/json' } });
    if (!r.ok) return null;
    const read = parseConfigAnswer(await r.json());
    // version 0 is the Worker's own fallback (its store did not answer, or holds nothing yet): the
    // compiled defaults, never a good answer to keep over the device's copy of a real version
    if (!read || read.version === 0) return null;
    writeJson(cacheKey(network), { values: read.values, version: read.version, savedAt: nowMs() });
    return read;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};

const network = (): string => import.meta.env.VITE_FADE_NETWORK ?? 'simulated';

/** The settings to start with, at once: the device's copy, else the compiled defaults (always, in the simulation). */
export const startingConfig = (net: string = network(), url: string | null = configUrl()): RemoteConfig =>
  url === null ? COMPILED_CONFIG : (readCachedConfig(net) ?? COMPILED_CONFIG);

/** The settings asked again in the background: what the Worker answered, or null (none asked, or any failure). */
export const refreshConfig = (net: string = network(), url: string | null = configUrl(), fetchFn?: typeof fetch): Promise<RemoteConfig | null> =>
  url === null ? Promise.resolve(null) : fetchConfig(url, net, fetchFn);
