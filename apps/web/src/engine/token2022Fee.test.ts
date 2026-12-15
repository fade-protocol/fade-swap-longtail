// Token-2022 transfer fees (engine/token2022.ts, phase 2): the fee Token-2022 withholds
// (spl-token-2022 `calculate_fee`), the least amount that delivers exactly a net (`grossFor`), the
// net a holding pays for (MAX), the setting in force by epoch, and the cap, on the real mints read on
// mainnet on 14 December 2026 (fixtures/token2022, epoch 1114) and on the amounts measured that day
// by simulation (OPENAI 1,000,000 grossed to 1,010,102; SI 3,600,000,000 to 3,636,363,637).
import { describe, expect, it } from 'vitest';
import {
  HIGH_TRANSFER_FEE_BPS,
  MAX_ROUTE_TRANSFER_FEE_BPS,
  U64_MAX as U64,
  epochOfClock,
  feeOf,
  grossFor,
  grossTooLarge,
  mintPolicy,
  netOf,
  parseMint,
  transferFeeAt,
  transferFeeNext,
  transferFeeSettings,
  type TransferFee,
} from './token2022';
import { RECORDED_CLOCK_DATA, RECORDED_EPOCH, RECORDED_MINTS, RECORDED_MINT_DATA } from './live/testing';

const U64_MAX = 2n ** 64n - 1n;
const f = (bps: number, max: bigint = U64_MAX): TransferFee => ({ bps, max });

/** A small deterministic generator: the property tests run the same draws every time. */
const rng = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
  return seed / 2 ** 31;
};

describe('feeOf, as spl-token-2022 calculate_fee', () => {
  it('rounds up, caps at the maximum, and is 0 for no amount or no rate', () => {
    expect(feeOf(0n, f(100))).toBe(0n);
    expect(feeOf(1_000n, f(0))).toBe(0n);
    expect(feeOf(1n, f(1))).toBe(1n); // ⌈1 · 1 / 10,000⌉
    expect(feeOf(1n, f(100))).toBe(1n);
    expect(feeOf(10_000n, f(1))).toBe(1n);
    expect(feeOf(10_001n, f(1))).toBe(2n);
    expect(feeOf(1_000_000n, f(100))).toBe(10_000n);
    expect(feeOf(1_010_102n, f(100))).toBe(10_102n);
    expect(feeOf(1_000_000n, f(300))).toBe(30_000n);
    expect(feeOf(1_000_000n, f(9_999))).toBe(999_900n);
    // the cap
    expect(feeOf(1_000_000n, f(300, 5_000n))).toBe(5_000n);
    expect(feeOf(1_000_000n, f(300, 0n))).toBe(0n);
    // the u64 maximum cap never binds
    expect(feeOf(U64_MAX, f(100, U64_MAX))).toBe((U64_MAX * 100n + 9_999n) / 10_000n);
  });
});

describe('grossFor: the least amount that delivers exactly the net', () => {
  it('the amounts measured on mainnet by simulation (14 December 2026)', () => {
    expect(grossFor(1_000_000n, f(100))).toBe(1_010_102n); // OPENAI, sim-openai-in
    expect(grossFor(3_600_000_000n, f(100, 10n ** 15n))).toBe(3_636_363_637n); // SI, sim-si-in
    expect(feeOf(3_636_363_637n, f(100))).toBe(36_363_637n); // the fee TransferCheckedWithFee carried
  });

  it('is exact and least, for random rates, caps and nets (rounding and the maximum fee included)', () => {
    const r = rng(7);
    for (let i = 0; i < 3_000; i++) {
      const bps = Math.floor(r() * 10_000); // 0 to 9,999
      const max = r() < 0.3 ? BigInt(Math.floor(r() * 1_000)) : r() < 0.5 ? BigInt(Math.floor(r() * 1e12)) : U64_MAX;
      const net = BigInt(Math.floor(r() * 1e12));
      const fee = f(bps, max);
      const g = grossFor(net, fee);
      expect(netOf(g, fee), `${bps} ${max} ${net}`).toBe(net);
      if (g > 0n) expect(netOf(g - 1n, fee), `${bps} ${max} ${net}`).toBeLessThan(net);
    }
  });

  it('around the cap: once the fee is capped, the gross is the net plus the maximum', () => {
    const fee = f(100, 50n);
    expect(grossFor(4_950n, fee)).toBe(5_000n);
    expect(grossFor(1_000_000n, fee)).toBe(1_000_050n);
    // every net in a range around where the cap takes over
    for (let n = 4_900n; n < 5_100n; n++) expect(netOf(grossFor(n, fee), fee)).toBe(n);
  });

  it('a rate of 100 %: the fee is its cap from the cap on, so the gross is the net plus the cap; past u64, too large to move', () => {
    expect(grossFor(0n, f(10_000, 50n))).toBe(0n);
    for (const n of [1n, 49n, 50n, 1_000n]) {
      const g = grossFor(n, f(10_000, 50n));
      expect(g).toBe(n + 50n);
      expect(netOf(g, f(10_000, 50n))).toBe(n);
      expect(netOf(g - 1n, f(10_000, 50n))).toBe(n - 1n);
    }
    // no per-transfer cap: nothing ever arrives, and no amount can carry it
    expect(grossTooLarge(1n, f(10_000))).toBe(true);
  });

  it('a fee near 100 % on a large amount passes what one instruction carries: grossTooLarge says so, never under it', () => {
    expect(grossTooLarge(10n ** 15n, f(9_999))).toBe(false);
    expect(grossTooLarge(10n ** 16n, f(9_999))).toBe(true);
    expect(grossTooLarge(U64, null)).toBe(false);
    expect(grossTooLarge(U64, f(0))).toBe(false);
    expect(grossTooLarge(U64, f(1))).toBe(true);
    // a capped fee: at most the cap on top
    expect(grossTooLarge(U64 - 10n, f(9_999, 10n))).toBe(false);
    expect(grossTooLarge(U64 - 9n, f(9_999, 10n))).toBe(true);
  });
});

