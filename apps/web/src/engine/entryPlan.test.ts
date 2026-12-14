import { describe, expect, it } from 'vitest';
import { SHAPES, shapeById } from './rewards';
import { protocolShareFor } from '@swapback/fade';
import {
  admissionCostCap,
  floorBps,
  liabilityOf,
  oddsOf,
  perEntryCap,
  planEntry,
  priceCap,
  tableFor,
  tableMarginBps,
  tableMarginOk,
  topMultiplierBps,
  type AdmissionState,
  type EntryLimits,
} from './entryPlan';
import { entryLimits } from './fade/state';

const USDC = 1_000_000n;
const limits = (maxUsdc: Partial<Record<string, number>>, minCost = USDC): EntryLimits => ({
  marginBps: 300n,
  protocolShareBps: 200n,
  minCost,
  maxCost: {
    tenth: BigInt(Math.round((maxUsdc.tenth ?? 1_000) * 1e6)),
    quarter: BigInt(Math.round((maxUsdc.quarter ?? 1_000) * 1e6)),
    half: BigInt(Math.round((maxUsdc.half ?? 1_000) * 1e6)),
    full: BigInt(Math.round((maxUsdc.full ?? 1_000) * 1e6)),
  },
});

// Config._reserved's first 41 bytes as Fade's devnet Config holds them (read 30 November 2026): four
// tiers, 175 bps from 10,000 USDC, 150 from 100,000, 125 from 1,000,000, 100 from 10,000,000.
const DEVNET_TIERS = '0400e40b5402000000af0000e876481700000096000010a5d4e80000007d0000a0724e180900006400';
const reservedOf = (hex41: string) => {
  const r = new Uint8Array(80);
  r.set(Uint8Array.from(hex41.match(/../g)!.map((b) => parseInt(b, 16))));
  return r;
};
const config = (hex41 = DEVNET_TIERS, base = 200n) => ({ params: { protocolShareBps: base }, reserved: reservedOf(hex41) });

describe('protocol share tiers', () => {
  it("resolve the buyer's own rate from his volume before the open, the base below the first tier", () => {
    const c = config();
    expect([0n, 10_000n, 100_000n, 1_000_000n, 10_000_000n].map((v) => protocolShareFor(c, v * USDC))).toEqual([200n, 175n, 150n, 125n, 100n]);
    expect(protocolShareFor(c, 10_000n * USDC - 1n)).toBe(200n);
    expect(protocolShareFor(c, 99_999n * USDC)).toBe(175n);
  });

  it('read as none when off or not valid, and never above the base', () => {
    expect(protocolShareFor(config('00'.repeat(41)), 50_000_000n * USDC)).toBe(200n);
    // a stray byte in the unused slots
    expect(protocolShareFor(config(DEVNET_TIERS.replace(/^04/, '03')), 50_000_000n * USDC)).toBe(200n);
    // a base below the tiers' rates: the base
    expect(protocolShareFor(config(DEVNET_TIERS, 120n), 100_000n * USDC)).toBe(120n);
  });
});

describe('reward tables', () => {
  it("sum to exactly 1 and pass the EV check exactly at the buyer's floor", () => {
    for (const s of SHAPES)
      for (const floor of [300n, 275n, 250n, 225n, 200n]) {
        const t = tableFor(s, floor);
        expect(t.reduce((a, l) => a + l.p, 0n)).toBe(1_000_000_000n);
        expect(t.every((l) => l.p > 0n)).toBe(true);
        expect(tableMarginOk(t, floor)).toBe(true);
        expect(tableMarginOk(t, floor + 1n)).toBe(false);
        expect(tableMarginBps(t)).toBe(floor);
      }
  });

  it('are built at the vault margin floor plus the protocol share, 3.00 % at the base', () => {
    expect([200n, 175n, 150n, 125n, 100n].map((ps) => floorBps({ minVaultMarginBps: 100n }, ps))).toEqual([300n, 275n, 250n, 225n, 200n]);
  });

  it('pay the share of the swap: 10x the 1 % cost for 10 % back, up to 100x (cr_max_multiplier_bps)', () => {
    expect(SHAPES.map((s) => topMultiplierBps(tableFor(s)))).toEqual([100_000n, 250_000n, 500_000n, 1_000_000n]);
  });

  it('read the odds rounded so they never look better than the real chance, better at a lower floor', () => {
    // p = floor((10,000 - floor) * 1e9 / m), "1 in" 1e9 / p rounded up to a tenth: 100 % back at
    // 3 % is 9,700,000, 1 in 103.0928 read 1 in 103.1; 10 % back, 1 in 10.3093 read 1 in 10.4
    expect(SHAPES.map((s) => oddsOf(tableFor(s, 300n)))).toEqual([10.4, 25.8, 51.6, 103.1]);
    expect(SHAPES.map((s) => oddsOf(tableFor(s, 275n)))).toEqual([10.3, 25.8, 51.5, 102.9]);
    expect(SHAPES.map((s) => oddsOf(tableFor(s, 200n)))).toEqual([10.3, 25.6, 51.1, 102.1]);
  });

  it('read the odds to a tenth below 1,000, rounded up, a whole number from 1,000, never better than the table', () => {
    const one = (p: bigint) => oddsOf([{ p, m: 10_000n }, { p: 1_000_000_000n - p, m: 0n }]);
    // exactly 1 in 10, 1 in 100: no tenth added
    expect([one(100_000_000n), one(10_000_000n)]).toEqual([10, 100]);
    // 1 in 10.0000001 is never read 1 in 10
    expect(one(99_999_999n)).toBe(10.1);
    // 1 in 999.95 rounds up to 1 in 1,000; past 1,000, whole numbers rounded up
    expect(one(1_000_050n)).toBe(1_000);
    expect(one(964_785n)).toBe(1_037);
    for (const p of [1n, 7n, 333_333n, 96_432_000n, 123_456_789n, 999_999_999n]) {
      const n = one(p);
      // what the screen says is never a better chance than p: 1 / n <= p / 1e9
      expect(1e9 / n).toBeLessThanOrEqual(Number(p) + 1e-6);
    }
  });
});

