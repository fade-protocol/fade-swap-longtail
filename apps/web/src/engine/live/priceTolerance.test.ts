// The minimum shown with a quote and the builds it accepts (jupiterCheck.ts `MIN_OUT_TOLERANCE_BPS`,
// `shownMinimumOf`, `belowShownMinimum`): the quote's own minimum less a tenth of a percent, rounded
// up, is what the screen shows and what every build is held to; nothing under it is accepted.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MIN_OUT_TOLERANCE_BPS, belowShownMinimum, minOutOf, shownMinimumOf } from './jupiterCheck';

const below = (minOut: bigint, shown: bigint) => belowShownMinimum({ minOut }, shown);

describe('the minimum shown: the quote’s own less MIN_OUT_TOLERANCE_BPS', () => {
  it('is a named tenth of a percent, a fifth of the 0.5 % slippage', () => {
    expect(MIN_OUT_TOLERANCE_BPS).toBe(10);
    expect(MIN_OUT_TOLERANCE_BPS * 5).toBe(50);
  });

  it('is never more than the margin under the quote’s own, rounded up, and never above it', () => {
    for (const q of [1n, 9n, 999n, 1_000n, 10_001n, 159_316_703n, 699_080_166n, 18_446_744_073_709_551n]) {
      const shown = shownMinimumOf(q);
      expect(shown).toBeLessThanOrEqual(q);
      // at most the margin under: shown ≥ q · (1 − 10 bp), and one unit less would break it
      expect(shown * 10_000n).toBeGreaterThanOrEqual(q * BigInt(10_000 - MIN_OUT_TOLERANCE_BPS));
      expect((shown - 1n) * 10_000n).toBeLessThan(q * BigInt(10_000 - MIN_OUT_TOLERANCE_BPS));
    }
    expect(shownMinimumOf(159_316_703n)).toBe(159_157_387n);
    expect(shownMinimumOf(0n)).toBe(0n);
  });
});

describe('a build against the minimum shown', () => {
  const quote = 159_316_703n;
  const shown = shownMinimumOf(quote);

  it('exactly the quote’s own minimum: accepted', () => expect(below(quote, shown)).toBe(false));
  it('within the margin: accepted', () => expect(below(quote - 1n, shown)).toBe(false));
  it('at the edge, exactly the minimum shown: accepted', () => expect(below(shown, shown)).toBe(false));
  it('one unit beyond the margin: refused as the price moved', () => expect(below(shown - 1n, shown)).toBe(true));
  it('above the quote’s own minimum: accepted', () => expect(below(quote + 1_000n, shown)).toBe(false));
  it('11 bp under the quote’s own minimum, or far below it: refused', () => {
    expect(below((quote * 9_989n) / 10_000n, shown)).toBe(true);
    expect(below(quote / 2n, shown)).toBe(true);
    expect(below(0n, shown)).toBe(true);
  });
  it('the margin is taken from the minimum shown once, never again from a build', () => {
    // a build at the minimum shown is accepted; the minimum shown of that build would be lower still,
    // but the build is only ever held to the quote's, never to a minimum derived from itself
    expect(below(shownMinimumOf(shown), shown)).toBe(true);
  });
});

describe('the builds of 9 December 2026 (fixtures/price-moved-2026-12-09.json)', () => {
  type Case = { name: string; quote: { otherAmountThreshold: string }; build: { quotedOut: string; slippageBps: number; minOut: string } };
  const { cases } = JSON.parse(readFileSync(new URL('./fixtures/price-moved-2026-12-09.json', import.meta.url), 'utf8')) as { cases: Case[] };

  it.each(cases.map((c) => [c.name, c] as const))('%s: refused against the quote’s own minimum, accepted against the minimum shown', (_, c) => {
    const minOut = minOutOf(BigInt(c.build.quotedOut), c.build.slippageBps);
    expect(minOut).toBe(BigInt(c.build.minOut));
    const quote = BigInt(c.quote.otherAmountThreshold);
    expect(below(minOut, quote)).toBe(true);
    expect(below(minOut, shownMinimumOf(quote))).toBe(false);
    // and each is well inside the margin: under 4 bp
    expect((quote - minOut) * 10_000n).toBeLessThan(quote * 4n);
  });

  it('the diagnosis case is 0.003 % under the quote’s own minimum', () => {
    const c = cases[0]!;
    const quote = BigInt(c.quote.otherAmountThreshold);
    const gap = Number(quote - BigInt(c.build.minOut)) / Number(quote);
    expect(gap).toBeCloseTo(0.00003, 6);
  });
});