describe('MAX of a fee token: the net its holding pays for', () => {
  it('grossFor(x) ≤ held exactly when x ≤ netOf(held)', () => {
    const r = rng(11);
    for (let i = 0; i < 2_000; i++) {
      const fee = f(Math.floor(r() * 600), r() < 0.2 ? BigInt(Math.floor(r() * 100)) : U64_MAX);
      const held = BigInt(Math.floor(r() * 1e9));
      const x = BigInt(Math.floor(r() * 1e9));
      expect(grossFor(x, fee) <= held, `${fee.bps} ${held} ${x}`).toBe(x <= netOf(held, fee));
    }
  });
});

describe('the setting in force, by epoch (spl-token-2022 get_epoch_fee)', () => {
  it('OPENAI: 5 % from epoch 1048, 1 % from 1050', () => {
    const m = RECORDED_MINTS.OPENAI;
    expect(transferFeeSettings(m)).toMatchObject({ older: { epoch: 1048n, bps: 500 }, newer: { epoch: 1050n, bps: 100 } });
    expect(transferFeeAt(m, 1049n)).toEqual(f(500));
    expect(transferFeeNext(m, 1049n)).toMatchObject({ epoch: 1050n, bps: 100 });
    expect(transferFeeAt(m, 1050n)).toEqual(f(100));
    expect(transferFeeAt(m, 1114n)).toEqual(f(100));
    expect(transferFeeNext(m, 1114n)).toBeNull();
    expect(transferFeeAt(RECORDED_MINTS.ANTHROPIC, 1114n)).toEqual(f(100));
    expect(transferFeeAt(RECORDED_MINTS.MASK, 1114n)).toEqual(f(300, 10n ** 15n));
  });

  it('no extension: a fee of 0, none next; the Clock read gives the epoch', () => {
    expect(transferFeeAt(RECORDED_MINTS.PUMP, 1114n)).toEqual({ bps: 0, max: 0n });
    expect(transferFeeNext(RECORDED_MINTS.PUMP, 1114n)).toBeNull();
    expect(epochOfClock(RECORDED_CLOCK_DATA)).toBe(1114n);
    expect(RECORDED_EPOCH).toBe(1114n);
    expect(epochOfClock(new Uint8Array(39))).toBeNull();
    expect(epochOfClock(null)).toBeNull();
  });
});

describe('mintPolicy, on the real fee tokens', () => {
  const at = RECORDED_EPOCH;
  it('OPENAI, ANTHROPIC and SI (1 %) and MASK (3 %) allowed, under the route cap too; the warning from 5 %', () => {
    expect(HIGH_TRANSFER_FEE_BPS).toBe(500);
    expect(MAX_ROUTE_TRANSFER_FEE_BPS).toBe(500);
    for (const s of ['OPENAI', 'ANTHROPIC', 'SI', 'MASK']) {
      expect(mintPolicy(RECORDED_MINTS[s], at), s).toBeNull();
      expect(mintPolicy(RECORDED_MINTS[s], at, MAX_ROUTE_TRANSFER_FEE_BPS), s).toBeNull();
    }
  });

  it('MASK refused at a cap of 2 %; OPENAI’s 5 %, whose epoch passed, ignored at a cap of 1 %, refused while in force', () => {
    expect(mintPolicy(RECORDED_MINTS.MASK, at, 200)).toBe('transferFee');
    expect(mintPolicy(RECORDED_MINTS.OPENAI, at, 100)).toBeNull();
    expect(mintPolicy(RECORDED_MINTS.OPENAI, 1049n, 100)).toBe('transferFee');
  });

  it('a next setting above 5 % and still ahead: allowed for a side, refused under the route cap; once its epoch passed it is the one in force', () => {
    const [mint, a] = Object.entries(RECORDED_MINT_DATA).find(([, x]) => x.symbol === 'SI')!;
    const data = Uint8Array.from(a.data);
    const m = parseMint(mint as never, a.owner, data)!;
    const e = m.extensions.find((x) => x.name === 'transferFeeConfig')!;
    const v = new DataView(e.value.buffer, e.value.byteOffset);
    v.setBigUint64(90, at + 2n, true); // newer from two epochs ahead
    v.setUint16(106, 800, true); // at 8 %
    expect(mintPolicy(m, at)).toBeNull();
    expect(mintPolicy(m, at, MAX_ROUTE_TRANSFER_FEE_BPS)).toBe('transferFee');
    expect(transferFeeAt(m, at)?.bps).toBe(100); // the older still in force
    expect(transferFeeNext(m, at)).toMatchObject({ bps: 800, epoch: at + 2n });
    expect(transferFeeAt(m, at + 2n)?.bps).toBe(800);
    v.setUint16(106, 400, true);
    expect(mintPolicy(m, at, MAX_ROUTE_TRANSFER_FEE_BPS)).toBeNull();
  });
});