const idle = (assets: bigint, protocolShareBps = 200n): AdmissionState => ({
  assets,
  reserved: 0n,
  openCredits: 0n,
  exposureFractionBps: 5_000n,
  censorshipBps: 150n,
  integratorCapBps: 2_000n,
  integratorReserved: 0n,
  protocolShareBps,
  halved: false,
});

describe("Fade's admission", () => {
  it('caps the liability at half the vault margin (100 bps at the floor) of the free balance', () => {
    const a = idle(10_000n * USDC);
    // min(0.5 x 1 % x 10,000, 1.5 % x 10,000) = 50 USDC, whatever the tier
    expect(perEntryCap(a, tableMarginBps(tableFor(shapeById('full'))) - 200n)).toBe(50n * USDC);
    expect(perEntryCap({ ...a, halved: true }, 100n)).toBe(25n * USDC);
  });

  it('takes the liability net of the protocol share only: reward minus the vault credit', () => {
    // 1 USDC at 100x and 200 bps: 100 - (1 - 0.02) = 99.02 USDC
    expect(liabilityOf(USDC, tableFor(shapeById('full')), 200n)).toBe(99_020_000n);
  });

  it("matches Fade's max_admissible_cost on an idle 10,000 USDC vault, at every tier", () => {
    // fade_ref.max_admissible_cost_below_breaker, same inputs: the largest c with (k - 1) c + floor(c ps / 1e4) <= 50 USDC
    const expected: Record<string, bigint[]> = {
      '200': [5_543_237n, 2_081_598n, 1_019_991n, 504_948n],
      '175': [5_544_774n, 2_081_815n, 1_020_043n, 504_961n],
      '100': [5_549_389n, 2_082_465n, 1_020_199n, 504_999n],
    };
    for (const [ps, caps] of Object.entries(expected)) {
      const share = BigInt(ps);
      expect(SHAPES.map((s) => admissionCostCap(tableFor(s, 100n + share), idle(10_000n * USDC, share), 10_000n * USDC))).toEqual(caps);
    }
  });

  it("stops at the buyer's integrator ceiling", () => {
    const a = { ...idle(10_000n * USDC), integratorReserved: 2_000n * USDC - 9_020_000n };
    // 20 % of 10,000 is 2,000 USDC: 9.02 USDC of room, so 10 % back up to 1 USDC
    expect(admissionCostCap(tableFor(shapeById('tenth')), a, 100n * USDC)).toBe(USDC);
  });
});

describe("Fade's price rule", () => {
  it('matches the published fractions at a 10,000 USDC vault, shared rings', () => {
    const a = 10_000n * USDC;
    // 1,061 ppm x 0.9 x 0.45 of 10,000 USDC = 4.297 USDC
    expect(priceCap(a, 'tenth')).toBe(4_297_050n);
    expect(priceCap(a, 'full')).toBe(611_550n);
  });
});

