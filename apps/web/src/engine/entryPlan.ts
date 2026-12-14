// The Fade entry every swap carries (docs/architecture.md §3, §4): its cost, its reward table and
// the shape it ends up with. Pure: the engines pass the swap's value and the live limits.
//
// Founders, 28 November 2026: a swap happens only with its entry; a swap is never limited by the
// price caps. When the chosen share does not fit, the largest share that fits is offered instead,
// with a short message; when no share fits at the full cost, the entry covers the part of the swap
// the smallest share allows ("partial"). A swap is refused only when no entry can be attached at
// all (below the minimum cost, no room in the vault for even the minimum cost, or the reward route
// is unavailable).
import { SHAPES, shapeById, type Shape, type ShapeId } from './rewards';

/** The entry's cost: 1 % of the swap's value. */
export const COST_BPS = 100n;
const BPS = 10_000n;

/**
 * The margin a buyer's tables are built at: his floor, the vault margin floor plus his own protocol
 * share plus the app share (0). His share is the rate Fade resolves for his open from the Config's
 * tiers and his record's `volume_total` (`protocolShareFor` in @swapback/fade; Fade, 29 November
 * 2026: 200 bps base, 175 from 10,000 USDC of cumulative volume, 150 from 100,000, 125 from
 * 1,000,000, 100 from 10,000,000). Without a wallet or a record, the base.
 */
export const floorBps = (p: { minVaultMarginBps: bigint }, protocolShareBps: bigint): bigint => p.minVaultMarginBps + protocolShareBps;

/** The base tier: Fade's 200 bps protocol share. */
export const BASE_PROTOCOL_SHARE_BPS = 200n;
/** The base tier's floor (3.00 %: 100 + 200 + 0), for the simulated build. */
export const BASE_FLOOR_BPS = 100n + BASE_PROTOCOL_SHARE_BPS;
const P_SCALE = 1_000_000_000n;

export interface RewardLevel {
  /** Probability in 1e-9. */
  p: bigint;
  /** Reward as a multiple of the cost, in bps. */
  m: bigint;
}

/**
 * A shape's table: one rewarded level, `m` = share / 1 % (10 % back = 10x the cost) at `p` from
 * the margin, and the no-reward level holding the rest, since the probabilities sum to exactly 1.
 */
export const tableFor = (shape: Shape, marginBps: bigint = BASE_FLOOR_BPS): RewardLevel[] => {
  const m = (BigInt(Math.round(shape.share * 100)) * BPS * BPS) / (COST_BPS * 100n);
  const p = ((BPS - marginBps) * P_SCALE) / m;
  return [
    { p, m },
    { p: P_SCALE - p, m: 0n },
  ];
};

/** Fade's EV check, exact: Σ p·m ≤ (10,000 − margin) · 1e9. */
export const tableMarginOk = (table: RewardLevel[], minMarginBps: bigint): boolean =>
  table.reduce((s, l) => s + l.p * l.m, 0n) <= (BPS - minMarginBps) * P_SCALE;

/**
 * "1 in N", N rounded up so it never reads better than the real chance (Fade's wording, founder,
 * 9 December 2026): to a tenth below 1,000 (1 in 10.36 is 10.4), a whole number from 1,000.
 */
export const oddsOf = (table: RewardLevel[]): number => {
  const p = table.reduce((s, l) => s + (l.m > 0n ? l.p : 0n), 0n);
  const whole = (P_SCALE + p - 1n) / p;
  if (whole > 1_000n) return Number(whole);
  return Number((P_SCALE * 10n + p - 1n) / p) / 10;
};

/** The table's margin as Fade's program reads it: 10,000 − ⌈Σ p·m / 1e9⌉. */
export const tableMarginBps = (table: RewardLevel[]): bigint => {
  const lhs = table.reduce((s, l) => s + l.p * l.m, 0n);
  return BPS - (lhs + P_SCALE - 1n) / P_SCALE;
};

export const topMultiplierBps = (table: RewardLevel[]): bigint => table.reduce((t, l) => (l.m > t ? l.m : t), 0n);

