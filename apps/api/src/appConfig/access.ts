// The founder behind a ConfigAdmin call, verified here whatever Fade admin checked before (defence
// in depth: a Worker given the service binding by mistake still cannot change a setting without a
// valid founder assertion). The same checks as Fade admin's `worker/access.ts` and Fade keeper's
// AlertSettings entrypoint, written with WebCrypto (no new dependency):
//
// - RS256 only, a key of the team's JWKS (`https://<ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs`)
//   named by the token's `kid`, at least 2048 bits, the signature checked before any claim is read;
// - `iss` `https://<ACCESS_TEAM_DOMAIN>`, `aud` holding `ACCESS_AUD` (Fade admin's Access
//   application), `exp` and `nbf` with no tolerance;
// - the `email` claim, lowercased, in `CONFIG_EDITORS`: the author of a change is that claim, never
//   a field of the request. A service token's assertion carries no e-mail: there is no machine
//   editor.
//
// Any unset or malformed setting, a missing or oversized assertion, a failed verification, a key
// set that cannot be fetched or an e-mail not listed is a refusal: fail closed.

/** The settings this module reads: the team (a var), the audience and the editors (secrets). */
export interface AccessEnv {
  /** The Access team's domain, `<team>.cloudflareaccess.com` (a var, as in Fade admin). */
  ACCESS_TEAM_DOMAIN?: string;
  /** Secret: Fade admin's Access application audience tag (the founder's existing file). */
  ACCESS_AUD?: string;
  /** Secret: the e-mails that may read and change the settings, comma separated (Fade admin's ADMIN_EMAILS). */
  CONFIG_EDITORS?: string;
}

export type AccessRefusal = 'not-configured' | 'no-assertion' | 'bad-assertion' | 'jwks-unavailable' | 'no-email' | 'email-not-allowed';

export type AccessResult = { ok: true; email: string } | { ok: false; reason: AccessRefusal };

/** An Access assertion is about 1 KB; anything far larger is refused before parsing. */
export const MAX_ASSERTION_CHARS = 8_192;
const TEAM_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/;
const AUD_TAG = /^[A-Za-z0-9._-]{8,256}$/;
const B64URL = /^[A-Za-z0-9_-]+$/;
/** The key set is fetched again after this long, and for an unknown `kid` at most this often. */
export const JWKS_MAX_AGE_MS = 600_000;
export const JWKS_COOLDOWN_MS = 30_000;
export const JWKS_TIMEOUT_MS = 5_000;
const JWKS_MAX_KEYS = 16;
/** RS256 keys shorter than 2048 bits are refused. */
const MIN_MODULUS_BYTES = 256;

export const teamDomain = (env: AccessEnv): string | null => {
  const t = (env.ACCESS_TEAM_DOMAIN ?? '').trim().toLowerCase();
  return TEAM_DOMAIN.test(t) ? t : null;
};

export const configEditors = (env: AccessEnv): Set<string> =>
  new Set(
    (env.CONFIG_EDITORS ?? '')
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e.length > 0),
  );

