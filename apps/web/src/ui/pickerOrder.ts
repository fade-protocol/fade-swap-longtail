// The token picker's order once a wallet is connected: the tokens it holds first, by their value in
// USD, then the others as they came. Display only: what can be swapped is the engine's to say.
import type { Balances, Token } from '../engine/types';

/** The held tokens listed before "Show more". */
export const HELD_SHOWN = 20;

/** A held token's value in USD, or null when it has no price. */
export const heldUsd = (t: Token, balances: Balances | null): number | null => {
  const amount = balances?.[t.mint] ?? 0;
  return amount > 0 && t.usdPrice !== null ? amount * t.usdPrice : null;
};

const holds = (t: Token, balances: Balances | null) => (balances?.[t.mint] ?? 0) > 0;

/** A held token the picker lists in its own section, unasked: verified and not flagged (engine/live/engine.ts `heldShown`). */
const listedHeld = (t: Token) => t.verified && !t.flagged;

/** Priced first, the most valuable first; then unpriced; ties by symbol. */
const byValue = (balances: Balances | null) => (a: Token, b: Token) => {
  const va = heldUsd(a, balances);
  const vb = heldUsd(b, balances);
  if (va !== null && vb !== null && va !== vb) return vb - va;
  if (va !== null && vb === null) return -1;
  if (va === null && vb !== null) return 1;
  return a.symbol.localeCompare(b.symbol);
};

export interface PickerSections {
  /** The tokens the wallet holds, most valuable first. */
  held: Token[];
  /** Every other token, in the order it came. */
  rest: Token[];
}

/**
 * The picker's list with no search typed: the held tokens (those of `popular` and `extra`, the ones
 * found in the wallet, with a balance above zero) by value, then the rest of `popular`. With no
 * balances (no wallet), everything is the rest, as it was.
 */
export const pickerSections = (popular: readonly Token[], extra: readonly Token[], balances: Balances | null): PickerSections => {
  if (!balances) return { held: [], rest: [...popular] };
  const seen = new Set<string>();
  const held = [...popular, ...extra].filter((t) => !seen.has(t.mint) && !!seen.add(t.mint) && holds(t, balances) && listedHeld(t)).sort(byValue(balances));
  const shown = new Set(held.map((t) => t.mint));
  return { held, rest: popular.filter((t) => !shown.has(t.mint)) };
};

/**
 * Search results: the held matches the picker would list unasked (verified, not flagged) first, by
 * value, then the others in the order they came. A held token that is not verified, or flagged, is
 * not raised: an airdropped copy of "USDC" worth more than the real one must not rank above it.
 */
export const heldFirst = (list: readonly Token[], balances: Balances | null): Token[] => {
  if (!balances) return [...list];
  const raised = (t: Token) => holds(t, balances) && listedHeld(t);
  const held = list.filter(raised).sort(byValue(balances));
  return [...held, ...list.filter((t) => !raised(t))];
};

/**
 * Whether `t` copies the symbol of a verified token in `others` under another address: it is not
 * verified (or flagged) and a verified token with the same symbol, case aside, is listed beside it.
 * Display only: the picker shows such a token's short address in amber.
 */
export const copiesSymbol = (t: Token, others: readonly Token[]): boolean => {
  if (t.verified && !t.flagged) return false;
  const s = t.symbol.trim().toLowerCase();
  return others.some((o) => o.mint !== t.mint && o.verified && !o.flagged && o.symbol.trim().toLowerCase() === s);
};
