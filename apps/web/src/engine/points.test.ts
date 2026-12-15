// Fade Points as Fade's index counts them (Fade: docs/product/points-plan.md §3): 1 point per 0.01
// USDC of protocol share, 2 decimals, floored; never Fade Swap's own figure (before 14 December 2026
// it showed 10 points per USDC of potential reward, 50 to 500 times the index's).
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  entryPointsFor,
  entryPointsOf,
  fetchEntryPoints,
  fetchOneEntryPoints,
  fetchWalletPoints,
  noPoints,
  pointsOfUnits,
  pointsText,
  protocolShareOf,
  sumPoints,
} from './points';

const INDEX = 'https://index.example';
const OWNER = '321eh8it77bybx3eE5usWnpao99dhNKbgkkFxSh638fo';

/** An entries row as the index answers it (recorded from index.fade.finance, 14 December 2026). */
const row = (entry: string, state: 'counted' | 'pending' | 'not_counted', share = '20000') => ({
  entry,
  season: 1,
  slot: 529067760,
  openedAt: 1796311404,
  integrator: 'Aab8ocLLCwhNKmNvVQ6PoEubRsoVeKXxyiZQYJZkEETt',
  cost: '1000000',
  protocolShare: share,
  state,
  reason: state === 'not_counted' ? 'no_result' : null,
  units: state === 'counted' ? share : null,
  points: state === 'counted' ? pointsOfUnits(BigInt(share)) : null,
});

const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => vi.unstubAllGlobals());

describe('points from protocol share', () => {
  it('is 1 point per 0.01 USDC of protocol share, 2 decimals, floored as the index does', () => {
    expect(pointsOfUnits(20_000n)).toBe('2.00');
    expect(pointsOfUnits(12_405_000n)).toBe('1240.50');
    expect(pointsOfUnits(55_240n)).toBe('5.52');
    expect(pointsOfUnits(99n)).toBe('0.00');
    expect(pointsOfUnits(10_099n)).toBe('1.00');
    expect(pointsOfUnits(0n)).toBe('0.00');
  });

  it('takes the protocol share as the program does, floor(cost × bps / 10 000)', () => {
    expect(protocolShareOf(1_000_000n, 200n)).toBe(20_000n);
    expect(protocolShareOf(333n, 175n)).toBe(5n);
    // a 100 USD swap: a 1.00 USDC fee, 2 % of it to the protocol, 2.00 points (the old rule said 250 at 25 % back)
    expect(entryPointsFor(1_000_000n, 200n)).toEqual({ value: '2.00', pending: true });
    // a 1,000 USD swap at the 125 bps tier
    expect(entryPointsFor(10_000_000n, 125n)).toEqual({ value: '12.50', pending: true });
  });

  it('reads an index row: counted, pending at its share, or none (no result)', () => {
    expect(entryPointsOf(row('a', 'counted'))).toEqual({ value: '2.00', pending: false });
    expect(entryPointsOf(row('b', 'pending', '17500'))).toEqual({ value: '1.75', pending: true });
    expect(entryPointsOf(row('c', 'not_counted'))).toBeNull();
    // an answer that is not one
    expect(entryPointsOf({ ...row('d', 'counted'), points: '2' })).toBeNull();
    expect(entryPointsOf({ ...row('e', 'pending'), protocolShare: '-1' })).toBeNull();
  });

  it('shows the figure grouped with its 2 decimals, sums exactly and knows zero', () => {
    expect(pointsText('2.00')).toBe('2.00');
    expect(pointsText('1240.50')).toBe('1,240.50');
    expect(sumPoints(['2.00', '0.10', '0.20', '1240.50'])).toBe('1242.80');
    expect(sumPoints([])).toBe('0.00');
    expect(noPoints({ value: '0.00', pending: true })).toBe(true);
    expect(noPoints(null)).toBe(true);
    expect(noPoints({ value: '0.01', pending: false })).toBe(false);
  });
});

describe("the index's routes", () => {
  it("reads a wallet's entries over every season, following the cursor, never from the browser's cache", async () => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      expect(init?.cache).toBe('no-store');
      return url.includes('cursor=')
        ? answer({ entries: [row('c', 'not_counted')], next: null })
        : answer({ entries: [row('a', 'counted'), row('b', 'pending')], next: '1:529067700:abc' });
    });
    vi.stubGlobal('fetch', fetch);
    const got = await fetchEntryPoints(INDEX, OWNER);
    expect(fetch.mock.calls.map((c) => c[0])).toEqual([
      `${INDEX}/v1/points/wallet/${OWNER}/entries?season=all`,
      `${INDEX}/v1/points/wallet/${OWNER}/entries?season=all&cursor=1%3A529067700%3Aabc`,
    ]);
    expect([...got]).toEqual([
      ['a', { value: '2.00', pending: false }],
      ['b', { value: '2.00', pending: true }],
      ['c', null],
    ]);
  });

  it('stops at the pages asked for, and throws when the index does not answer', async () => {
    const fetch = vi.fn(async () => answer({ entries: [row('a', 'counted')], next: '1:1:abc' }));
    vi.stubGlobal('fetch', fetch);
    await fetchEntryPoints(INDEX, OWNER, 3);
    expect(fetch).toHaveBeenCalledTimes(3);
    vi.stubGlobal('fetch', vi.fn(async () => answer({ error: 'index unavailable' }, 503)));
    await expect(fetchEntryPoints(INDEX, OWNER)).rejects.toThrow('HTTP 503');
    vi.stubGlobal('fetch', vi.fn(async () => answer({ nothing: true })));
    await expect(fetchEntryPoints(INDEX, OWNER)).rejects.toThrow('unexpected answer');
  });

  it("finds one entry on the first page, undefined while the index does not list it", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => answer({ entries: [row('a', 'pending')], next: '1:1:abc' })));
    expect(await fetchOneEntryPoints(INDEX, OWNER, 'a')).toEqual({ value: '2.00', pending: true });
    expect(await fetchOneEntryPoints(INDEX, OWNER, 'z')).toBeUndefined();
    vi.stubGlobal('fetch', vi.fn(async () => answer({ entries: [row('a', 'not_counted')], next: null })));
    expect(await fetchOneEntryPoints(INDEX, OWNER, 'a')).toBeNull();
  });

  it("reads the wallet's total over every season, the paid track", async () => {
    const fetch = vi.fn(async (_url: string) =>
      answer({ wallet: OWNER, season: 'all', tracks: { paid: { points: '3146.50', pendingPoints: '0.00' }, app: { points: '9.00' } } }),
    );
    vi.stubGlobal('fetch', fetch);
    expect(await fetchWalletPoints(INDEX, OWNER)).toBe('3146.50');
    expect(fetch.mock.calls[0]![0]).toBe(`${INDEX}/v1/points/wallet/${OWNER}?season=all`);
    vi.stubGlobal('fetch', vi.fn(async () => answer({ tracks: {} })));
    expect(await fetchWalletPoints(INDEX, OWNER)).toBeNull();
  });
});
