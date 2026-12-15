import { describe, expect, it } from 'vitest';
import { plainAmount } from '../format';
import { costOfValue } from './entryPlan';
import { SOL_RESERVE, WALLET_FEE_HEADROOM_SOL, maxAgain, maxAmount, solToKeep, type MaxInput } from './maxAmount';
import { MAX_COMPUTE_UNITS, MAX_MICRO_LAMPORTS, maxPriorityFee } from './verify';

const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOL_MINT = 'So11111111111111111111111111111111111111112';
const JUP_MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const USDC = { mint: USDC_MINT, decimals: 6, displayDecimals: 2, usdPrice: 1 };
const SOL = { mint: SOL_MINT, decimals: 9, displayDecimals: 4, usdPrice: 200 };
const JUP = { mint: JUP_MINT, decimals: 6, displayDecimals: 2, usdPrice: 1 };

const max = (o: Partial<MaxInput> & { balance: number }) => maxAmount({ pay: USDC, receiveMint: SOL_MINT, usdcMint: USDC_MINT, solMint: SOL_MINT, usdcHeld: o.pay && o.pay.mint !== USDC_MINT ? 0 : o.balance, ...o });

/** What a USDC swap of `amount` takes from the wallet: the amount and its reward fee (floored, entryPlan.ts), base units. */
const takenUnits = (amount: number) => {
  const units = BigInt(Math.round(amount * 1e6));
  return units + costOfValue(units);
};

describe('MAX paying USDC: the amount and its reward fee within the balance', () => {
  it("the founder's balance, 239.757056 USDC, fills 237.38 and leaves under a cent", () => {
    const m = max({ balance: 239.757056 });
    expect(m).toBe(237.38);
    // 237.38 + 2.373800 = 239.753800, 0.003256 USDC left
    expect(takenUnits(m)).toBe(239_753_800n);
    expect(239_757_056n - takenUnits(m)).toBeLessThan(10_000n);
  });

  it('a round balance: 250 USDC fills 247.52', () => {
    expect(max({ balance: 250 })).toBe(247.52);
  });

  it('balances with every decimal: the total never passes the balance, and stays within about a cent of it', () => {
    let seed = 7;
    for (let i = 0; i < 2_000; i++) {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      const units = BigInt(seed % 5_000_000_000) + 1_010_000n; // 1.01 to about 5,000 USDC
      const balance = Number(units) / 1e6;
      const m = max({ balance });
      expect(plainAmount(m, 6)).toMatch(/^\d+(\.\d{1,2})?$/); // whole cents, as the field takes it
      expect(takenUnits(m)).toBeLessThanOrEqual(units);
      // one cent more would not fit, or fits with at most a cent and its fee to spare
      expect(units - takenUnits(m)).toBeLessThan(20_200n);
    }
  });

  it('exactly the smallest entry: 1.01 USDC is a 1.00 USDC swap and its 0.01 USDC fee, all of it', () => {
    expect(max({ balance: 1.01 })).toBe(1);
    expect(takenUnits(1)).toBe(1_010_000n);
  });

  it('a balance under the smallest swap fills what it holds, which the screen then says is under the minimum', () => {
    expect(max({ balance: 0.5 })).toBe(0.49);
    expect(takenUnits(0.49)).toBeLessThanOrEqual(500_000n);
    // under one cent: its own decimals rather than 0
    expect(max({ balance: 0.004 })).toBe(0.00396);
    expect(max({ balance: 0 })).toBe(0);
  });
});

describe('MAX paying SOL: the SOL needed and the wallet fee bound stay in the wallet', () => {
  it("the bound is the verifier's: MAX_MICRO_LAMPORTS a unit at the compute ceiling, 0.0028 SOL", () => {
    expect(WALLET_FEE_HEADROOM_SOL).toBe(Number((MAX_MICRO_LAMPORTS * BigInt(MAX_COMPUTE_UNITS)) / 1_000_000n) / 1e9);
    expect(WALLET_FEE_HEADROOM_SOL).toBe(Number(maxPriorityFee(MAX_COMPUTE_UNITS)) / 1e9);
    expect(WALLET_FEE_HEADROOM_SOL).toBe(0.0028);
  });

  it('keeps the quote’s SOL needed plus the wallet fee bound', () => {
    const balance = 1.82;
    const m = max({ pay: SOL, balance, usdcHeld: 0, receiveMint: USDC_MINT, solNeededSol: 0.014 });
    expect(m).toBe(1.8032);
    expect(balance - m).toBeGreaterThanOrEqual(0.014 + WALLET_FEE_HEADROOM_SOL - 1e-12);
  });

  it('a balance with every decimal is floored at 4 decimals, never over what may be swapped', () => {
    const balance = 1.234567891;
    const m = max({ pay: SOL, balance, usdcHeld: 0, receiveMint: USDC_MINT, solNeededSol: 0.012 });
    expect(m).toBe(1.2197);
    expect(balance - m).toBeGreaterThanOrEqual(solToKeep(0.012));
  });

  it('never keeps less than the reserve, the SOL needed unknown or small', () => {
    expect(max({ pay: SOL, balance: 1.82, usdcHeld: 0, receiveMint: USDC_MINT })).toBe(1.81);
    expect(max({ pay: SOL, balance: 1.82, usdcHeld: 0, receiveMint: USDC_MINT, solNeededSol: 0.001 })).toBeCloseTo(1.82 - SOL_RESERVE, 9);
  });

  it('a balance under what the swap keeps fills 0; exactly what it keeps, 0 too', () => {
    expect(max({ pay: SOL, balance: 0.005, usdcHeld: 0, receiveMint: USDC_MINT, solNeededSol: 0.014 })).toBe(0);
    expect(max({ pay: SOL, balance: solToKeep(0.014), usdcHeld: 0, receiveMint: USDC_MINT, solNeededSol: 0.014 })).toBe(0);
  });

  it('with no USDC side and too little USDC held, the conversion comes out of the room too', () => {
    // 1.82 SOL is 364 USD: its 1 % (3.64 USDC) is more than the 1 USDC held
    const m = max({ pay: SOL, balance: 1.82, usdcHeld: 1, receiveMint: JUP_MINT, solNeededSol: 0.014 });
    // (1.82 - 0.0168) / 1.0105 = 1.78446...
    expect(m).toBe(1.7844);
  });
});

