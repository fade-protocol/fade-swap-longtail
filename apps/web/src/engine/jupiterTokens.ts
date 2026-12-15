import { TOKEN_PROGRAM, extensionSummary } from './token2022';
import type { Token, TokenAudit } from './types';

const API = 'https://lite-api.jup.ag/tokens/v2';
const TIMEOUT_MS = 8_000;

/**
 * Under this liquidity a token is said to have low liquidity (ui/tokenRisk.ts): a warning, no longer
 * a refusal (founders, 15 December 2026, D18; before, the eligibility threshold, O11).
 */
export const LIQUIDITY_THRESHOLD_USD = 250_000;

export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const SOL_MINT = 'So11111111111111111111111111111111111111112';

const LOCAL_LOGOS: Record<string, string> = {
  [USDC_MINT]: '/tokens/usdc.webp',
  [SOL_MINT]: '/tokens/sol.webp',
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: '/tokens/usdt.webp',
  JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN: '/tokens/jup.webp',
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263: '/tokens/bonk.webp',
};

export const PINNED_MINTS = Object.keys(LOCAL_LOGOS);

const placeholder = (mint: string, symbol: string, name: string, decimals: number, displayDecimals: number): Token => ({
  mint,
  symbol,
  name,
  decimals,
  displayDecimals,
  logo: LOCAL_LOGOS[mint] ?? null,
  usdPrice: null,
  liquidityUsd: null,
  verified: true,
  eligible: true,
});

export const INITIAL_PAY = placeholder(USDC_MINT, 'USDC', 'USD Coin', 6, 2);
export const INITIAL_RECEIVE = placeholder(SOL_MINT, 'SOL', 'Wrapped SOL', 9, 4);

const displayDecimalsFor = (price: number | null): number => {
  if (price === null) return 4;
  if (price >= 1_000) return 6;
  if (price >= 10) return 4;
  if (price >= 0.01) return 2;
  return 0;
};

const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length > 0 ? v.slice(0, max) : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);
const pct = (v: unknown): number | null => {
  const n = num(v);
  return n !== null && n <= 100 ? n : null;
};

/**
 * Jupiter's audit of a token (`audit`, `holderCount`), or null when it says nothing: display only.
 * Jupiter's own answer (`fromJupiter`) sets `mintAuthorityDisabled` and `freezeAuthorityDisabled` only
 * when true (its USDC carries neither, its wrapped SOL both): with an audit that reads them (a flag or
 * the top holders' share present), an absent one is false; otherwise unknown.
 * The Worker's answer says null when it does not know.
 */
export const auditOf = (audit: unknown, holderCount: unknown, fromJupiter = false): TokenAudit | null => {
  const given = !!audit && typeof audit === 'object';
  const a = given ? (audit as Record<string, unknown>) : {};
  // an audit Jupiter computed holds one of the flags or the top holders' share; one without (only
  // `isSus`, say) leaves the authorities unknown rather than said to be kept
  const read = given && (a.mintAuthorityDisabled !== undefined || a.freezeAuthorityDisabled !== undefined || typeof a.topHoldersPercentage === 'number');
  const flag = (v: unknown) => (fromJupiter ? (read ? v === true : null) : bool(v));
  const holders = num(holderCount);
  const out: TokenAudit = {
    mintAuthorityDisabled: flag(a.mintAuthorityDisabled),
    freezeAuthorityDisabled: flag(a.freezeAuthorityDisabled),
    topHoldersPct: pct(a.topHoldersPercentage),
    holders: holders !== null && Number.isInteger(holders) ? holders : null,
  };
  return Object.values(out).some((v) => v !== null) ? out : null;
};

const safeIcon = (v: unknown): string | null => {
  const s = str(v, 512);
  if (!s) return null;
  try {
    return new URL(s).protocol === 'https:' ? s : null;
  } catch {
    return null;
  }
};

export const toToken = (raw: unknown): Token | null => {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const mint = str(r.id, 64);
  const symbol = str(r.symbol, 16);
  const decimals = num(r.decimals);
  if (!mint || !symbol || decimals === null) return null;
  const usdPrice = num(r.usdPrice);
  const liquidityUsd = num(r.liquidity);
  const verified = r.isVerified === true;
  const stable = Array.isArray(r.tags) && r.tags.includes('stable');
  // the live engine's rule (live/engine.ts `unsupportedOf`): only a technical impossibility refuses, a
  // Token-2022 mint whose extensions, as served with the list, fail the policy (engine/token2022.ts);
  // Jupiter's own list carries none, so a Token-2022 token is listed, as the live engine lists one the
  // Worker did not read. Flagged, unverified or thin, it is swapped with its risks said (D18)
  const tokenProgram = typeof r.tokenProgram === 'string' ? r.tokenProgram : undefined;
  const extensions = tokenProgram !== undefined && tokenProgram !== TOKEN_PROGRAM ? extensionSummary(r.extensions) : null;
  const refusal = extensions?.refusal ?? null;
  return {
    mint,
    symbol,
    name: str(r.name, 48) ?? symbol,
    decimals,
    displayDecimals: stable ? 2 : displayDecimalsFor(usdPrice),
    logo: LOCAL_LOGOS[mint] ?? safeIcon(r.icon),
    usdPrice,
    liquidityUsd,
    verified,
    eligible: refusal === null,
    unsupported: refusal,
    flagged: r.audit !== null && typeof r.audit === 'object' && (r.audit as Record<string, unknown>).isSus === true,
    audit: auditOf(r.audit, r.holderCount, true),
    ...(tokenProgram !== undefined ? { tokenProgram } : {}),
    ...(extensions ? { extensions, uiMultiplier: extensions.uiMultiplier } : {}),
  };
};

const fetchTokens = async (path: string): Promise<Token[]> => {
  const res = await fetch(`${API}/${path}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Token list request failed (${res.status})`);
  const body: unknown = await res.json();
  return Array.isArray(body) ? body.map(toToken).filter((t): t is Token => t !== null) : [];
};

const dedupe = (tokens: Token[]): Token[] => {
  const seen = new Set<string>();
  return tokens.filter((t) => !seen.has(t.mint) && seen.add(t.mint));
};

export const byMints = (mints: string[]): Promise<Token[]> =>
  fetchTokens(`search?query=${encodeURIComponent(mints.join(','))}`);

export const popularTokens = async (): Promise<Token[]> => {
  const [pinned, top] = await Promise.all([byMints(PINNED_MINTS), fetchTokens('toporganicscore/24h?limit=50')]);
  const pinnedInOrder = PINNED_MINTS.map((m) => pinned.find((t) => t.mint === m)).filter((t): t is Token => !!t);
  return dedupe([...pinnedInOrder, ...top]);
};

export const searchTokens = (query: string): Promise<Token[]> => fetchTokens(`search?query=${encodeURIComponent(query.trim().slice(0, 64))}`);
