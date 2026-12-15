// The no-USDC pair's conversion (docs/architecture.md §3, D-4, founders 7 December 2026): a buyer who
// swaps X to Y, neither of them USDC, and does not hold the entry's cost in USDC pays it from a
// second, small Jupiter route in the same transaction, X to his own USDC account, before the entry.
// Pure: the sizes both the quote and the swap use.

/** The conversion's share of the swap's input, parts per million: 1.005 %, the cost and its 0.5 % slippage. */
export const CONVERSION_PPM = 10_050n;
/**
 * The most a conversion may spend, parts per million of the swap's input: the verifier refuses a
 * larger one, whatever the composer asked (1.05 %, above 1.005 % and its rounding).
 */
export const MAX_CONVERSION_PPM = 10_500n;
/** Jupiter's `maxAccounts` for the main route and the conversion, then one lower retry of both (M4). */
export const TWO_ROUTE_TRIES = [
  { main: 30, conversion: 16 },
  { main: 24, conversion: 12 },
] as const;

/** The conversion the quote prices: 1.005 % of the input, rounded up. */
export const conversionProbe = (amountIn: bigint): bigint => (amountIn * CONVERSION_PPM + 999_999n) / 1_000_000n;

/**
 * The swap's value, USDC base units, from the probe's quote: the least USDC its 1.005 % of the
 * input brings, scaled to the whole input. Its 1 % (the entry's cost uncapped) is then at most the
 * probe's minimum out, so the probe alone always pays for an uncapped entry.
 */
export const valueFromProbe = (probeMinOut: bigint): bigint => (probeMinOut * 1_000_000n) / CONVERSION_PPM;

/**
 * The input converted for an entry of `cost`: the probe, or a proportional part of it when the
 * entry is capped below 1 % of the value (A9), rounded up; never more than the probe.
 */
export const conversionFor = (probeIn: bigint, value: bigint, cost: bigint): bigint => {
  if (value <= 0n || cost * 100n >= value) return probeIn;
  const scaled = (probeIn * cost * 100n + value - 1n) / value;
  return scaled < probeIn ? scaled : probeIn;
};

/** Whether a conversion stays within its bound: at most 1.05 % of the swap's input, and something. */
export const conversionWithinBound = (conversionIn: bigint, amountIn: bigint): boolean =>
  conversionIn > 0n && conversionIn * 1_000_000n <= amountIn * MAX_CONVERSION_PPM;

/**
 * The most the probe may value the swap above an independent figure, parts per million: 5 %. The
 * probe is a quote only; when the buyer pays the entry from USDC he holds it is never executed, so
 * nothing on chain bounds the value it gives, and the entry's cost is 1 % of it.
 */
export const PROBE_TOLERANCE_PPM = 1_050_000n;

/**
 * The independent figure a probe's value is held to, USDC base units: the input at its own USD
 * price, or, without one, the main route's minimum out at the output's USD price; null without
 * either (the quote is then refused).
 */
export const probeReference = (inAmount: number, payUsdPrice: number | null, minOut: number, receiveUsdPrice: number | null): bigint | null => {
  const usd = payUsdPrice !== null && payUsdPrice > 0 ? inAmount * payUsdPrice : receiveUsdPrice !== null && receiveUsdPrice > 0 ? minOut * receiveUsdPrice : null;
  return usd === null || !Number.isFinite(usd) || usd <= 0 ? null : BigInt(Math.floor(usd * 1e6));
};

/**
 * The amount a side's USD price is applied to for the probe's reference: its UI amount, or, for a
 * scaled token (UI multiplier `k` above 1), its unscaled amount, whichever is smaller. Jupiter's
 * price for a scaled mint is not confirmed to be per UI unit (no recording of a mint with k other
 * than 1 yet): the smaller amount keeps the 5 % bound at least as tight under either reading.
 */
export const referenceAmount = (uiAmount: number, k: number): number => (Number.isFinite(k) && k > 1 ? uiAmount / k : uiAmount);

/** Whether the probe's value stays within 5 % above its independent figure. */
export const probeWithinReference = (value: bigint, reference: bigint | null): boolean =>
  reference !== null && value * 1_000_000n <= reference * PROBE_TOLERANCE_PPM;
