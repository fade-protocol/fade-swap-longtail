import type { Token } from './types';

const API = 'https://lite-api.jup.ag/swap/v1/quote';
const TIMEOUT_MS = 8_000;
const MAX_ROUTE_LABELS = 3;

export interface JupiterQuote {
  outAmount: number;
  minOut: number;
  priceImpactPct: number;
  route: string;
}

const units = (raw: unknown, decimals: number): number | null => {
  if (typeof raw !== 'string' || !/^\d{1,30}$/.test(raw)) return null;
  return Number(raw) / 10 ** decimals;
};

const routeLabel = (plan: unknown): string => {
  if (!Array.isArray(plan)) return 'Jupiter';
  const labels = plan
    .map((step) => (step as { swapInfo?: { label?: unknown } })?.swapInfo?.label)
    .filter((l): l is string => typeof l === 'string' && l.length > 0 && l.length <= 32);
  const unique = [...new Set(labels)].slice(0, MAX_ROUTE_LABELS);
  return unique.length > 0 ? unique.join(' · ') : 'Jupiter';
};

// No platform fee: the entry's cost is the only thing Fade Swap adds to the swap (docs/architecture.md A2).
export const jupiterQuote = async (
  pay: Token,
  receive: Token,
  inAmount: number,
  slippageBps: number,
): Promise<JupiterQuote | null> => {
  const amount = BigInt(Math.round(inAmount * 10 ** pay.decimals));
  if (amount <= 0n) return null;
  const params = new URLSearchParams({
    inputMint: pay.mint,
    outputMint: receive.mint,
    amount: amount.toString(),
    slippageBps: String(slippageBps),
  });
  const res = await fetch(`${API}?${params}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) return null;
  const body = (await res.json()) as Record<string, unknown>;
  const outAmount = units(body.outAmount, receive.decimals);
  const minOut = units(body.otherAmountThreshold, receive.decimals);
  const impact = Number(body.priceImpactPct);
  if (outAmount === null || minOut === null || !Number.isFinite(impact)) return null;
  return { outAmount, minOut, priceImpactPct: Math.abs(impact) * 100, route: routeLabel(body.routePlan) };
};
