// `POST /v1/faucet`, env devnet only: the devnet demo's "Get devnet USDC" (apps/web/src/devnet/faucet.ts),
// forwarded to Fade's devnet faucet (FADE_DEVNET_FAUCET). Fade's keeper answers its faucet route for
// Fade's own origins only (docs/architecture.md §12, G9); this Worker calls it server side, with no
// Origin header, as the dev server's proxy does (apps/web/vite.config.ts), for the pages in
// ALLOWED_ORIGINS. The devnet demo is static files (swapback-devnet), so the route lives here.
//
// It answers only when the var NETWORK is exactly "devnet": any other value, or none, answers 404,
// so mainnet's Worker never has it. It holds no key and no wallet: the faucet is Fade's, sends devnet
// tokens only and refuses every mainnet claim. One body shape in (`{ "owner": <address> }`, at most
// MAX_BODY_BYTES), one out: the faucet's answer reduced to the fields the page reads (`usdc`, `sol`:
// base units as digits; `error`: a short text; `retryAt`: a time in ms), with its status. The per-IP
// binding (IP_LIMIT, the API's) runs before the faucet is called; the faucet keeps its own limits.
import { readConfig, type Env } from './config';
import { isAddress } from './encode';

export const FAUCET_PATH = '/v1/faucet';
/** Fade's devnet keeper's faucet route (fade-protocol/fade, its devnet keeper API). */
export const FADE_DEVNET_FAUCET = 'https://api.fade.finance/v1/faucet';
export const MAX_BODY_BYTES = 1024;
export const FAUCET_TIMEOUT_MS = 20_000;
const IP_LIMIT_RETRY_SECS = 60;

const HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

const json = (cors: Record<string, string>, status: number, body: unknown, extra: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { ...HEADERS, ...cors, ...extra } });

/** The faucet's answer, reduced to what the page reads; anything else is dropped. */
export const faucetAnswer = (raw: unknown): Record<string, string | number> => {
  const out: Record<string, string | number> = {};
  if (!raw || typeof raw !== 'object') return out;
  const r = raw as Record<string, unknown>;
  for (const k of ['usdc', 'sol'] as const) if (typeof r[k] === 'string' && /^\d{1,20}$/.test(r[k] as string)) out[k] = r[k] as string;
  if (typeof r.error === 'string') out.error = r.error.replace(/[^\x20-\x7e]/g, '').slice(0, 120);
  if (typeof r.retryAt === 'number' && Number.isSafeInteger(r.retryAt) && r.retryAt > 0) out.retryAt = r.retryAt;
  return out;
};

export const handleFaucet = async (request: Request, env: Env, ip: string, upstream: typeof fetch = fetch): Promise<Response> => {
  if (env.NETWORK !== 'devnet') return json({}, 404, { error: 'not_found' });
  let allowed: ReadonlySet<string>;
  try {
    allowed = readConfig(env).allowedOrigins;
  } catch {
    return json({}, 503, { error: 'misconfigured' });
  }
  const origin = request.headers.get('origin');
  // a page's call only: the faucet is the devnet demo's button, not an open relay
  if (origin === null || !allowed.has(origin)) return json({}, 403, { error: 'origin_not_allowed' }, { vary: 'Origin' });
  const cors = { 'access-control-allow-origin': origin, vary: 'Origin' };
  if (request.method === 'OPTIONS')
    return new Response(null, {
      status: 204,
      headers: { ...cors, 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '600' },
    });
  if (request.method !== 'POST') return json(cors, 405, { error: 'method_not_allowed' }, { allow: 'POST, OPTIONS' });

  const { success } = await env.IP_LIMIT.limit({ key: `faucet:${ip}` });
  if (!success) return json(cors, 429, { error: 'rate limited' }, { 'retry-after': String(IP_LIMIT_RETRY_SECS) });

  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return json(cors, 413, { error: 'body too large' });
  let owner: unknown;
  try {
    owner = (JSON.parse(text) as { owner?: unknown } | null)?.owner;
  } catch {
    owner = undefined;
  }
  if (typeof owner !== 'string' || !isAddress(owner)) return json(cors, 400, { error: 'owner is not a Solana address' });

  let res: Response;
  try {
    res = await upstream(FADE_DEVNET_FAUCET, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ owner }),
      signal: AbortSignal.timeout(FAUCET_TIMEOUT_MS),
    });
  } catch {
    return json(cors, 502, { error: 'faucet unreachable' });
  }
  const body = await res.json().catch(() => null);
  if (body === null) return json(cors, 502, { error: 'faucet unavailable' });
  // the faucet's own status, kept within what the page reads: success, a refusal, or a failure
  const status = res.ok ? 200 : res.status >= 400 && res.status < 600 ? res.status : 502;
  return json(cors, status, faucetAnswer(body));
};