const fromB64url = (s: string): Uint8Array<ArrayBuffer> => {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

const jsonPart = (s: string): Record<string, unknown> | null => {
  try {
    const v: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(fromB64url(s)));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

type RsaJwk = { kty: 'RSA'; kid: string; n: string; e: string };

/** The keys of a JWKS answer usable for RS256 signatures; anything else in it is ignored. */
export const rs256Keys = (body: unknown): RsaJwk[] => {
  const keys = (body as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys)) throw new Error('the key set has no keys');
  const out: RsaJwk[] = [];
  for (const k of keys.slice(0, JWKS_MAX_KEYS)) {
    if (!k || typeof k !== 'object') continue;
    const { kty, kid, n, e, use, alg } = k as Record<string, unknown>;
    if (kty !== 'RSA' || typeof kid !== 'string' || !kid) continue;
    if (typeof n !== 'string' || !B64URL.test(n) || typeof e !== 'string' || !B64URL.test(e)) continue;
    if (use !== undefined && use !== 'sig') continue;
    if (alg !== undefined && alg !== 'RS256') continue;
    if (fromB64url(n).length < MIN_MODULUS_BYTES) continue;
    out.push({ kty, kid, n, e });
  }
  return out;
};

export type JwksFetch = (team: string) => Promise<unknown>;

/** One team's verifying keys by `kid`, fetched at most every JWKS_MAX_AGE_MS (again sooner for an unknown `kid`). */
export class JwksSource {
  private keys = new Map<string, CryptoKey>();
  private fetchedAt = -Infinity;
  private pending: Promise<void> | null = null;

  constructor(
    private readonly team: string,
    private readonly fetchSet: JwksFetch,
    private readonly now: () => number,
  ) {}

  async key(kid: string): Promise<CryptoKey | null> {
    const age = this.now() - this.fetchedAt;
    if (age >= JWKS_MAX_AGE_MS || (!this.keys.has(kid) && age >= JWKS_COOLDOWN_MS)) await this.refresh();
    return this.keys.get(kid) ?? null;
  }

  private refresh(): Promise<void> {
    this.pending ??= (async () => {
      try {
        const keys = new Map<string, CryptoKey>();
        for (const k of rs256Keys(await this.fetchSet(this.team))) {
          keys.set(k.kid, await crypto.subtle.importKey('jwk', { kty: k.kty, n: k.n, e: k.e }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));
        }
        this.keys = keys;
        this.fetchedAt = this.now();
      } finally {
        this.pending = null;
      }
    })();
    return this.pending;
  }
}

/**
 * The Worker's key set fetch: one GET, bounded by JWKS_TIMEOUT_MS, no redirect followed.
 * workerd refuses the "error" redirect mode with a TypeError before any request goes out, so the
 * fetch asks for 'manual' and refuses any 3xx (or an opaque redirect under Node) itself.
 */
export const fetchAccessJwks: JwksFetch = async (team) => {
  const res = await fetch(`https://${team}/cdn-cgi/access/certs`, {
    signal: AbortSignal.timeout(JWKS_TIMEOUT_MS),
    redirect: 'manual',
    headers: { accept: 'application/json' },
  });
  if ((res.status >= 300 && res.status < 400) || (res.type as string) === 'opaqueredirect') {
    throw new Error(`the key set redirected (${res.status})`);
  }
  if (!res.ok) throw new Error(`the key set answered ${res.status}`);
  return res.json();
};

const sources = new Map<string, JwksSource>();

/** The team's key source, one per isolate. */
export const accessJwks = (team: string): JwksSource => {
  let s = sources.get(team);
  if (!s) {
    s = new JwksSource(team, fetchAccessJwks, () => Date.now());
    sources.set(team, s);
  }
  return s;
};

export type AccessDeps = {
  keys: (team: string) => { key(kid: string): Promise<CryptoKey | null> };
  now: () => number;
};

/** The founder behind `assertion`, or why not; any doubt is a refusal. */
export const verifyAssertion = async (assertion: unknown, env: AccessEnv, deps: AccessDeps): Promise<AccessResult> => {
  const team = teamDomain(env);
  const aud = (env.ACCESS_AUD ?? '').trim();
  const editors = configEditors(env);
  if (!team || !AUD_TAG.test(aud) || editors.size === 0) return { ok: false, reason: 'not-configured' };
  if (typeof assertion !== 'string' || !assertion) return { ok: false, reason: 'no-assertion' };
  if (assertion.length > MAX_ASSERTION_CHARS) return { ok: false, reason: 'bad-assertion' };

  const parts = assertion.split('.');
  if (parts.length !== 3 || !parts.every((p) => B64URL.test(p))) return { ok: false, reason: 'bad-assertion' };
  const [h, p, s] = parts as [string, string, string];
  const header = jsonPart(h);
  if (!header || header.alg !== 'RS256' || 'crit' in header || 'b64' in header) return { ok: false, reason: 'bad-assertion' };
  const kid = header.kid;
  if (typeof kid !== 'string' || !kid) return { ok: false, reason: 'bad-assertion' };

  let key: CryptoKey | null;
  try {
    key = await deps.keys(team).key(kid);
  } catch {
    return { ok: false, reason: 'jwks-unavailable' };
  }
  if (!key) return { ok: false, reason: 'bad-assertion' };
  let valid = false;
  try {
    valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, fromB64url(s), new TextEncoder().encode(`${h}.${p}`));
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: 'bad-assertion' };

  // the signature holds: the claims are the team's
  const claims = jsonPart(p);
  if (!claims) return { ok: false, reason: 'bad-assertion' };
  const nowS = Math.floor(deps.now() / 1000);
  const { iss, exp, nbf } = claims;
  if (iss !== `https://${team}`) return { ok: false, reason: 'bad-assertion' };
  const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!auds.some((a) => a === aud)) return { ok: false, reason: 'bad-assertion' };
  if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= nowS) return { ok: false, reason: 'bad-assertion' };
  if (nbf !== undefined && (typeof nbf !== 'number' || nbf > nowS)) return { ok: false, reason: 'bad-assertion' };

  const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
  if (!email) return { ok: false, reason: 'no-email' };
  if (!editors.has(email)) return { ok: false, reason: 'email-not-allowed' };
  return { ok: true, email };
};