describe('entryLimits', () => {
  const vault = (assets: bigint, drawdownTripTs = 0n) =>
    ({ totalAssets: assets, totalReservedLiability: 0n, openVaultCredits: 0n, drawdownTripTs }) as unknown as Parameters<typeof entryLimits>[1];
  const params = {
    protocolShareBps: 200n,
    minVaultMarginBps: 100n,
    exposureFractionBps: 5_000n,
    censorshipBps: 150n,
    integratorCapBps: 2_000n,
    minCost: USDC,
    maxCost: 10_000n * USDC,
    vrfMinCost: 1_000n * USDC,
  };
  const cfg = { params, reserved: reservedOf(DEVNET_TIERS) } as unknown as Parameters<typeof entryLimits>[0];
  const now = 1_800_000_000n;

  it('price a new wallet at the base tier: the price rule for 10 % back, the per-entry cap above', () => {
    const l = entryLimits(cfg, vault(10_000n * USDC), null, now);
    expect([l.protocolShareBps, l.marginBps]).toEqual([200n, 300n]);
    expect(l.maxCost).toEqual({ tenth: 4_297_050n, quarter: 2_081_598n, half: 1_019_991n, full: 504_948n });
  });

  it("price a buyer with 10,000 USDC of volume at his own tier, 175 bps, with his own odds", () => {
    const l = entryLimits(cfg, vault(10_000n * USDC), { volumeTotal: 10_000n * USDC, reservedLiability: 0n }, now);
    expect([l.protocolShareBps, l.marginBps, l.maxCost.full]).toEqual([175n, 275n, 504_961n]);
    const p = planEntry(100n * USDC, 'full', l);
    // 100 % back would cost 1 USDC, above its 0.504961 cap: the largest smaller share that fits, with its odds
    expect(p.ok && [p.shape, p.adjusted, p.cost]).toEqual(['half', 'shape', USDC]);
    expect(p.offers.map((o) => [o.odds, o.fits])).toEqual([[10.3, true], [25.8, true], [51.5, true], [102.9, false]]);
  });

  it('halve the cap for 48 h after a drawdown trip', () => {
    expect(entryLimits(cfg, vault(10_000n * USDC, now - 3_600n), null, now).maxCost.full).toBe(252_474n);
    expect(entryLimits(cfg, vault(10_000n * USDC, now - 48n * 3_600n), null, now).maxCost.full).toBe(504_948n);
  });
});

describe('planEntry', () => {
  it('takes the chosen share when it fits, at 1 % of the swap', () => {
    const p = planEntry(250n * USDC, 'quarter', limits({}));
    expect(p.ok && [p.shape, p.cost, p.covered, p.adjusted, p.maxReward]).toEqual(['quarter', 2_500_000n, 250n * USDC, 'none', 62_500_000n]);
  });

  it('offers the largest smaller share that fits instead of blocking the swap', () => {
    const p = planEntry(500n * USDC, 'full', limits({ full: 1.5, half: 3, quarter: 6, tenth: 10 }));
    expect(p.ok && [p.shape, p.adjusted, p.cost]).toEqual(['quarter', 'shape', 5n * USDC]);
  });

  it('covers part of the swap when no share fits at its full cost', () => {
    const p = planEntry(5_000n * USDC, 'half', limits({ full: 1.5, half: 3, quarter: 6, tenth: 10 }));
    expect(p.ok && [p.shape, p.adjusted, p.cost, p.covered]).toEqual(['tenth', 'partial', 10n * USDC, 1_000n * USDC]);
  });

  it('refuses only below the minimum cost', () => {
    const p = planEntry(50n * USDC, 'tenth', limits({}));
    expect(p).toMatchObject({ ok: false, reason: 'belowMinimum', minSwap: 100n * USDC });
  });

  it('greys a share with the swap it covers in full', () => {
    const p = planEntry(100n * USDC, 'tenth', limits({ full: 0.5 }));
    const full = p.offers.find((o) => o.shape === 'full')!;
    expect([full.fits, full.maxSwap]).toEqual([false, 50n * USDC]);
    expect(shapeById('full').share).toBe(1);
  });
});

describe('a share open or closed', () => {
  it('is open when its largest cost reaches the minimum, closed (never offered as "swap up to it") under it', () => {
    // swaps from 5 USD (min_cost 0.05): 100 % back up to 1.77 USD takes no swap at all
    const l: EntryLimits = { marginBps: 300n, protocolShareBps: 200n, minCost: 50_000n, maxCost: { tenth: 4_297_050n, quarter: 2_081_598n, half: 35_714n, full: 17_700n } };
    const p = planEntry(5_000_000n, 'full', l);
    expect(p.ok).toBe(true);
    expect(Object.fromEntries(p.offers.map((o) => [o.shape, { fits: o.fits, open: o.open }]))).toEqual({
      tenth: { fits: true, open: true },
      quarter: { fits: true, open: true },
      half: { fits: false, open: false },
      full: { fits: false, open: false },
    });
    // the same cap at a 1 USD minimum: open, offered as "swap 1.77 USD instead" above it
    expect(planEntry(5_000_000n, 'full', { ...l, minCost: 10_000n }).offers.find((o) => o.shape === 'full')).toMatchObject({ fits: false, open: true });
  });
});
