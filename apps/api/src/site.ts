// The app's static files (apps/web/dist, the mainnet build), served by this Worker in env mainnet
// at swap.fade.finance with the API (/v1/*) and the RPC proxy (/rpc) on the same origin, under
// the security headers below. Env devnet and the top level bind no assets: they serve no page.
//
// The Content Security Policy allows only what a mainnet bundle reaches (docs/mainnet-values.md):
// - scripts and styles from the page's own origin; inline styles for the mobile wallet adapter's
//   modal, which writes its own <style>, and Google Fonts' stylesheet, which index.html and that
//   modal load (fonts from fonts.gstatic.com);
// - connections to the page's own origin (the Worker's /v1/* and /rpc: the only RPC), Fade's API
//   (FADE_API_ORIGIN: the wallet history), and the mobile wallet adapter's loopback: the wallet on
//   the same Android device answers on ws://localhost:<port>, after a probe of http://localhost;
// - images from any https host (the token icons Jupiter lists), data: and blob: (the share card);
// - no frame, no object, no form, no base, no worker.
// Wallet Standard extensions (Phantom, Solflare, Backpack) talk to the page through the window,
// not the network: they need nothing here.
//
// Caching: Vite names every file under /assets/ by a hash of its content, so a name never serves
// other bytes: those are kept a year without a question (IMMUTABLE_ASSETS); the page itself and
// every other file keep the assets binding's own "revalidate each time" (max-age=0,
// must-revalidate), so a deploy shows at the next load.
import type { Env } from './config';

/** The cache-control of a hashed build file (/assets/*): a returning visit loads it from the browser. */
export const IMMUTABLE_ASSETS = 'public, max-age=31536000, immutable';

export const contentSecurityPolicy = (fadeApiOrigin: string): string =>
  [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    'font-src https://fonts.gstatic.com',
    "img-src 'self' https: data: blob:",
    `connect-src 'self' ${fadeApiOrigin} ws://localhost:* http://localhost`,
    "manifest-src 'self'",
    "worker-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');

export class SiteConfigError extends Error {}

/** FADE_API_ORIGIN as the policy names it: an https origin, nothing else. */
export const fadeApiOrigin = (raw: string | undefined): string => {
  if (!raw) throw new SiteConfigError('FADE_API_ORIGIN is not set');
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new SiteConfigError('FADE_API_ORIGIN is not an origin');
  }
  if (u.protocol !== 'https:' || u.origin !== raw) throw new SiteConfigError('FADE_API_ORIGIN is not an https origin');
  return raw;
};

export const siteHeaders = (fadeApi: string): Record<string, string> => ({
  'content-security-policy': contentSecurityPolicy(fadeApi),
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=()',
  'cross-origin-opener-policy': 'same-origin-allow-popups',
  'strict-transport-security': 'max-age=31536000',
});

/** A static file, or 404 where no assets are bound. Never anything but GET and HEAD. */
export const serveSite = async (request: Request, env: Env): Promise<Response> => {
  const plain = { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff' };
  if (!env.ASSETS) return new Response('not found', { status: 404, headers: plain });
  let headers: Record<string, string>;
  try {
    headers = siteHeaders(fadeApiOrigin(env.FADE_API_ORIGIN));
  } catch (e) {
    if (e instanceof SiteConfigError) console.error(`site config: ${e.message}`);
    return new Response('misconfigured', { status: 503, headers: plain });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('method not allowed', { status: 405, headers: { ...plain, allow: 'GET, HEAD' } });
  const res = await env.ASSETS.fetch(request);
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(headers)) out.headers.set(k, v);
  // a hashed file found (or found unchanged): never a missing one, which a later deploy may add, nor
  // a page answered in its place (were the binding ever to serve one for a missing file)
  const hashed = new URL(request.url).pathname.startsWith('/assets/') && !/^text\/html/i.test(out.headers.get('content-type') ?? '');
  if ((out.status === 200 || out.status === 304) && hashed) out.headers.set('cache-control', IMMUTABLE_ASSETS);
  return out;
};