/**
 * Fade's price rule on commit-reveal (Spec 10 §8.1, `crPriceCap`): the largest entry cost per
 * table as a fraction of the vault's live assets, in millionths, at a peak of up to 100 entries a
 * day, taken at 90 % and at 45 % of that while the apps share the breaker's rings. Fade publishes
 * the figures, not the code (gap G2): reimplemented here from them. Fade's study priced 4 % tables
 * at a 100 bps protocol share, and its 25 % to 100 % figures there were the program's per-entry cap
 * at that margin: at the buyer's own floor that cap is lower and binds first (admissionCostCap).
 * Applied as published, to re-check with Fade at the 3 % base floor (docs/architecture.md D-7).
 */
export const PRICE_CAP_PPM: Record<ShapeId, bigint> = { tenth: 1_061n, quarter: 625n, half: 306n, full: 151n };
export const priceCap = (liveAssets: bigint, shape: ShapeId): bigint =>
  (liveAssets * PRICE_CAP_PPM[shape] * 9n * 45n) / (1_000_000n * 10n * 100n);

/**
 * What Fade's admission reads for one buyer's entry (Fade: Spec 04 §7; docs.fade.finance/build/fees,
 * "The per-entry cap is computed on the vault margin"), from the live Config, Vault and the buyer's
 * Integrator record.
 */
export interface AdmissionState {
  /** `Vault.total_assets`. */
  assets: bigint;
  /** `Vault.total_reserved_liability`. */
  reserved: bigint;
  /** `Vault.open_vault_credits`. */
  openCredits: bigint;
  exposureFractionBps: bigint;
  censorshipBps: bigint;
  integratorCapBps: bigint;
  /** The buyer's `Integrator.reserved_liability`, 0 before his first entry. */
  integratorReserved: bigint;
  /** The buyer's own protocol share, resolved from the tiers. */
  protocolShareBps: bigint;
  /** Within 48 h of the drawdown breaker's last trip, the per-entry cap is halved. */
  halved: boolean;
}

const bps = (amount: bigint, rate: bigint) => (amount * rate) / BPS;

/** What the vault may still owe on an entry: `reward(cost, top m) − (cost − protocol share)` (app share 0). */
export const liabilityOf = (cost: bigint, table: RewardLevel[], protocolShareBps: bigint): bigint => {
  const l = bps(cost, topMultiplierBps(table)) - (cost - bps(cost, protocolShareBps));
  return l > 0n ? l : 0n;
};

/**
 * The program's per-entry cap: `min(exposure_fraction · vault margin · free balance, censorship ·
 * assets)`, each product floored, halved after a drawdown trip. The vault margin is the table's
 * margin less the buyer's protocol share (app share 0): at the buyer's floor, the vault margin
 * floor (100 bps) whatever his tier.
 */
export const perEntryCap = (a: AdmissionState, vaultMarginBps: bigint): bigint => {
  const free = a.assets - a.reserved - a.openCredits;
  const kelly = bps(bps(free > 0n ? free : 0n, vaultMarginBps), a.exposureFractionBps);
  const censor = bps(a.assets, a.censorshipBps);
  const cap = kelly < censor ? kelly : censor;
  return a.halved ? cap / 2n : cap;
};

/**
 * The largest cost, at most `upTo`, whose liability fits both the per-entry cap and the buyer's
 * integrator ceiling (`integrator_cap · assets` less what his open entries reserve); 0 when none
 * does. Searched on the liability itself, which rises with the cost for every shape (10x and up),
 * so the bound matches the program's floored arithmetic to the micro-USDC.
 */
export const admissionCostCap = (table: RewardLevel[], a: AdmissionState, upTo: bigint): bigint => {
  const vaultMargin = tableMarginBps(table) - a.protocolShareBps;
  if (vaultMargin <= 0n) return 0n;
  const perEntry = perEntryCap(a, vaultMargin);
  const ceiling = bps(a.assets, a.integratorCapBps) - a.integratorReserved;
  const room = perEntry < ceiling ? perEntry : ceiling;
  const fits = (c: bigint) => liabilityOf(c, table, a.protocolShareBps) <= room;
  if (fits(upTo)) return upTo;
  if (!fits(0n)) return 0n;
  let lo = 0n;
  let hi = upTo - 1n;
  while (lo < hi) {
    const mid = lo + (hi - lo + 1n) / 2n;
    if (fits(mid)) lo = mid;
    else hi = mid - 1n;
  }
  return lo;
};