describe('MAX paying another token', () => {
  it('the whole balance when the USDC held pays the fee; less the conversion when it does not', () => {
    expect(max({ pay: JUP, balance: 100.129, usdcHeld: 5 })).toBe(100.12);
    expect(max({ pay: JUP, balance: 100, usdcHeld: 0 })).toBe(98.96);
  });
});

describe('MAX paying SOL, tapped before the quote that says the SOL needed', () => {
  const solQuote = (inAmount: number, solNeededSol: number | null) => ({ pay: { mint: SOL_MINT }, inAmount, solNeededSol }) as Parameters<typeof maxAgain>[2];

  it('filled again lower once the quote of that amount lands, and then settled', () => {
    // 1.82 SOL held, no quote yet: the reserve kept, 1.81 filled
    const first = plainAmount(max({ pay: SOL, receiveMint: USDC_MINT, balance: 1.82 }), SOL.decimals);
    expect(first).toBe('1.81');
    // the quote of 1.81 says 0.014 SOL needed: MAX again keeps it and the wallet fee bound
    const fromQuote = max({ pay: SOL, receiveMint: USDC_MINT, balance: 1.82, solNeededSol: 0.014 });
    const again = maxAgain(first, SOL, solQuote(1.81, 0.014), fromQuote);
    expect(again).toBe('1.8032');
    // the quote of 1.8032 says the same: nothing more to change
    expect(maxAgain(again!, SOL, solQuote(1.8032, 0.014), fromQuote)).toBeNull();
  });

  it('left alone when the quote is of another amount or another token, says no SOL needed, or MAX already fits', () => {
    const fromQuote = max({ pay: SOL, receiveMint: USDC_MINT, balance: 1.82, solNeededSol: 0.014 });
    expect(maxAgain('1.81', SOL, null, fromQuote)).toBeNull();
    expect(maxAgain('1.81', SOL, solQuote(1.5, 0.014), fromQuote)).toBeNull();
    expect(maxAgain('1.81', SOL, solQuote(1.81, null), fromQuote)).toBeNull();
    expect(maxAgain('1.81', SOL, { ...solQuote(1.81, 0.014), pay: { mint: USDC_MINT } } as Parameters<typeof maxAgain>[2], fromQuote)).toBeNull();
    // never raised: a MAX that kept more than this quote needs stays
    expect(maxAgain('1.79', SOL, solQuote(1.79, 0.014), fromQuote)).toBeNull();
  });
});

describe('MAX paying a token with a transfer fee (Token-2022 phase 2)', () => {
  const OPENAI = { mint: 'PreweJYECqtQwBtpxHL171nL2K6umo692gTm7Q3rpgF', decimals: 9, displayDecimals: 4, usdPrice: 1 };

  it('fills what the balance pays for once the fee is taken on top, never the balance itself', () => {
    // 100 held at 1 %: the move of the amount grossed up never passes the holding
    const m = max({ pay: OPENAI, balance: 100, usdcHeld: 1_000, payFeeBps: 100 });
    expect(m).toBe(99);
    const amount = BigInt(Math.round(m * 1e9));
    const gross = (amount * 10_000n + 9_899n) / 9_900n;
    expect(gross).toBeLessThanOrEqual(100n * 10n ** 9n);
    // no fee: the balance
    expect(max({ pay: OPENAI, balance: 100, usdcHeld: 1_000 })).toBe(100);
    expect(max({ pay: OPENAI, balance: 100, usdcHeld: 1_000, payFeeBps: 0 })).toBe(100);
  });
});
