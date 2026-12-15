export const fmt = (n: number, decimals: number): string =>
  n.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });

export const money = (n: number): string => fmt(n, 2);

/** N of "1 in N" as shown (engine/entryPlan.ts `oddsOf`): "10.4", "100" (never "100.0"), "1,037" from 1,000. */
export const oddsText = (n: number): string => (n >= 1_000 ? Math.ceil(n).toLocaleString('en-US') : Number.isInteger(n) ? String(n) : n.toFixed(1));

/** A balance held, in a list: one that rounds to nothing at its decimals reads "<0.01" (or "<1"), never "0". */
export const heldText = (n: number, displayDecimals: number): string => {
  const step = 10 ** -displayDecimals;
  return n > 0 && n < step ? `<${fmt(step, displayDecimals)}` : fmt(n, displayDecimals);
};

/**
 * An amount held, as the token picker lists it on the right: "4.2M" from a million, whole from ten
 * thousand, at most 2 decimals from a thousand, 4 from one, the token's own below one (never more
 * than its own); no trailing zero; one that rounds to nothing reads "<0.0001", never "0".
 */
export const pickerAmount = (n: number, displayDecimals: number): string => {
  if (n >= 1e6) return compact(n);
  const decimals = Math.max(0, Math.min(displayDecimals, n >= 1e4 ? 0 : n >= 1e3 ? 2 : n >= 1 ? 4 : 6));
  const step = 10 ** -decimals;
  if (n > 0 && n < step) return `<${fmt(step, decimals)}`;
  return n.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: decimals });
};

/** A limit in money: rounded down to the cent, so "up to" never names more than the limit. */
export const moneyDown = (n: number): string => money(Math.floor(n * 100 + 1e-9) / 100);

export const shortAddress = (address: string): string => `${address.slice(0, 4)}…${address.slice(-4)}`;

export const parseAmount = (raw: string): number => {
  const n = parseFloat(raw.replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/** An amount as the field takes it: plain digits at most `decimals` of them, never an exponent, no trailing zero. */
export const plainAmount = (n: number, decimals: number): string => {
  const fixed = n.toFixed(Math.min(Math.max(decimals, 0), 20));
  return fixed.includes('.') ? fixed.replace(/0+$/, '').replace(/\.$/, '') : fixed;
};

const COMPACT_UNITS: [number, string][] = [
  [1e9, 'B'],
  [1e6, 'M'],
  [1e3, 'k'],
];

export const compact = (n: number): string => {
  for (const [size, unit] of COMPACT_UNITS) {
    if (Math.abs(n) >= size * 0.9995) return `${+(n / size).toFixed(n / size < 100 ? 1 : 0)}${unit}`;
  }
  return fmt(n, 0);
};

export const timeAgo = (at: number, now = Date.now()): string => {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? '1 day ago' : `${days} days ago`;
};

/** A token's transfer fee in basis points as a percentage: 1%, 0.25%, 5%. */
export const feePct = (bps: number): string => `${fmt(bps / 100, bps % 100 === 0 ? 0 : 2)}%`;