export interface EntryLimits {
  /** The margin the tables are built at: the buyer's floor (floorBps). */
  marginBps: bigint;
  /** The buyer's own protocol share, the one his open resolves. */
  protocolShareBps: bigint;
  /** Base units of USDC. */
  minCost: bigint;
  /**
   * The largest cost per shape: the smallest of the program's bounds (`max_cost`, below
   * `vrf_min_cost`, the per-entry cap and the integrator ceiling) and Fade's price rule.
   */
  maxCost: Record<ShapeId, bigint>;
}

export interface ShapeOffer {
  shape: ShapeId;
  odds: number;
  /** The largest swap, in USDC base units, this shape covers in full. */
  maxSwap: bigint;
  fits: boolean;
  /**
   * Whether this shape takes any swap right now: its largest cost reaches the program's minimum. A
   * shape whose cap sits under the smallest swap is never offered as "swap up to its cap instead",
   * which would land under the minimum.
   */
  open: boolean;
}

export type EntryPlan =
  | {
      ok: true;
      requested: ShapeId;
      shape: ShapeId;
      table: RewardLevel[];
      odds: number;
      /** USDC base units. */
      cost: bigint;
      /** The largest reward, USDC base units: the table's top multiple of the cost. */
      maxReward: bigint;
      /** The part of the swap's value the entry covers, USDC base units. */
      covered: bigint;
      adjusted: 'none' | 'shape' | 'partial';
      offers: ShapeOffer[];
    }
  | { ok: false; reason: 'belowMinimum'; minSwap: bigint; offers: ShapeOffer[] }
  /** No share fits even at the minimum cost: the vault has no room for a new entry now, whatever the swap. */
  | { ok: false; reason: 'noRoom'; minSwap: bigint; offers: ShapeOffer[] };

/** The entry's cost for a swap worth `value` (USDC base units), floored as Fade floors it. */
export const costOfValue = (value: bigint): bigint => (value * COST_BPS) / BPS;
const costOf = costOfValue;
const swapFor = (cost: bigint) => (cost * BPS) / COST_BPS;

/** The entry for a swap worth `value` (USDC base units), the buyer having picked `requested`. */
export const planEntry = (value: bigint, requested: ShapeId, limits: EntryLimits): EntryPlan => {
  const cost = costOf(value);
  const offers: ShapeOffer[] = SHAPES.map((s) => ({
    shape: s.id,
    odds: oddsOf(tableFor(s, limits.marginBps)),
    maxSwap: swapFor(limits.maxCost[s.id]),
    fits: cost <= limits.maxCost[s.id] && limits.maxCost[s.id] >= limits.minCost,
    open: limits.maxCost[s.id] >= limits.minCost,
  }));
  if (cost < limits.minCost) return { ok: false, reason: 'belowMinimum', minSwap: swapFor(limits.minCost), offers };
  const order = SHAPES.map((s) => s.id);
  const at = order.indexOf(requested);
  // the requested share, else the largest smaller share that fits, else the largest that fits at all
  const pick =
    offers[at]?.fits
      ? requested
      : ([...order.slice(0, at)].reverse().find((id) => offers[order.indexOf(id)].fits) ??
        [...order].reverse().find((id) => offers[order.indexOf(id)].fits));
  if (pick) {
    const table = tableFor(shapeById(pick), limits.marginBps);
    return {
      ok: true,
      requested,
      shape: pick,
      table,
      odds: oddsOf(table),
      cost,
      maxReward: (cost * topMultiplierBps(table)) / BPS,
      covered: value,
      adjusted: pick === requested ? 'none' : 'shape',
      offers,
    };
  }
  // no share fits at the full cost: the share with the largest cap covers what it can
  const best = [...SHAPES].sort((a, b) => Number(limits.maxCost[b.id] - limits.maxCost[a.id]))[0];
  const capped = limits.maxCost[best.id];
  if (capped < limits.minCost) return { ok: false, reason: 'noRoom', minSwap: swapFor(limits.minCost), offers };
  const table = tableFor(best, limits.marginBps);
  return {
    ok: true,
    requested,
    shape: best.id,
    table,
    odds: oddsOf(table),
    cost: capped,
    maxReward: (capped * topMultiplierBps(table)) / BPS,
    covered: swapFor(capped),
    adjusted: 'partial',
    offers,
  };
};

/** USDC base units to a number of USDC, for display only. */
export const usdc = (base: bigint): number => Number(base) / 1e6;
export const toBase = (amount: number): bigint => BigInt(Math.floor(amount * 1e6));
