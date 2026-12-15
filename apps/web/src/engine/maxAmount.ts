// What MAX puts in the amount (founder's report, 11 December 2026: 239.757056 USDC held filled
// 237.383223, read as "not my balance"). "You pay" is what the swap takes in; what the swap needs
// besides comes from the same wallet and is left out of MAX:
// - paying USDC, the reward fee (1 % of the swap, entryPlan.ts `costOfValue`, rounded down) comes on
//   top: MAX is the largest swap whose amount and fee fit the balance, in base units, so its total
//   never passes it;
// - with no USDC side and too little USDC held, the conversion that pays the fee (1.005 % of the
//   input) comes on top the same way;
// - paying SOL, the SOL the swap needs (the quote's "SOL needed": the network fee, the accounts it
//   opens, the wallet's own rent-exempt balance) stays in the wallet, plus the most priority fee a
//   wallet may set in its place after the check before signing (verify.ts `maxPriorityFee` at the
//   compute ceiling, 0.0028 SOL): without it, a SOL MAX passes that check and the network refuses
//   the swap once the wallet has raised its fee. Never less than SOL_RESERVE.
// - paying a Token-2022 token with a transfer fee, the fee comes on top of the amount the swap spends
//   (the move into the swap is grossed up, docs/architecture.md §5): MAX is what the balance pays
//   for, its net (`netOf`, the fee taken at its rate, rounded up as the token program does).
// The amount is then rounded down at the token's display decimals (2 for USDC), so the field reads
// as the balance does and MAX stays at or under the most the wallet can pay.
import { MAX_COMPUTE_UNITS, maxPriorityFee } from './verify';
import { plainAmount } from '../format';
import type { Quote, Token } from './types';

/** The least SOL MAX leaves in the wallet. */
export const SOL_RESERVE = 0.01;
/** The most priority fee a wallet may set once it holds the transaction, SOL. */
export const WALLET_FEE_HEADROOM_SOL = Number(maxPriorityFee(MAX_COMPUTE_UNITS)) / 1e9;

/** The SOL a swap paid in SOL must leave in the wallet: its "SOL needed" and the wallet's fee bound. */
export const solToKeep = (solNeededSol: number | null | undefined): number => (solNeededSol ?? 0) + WALLET_FEE_HEADROOM_SOL;

const floorAt = (x: number, decimals: number): number => {
  const f = 10 ** decimals;
  // a hair over, so a float that is a whole number of units (0.9999999999) is not pulled down one
  return Math.floor(x * f + 1e-7) / f;
};

export interface MaxInput {
  pay: Pick<Token, 'mint' | 'decimals' | 'displayDecimals' | 'usdPrice'>;
  receiveMint: string;
  usdcMint: string;
  solMint: string;
  /** The balance of the token paid with. */
  balance: number;
  /** The USDC the wallet holds (pays the fee of a swap with no USDC side when it covers it). */
  usdcHeld: number;
  /** The quote's "SOL needed" when paying SOL, if known. */
  solNeededSol?: number | null;
  /** The pay token's transfer fee in force, basis points (0 or absent without one). */
  payFeeBps?: number;
}

/** What `balance` pays for once a transfer fee of `bps` is taken from it, in base units (`netOf` without a cap: never more than it). */
const netOfBalance = (balance: number, decimals: number, bps: number): number => {
  const units = BigInt(Math.floor(balance * 10 ** decimals + 1e-7));
  const fee = (units * BigInt(bps) + 9_999n) / 10_000n;
  return Number(units - fee) / 10 ** decimals;
};

/** The amount MAX fills, in the pay token: 0 when nothing fits. */
export const maxAmount = (o: MaxInput): number => {
  const { pay } = o;
  const bps = o.payFeeBps ?? 0;
  const balance = bps > 0 && bps < 10_000 ? netOfBalance(o.balance, pay.decimals, bps) : o.balance;
  if (!(balance > 0)) return 0;
  let max: number;
  if (pay.mint === o.usdcMint) {
    // the largest s with s + floor(s / 100) <= balance, in base units: s = floor(100 B / 101)
    const units = BigInt(Math.round(balance * 10 ** pay.decimals));
    max = Number((units * 100n) / 101n) / 10 ** pay.decimals;
  } else {
    const converts = o.receiveMint !== o.usdcMint && o.usdcHeld < (balance * (pay.usdPrice ?? 0)) / 100;
    const room = pay.mint === o.solMint ? Math.max(0, balance - Math.max(SOL_RESERVE, solToKeep(o.solNeededSol))) : balance;
    max = converts ? room / 1.0105 : room;
  }
  const shown = floorAt(max, Math.min(pay.displayDecimals, pay.decimals));
  // a balance under one display unit (0.004 USDC) keeps its own decimals rather than fill 0
  return shown > 0 ? shown : floorAt(max, pay.decimals);
};

/**
 * MAX filled again once the quote of the amount it filled lands, paying SOL: before that quote MAX
 * kept the last "SOL needed" known, or SOL_RESERVE (0.01 SOL), which can be under what this swap
 * needs (a first entry opens the Fade record too). The new amount, when the quote is of the field's
 * amount, pays SOL with its "SOL needed" and MAX from it (`max`) is lower; otherwise null. Only ever
 * lower, so it settles: the next quote's "SOL needed" does not depend on the amount.
 */
export const maxAgain = (filled: string, pay: Pick<Token, 'mint' | 'decimals'>, quote: Pick<Quote, 'pay' | 'inAmount' | 'solNeededSol'> | null, max: number): string | null => {
  if (!quote || quote.pay.mint !== pay.mint || quote.solNeededSol == null) return null;
  const amount = Number(filled);
  if (quote.inAmount !== amount || !(max < amount)) return null;
  return plainAmount(max, pay.decimals);
};
