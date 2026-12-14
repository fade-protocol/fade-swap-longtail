import type { Token } from './types';

const API = 'https://lite-api.jup.ag/tokens/v2';
const TIMEOUT_MS = 8_000;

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
    eligible: verified && (liquidityUsd ?? 0) >= LIQUIDITY_THRESHOLD_USD,
    unsupported: !verified ? 'unverified' : (liquidityUsd ?? 0) < LIQUIDITY_THRESHOLD_USD ? 'illiquid' : null,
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
