// The sign token (docs/architecture.md §2): an HMAC over its stage, the pair, the amount, the
// slippage, the caller, the taker and the time. Two stages:
// - `quote`, handed out with every refresh quote (cached or not): it lets the caller take the
//   fresh quote right before a signature, from the sign budget, K per caller;
// - `build`, handed out only by that fresh quote, which reached Jupiter for this caller and is
//   bound to the taker: the build needs one.
// So every build follows a sign call the caller paid for out of its own K. It authorises
// nothing else: the Worker holds no Solana key and signs nothing.

export type SignStage = 'quote' | 'build';

export interface SignClaims {
  stage: SignStage;
  /** The wallet that will sign; '' for a quote-stage token. */
  taker: string;
  inputMint: string;
  outputMint: string;
  amount: bigint;
  slippageBps: number;
  caller: string;
}

export const MIN_SECRET_BYTES = 32;

const enc = new TextEncoder();

const message = (c: SignClaims, issuedAt: number): Uint8Array =>
  enc.encode(['swapback-sign-v2', c.stage, c.inputMint, c.outputMint, c.amount.toString(), String(c.slippageBps), c.caller, c.taker, String(issuedAt)].join('|'));

const b64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

const fromB64url = (s: string): Uint8Array | null => {
  if (!/^[A-Za-z0-9_-]{43}$/.test(s)) return null;
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '=');
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
};

const keys = new Map<string, Promise<CryptoKey>>();

const key = (secret: string): Promise<CryptoKey> => {
  let k = keys.get(secret);
  if (!k) {
    k = crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
    keys.set(secret, k);
  }
  return k;
};

export const usableSecret = (secret: string | undefined): secret is string =>
  typeof secret === 'string' && enc.encode(secret).length >= MIN_SECRET_BYTES;

/** `<issuedAt>.<mac>`, issuedAt in Unix seconds. */
export const issueSignToken = async (secret: string, claims: SignClaims, nowSecs: number): Promise<string> => {
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', await key(secret), message(claims, nowSecs)));
  return `${nowSecs}.${b64url(mac)}`;
};

/** True when the token was issued for these claims within `ttlSecs` (constant-time MAC check). */
export const checkSignToken = async (
  secret: string,
  token: string,
  claims: SignClaims,
  nowSecs: number,
  ttlSecs: number,
): Promise<boolean> => {
  const m = /^(\d{10})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!m) return false;
  const issuedAt = Number(m[1]);
  if (issuedAt > nowSecs + 5 || nowSecs - issuedAt > ttlSecs) return false;
  const mac = fromB64url(m[2]!);
  if (!mac) return false;
  return crypto.subtle.verify('HMAC', await key(secret), mac, message(claims, issuedAt));
};
