// Fade Points, as Fade's index counts them (Fade: docs/product/points-plan.md §3, §7): a wallet
// collects 1 point for each 0.01 USDC of protocol share it paid, 2 decimals, floored, on an entry
// whose result is known; an entry with no result (expired or returned) counts for nothing. Fade
// Swap never computes a wallet's points itself: the history and its total come from the index's
// public routes (open to any origin), and the result screen shows its entry's protocol share as
// points, pending until the index counts it.
//   GET <index>/v1/points/wallet/:w?season=all          the wallet's total (the paid track)
//   GET <index>/v1/points/wallet/:w/entries?season=all  its entries, newest first, 50 a page
// Points are on where SHOW_POINTS is (src/features.ts): the devnet build and the dev server only.
import type { EntryPoints } from './types';

/** One point is this many base units of protocol share (micro-USDC): 1 point per 0.01 USDC. */
export const UNITS_PER_POINT = 10_000n;
const BPS = 10_000n;

/** Units of protocol share as points with 2 decimals, floored as the index does: 12 405 000 units is "1240.50". */
export const pointsOfUnits = (units: bigint): string => {
  const cents = (units > 0n ? units : 0n) / (UNITS_PER_POINT / 100n);
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}`;
};

/** An entry's protocol share, floored as Fade's program takes it: `floor(cost · bps / 10 000)`. */
export const protocolShareOf = (cost: bigint, protocolShareBps: bigint): bigint => (cost * protocolShareBps) / BPS;

/** The points an entry of `cost` collects once counted, at the buyer's own protocol share. */
export const entryPointsFor = (cost: bigint, protocolShareBps: bigint): EntryPoints => ({
  value: pointsOfUnits(protocolShareOf(cost, protocolShareBps)),
  pending: true,
});

/** Whether a figure is zero ("0.00"): nothing to show. */
export const noPoints = (p: EntryPoints | null | undefined): boolean => !p || !/[1-9]/.test(p.value);

/** The figure as the UI shows it, 2 decimals and grouped: "1240.50" is "1,240.50", "2.00" stays "2.00". */
export const pointsText = (value: string): string => {
  const [int, dec = '00'] = value.split('.');
  return `${BigInt(/^\d+$/.test(int) ? int : '0').toLocaleString('en-US')}.${dec.padEnd(2, '0').slice(0, 2)}`;
};

export interface IndexEntry {
  entry: string;
  state: 'counted' | 'pending' | 'not_counted';
  protocolShare: string;
  points: string | null;
}

const POINTS = /^\d{1,15}\.\d{2}$/;
const UNITS = /^\d{1,20}$/;

/** An entry's points from its index row: counted, pending (its share, not counted yet), or none. */
export const entryPointsOf = (row: IndexEntry): EntryPoints | null => {
  if (row.state === 'counted' && row.points !== null && POINTS.test(row.points)) return { value: row.points, pending: false };
  if (row.state === 'pending' && UNITS.test(row.protocolShare)) return { value: pointsOfUnits(BigInt(row.protocolShare)), pending: true };
  return null;
};

const isEntry = (r: unknown): r is IndexEntry => {
  if (!r || typeof r !== 'object') return false;
  const e = r as IndexEntry;
  return (
    typeof e.entry === 'string' &&
    (e.state === 'counted' || e.state === 'pending' || e.state === 'not_counted') &&
    typeof e.protocolShare === 'string' &&
    (e.points === null || typeof e.points === 'string')
  );
};

const get = async (url: string, signal?: AbortSignal): Promise<unknown> => {
  const res = await fetch(url, { signal, cache: 'no-store' });
  if (!res.ok) throw new Error(`index: HTTP ${res.status}`);
  return res.json();
};

/** At most this many pages of a wallet's entries are read for one history (50 a page). */
export const ENTRY_PAGES = 10;

/**
 * The wallet's entries with their points, keyed by entry, newest first: `pages` pages at most.
 * Throws when the index does not answer; a wallet it does not know has none.
 */
export const fetchEntryPoints = async (indexUrl: string, owner: string, pages = ENTRY_PAGES, signal?: AbortSignal): Promise<Map<string, EntryPoints | null>> => {
  const out = new Map<string, EntryPoints | null>();
  let cursor: string | null = null;
  for (let i = 0; i < pages; i++) {
    const q: string = cursor === null ? 'season=all' : `season=all&cursor=${encodeURIComponent(cursor)}`;
    const body = (await get(`${indexUrl}/v1/points/wallet/${owner}/entries?${q}`, signal)) as { entries?: unknown; next?: unknown };
    if (!body || !Array.isArray(body.entries)) throw new Error('index: unexpected answer');
    for (const r of body.entries) if (isEntry(r) && !out.has(r.entry)) out.set(r.entry, entryPointsOf(r));
    cursor = typeof body.next === 'string' ? body.next : null;
    if (cursor === null) break;
  }
  return out;
};

/** The wallet's points over every season (the paid track: what it paid itself), or null when the answer is not one. */
export const fetchWalletPoints = async (indexUrl: string, owner: string, signal?: AbortSignal): Promise<string | null> => {
  const body = (await get(`${indexUrl}/v1/points/wallet/${owner}?season=all`, signal)) as { tracks?: { paid?: { points?: unknown } } };
  const p = body?.tracks?.paid?.points;
  return typeof p === 'string' && POINTS.test(p) ? p : null;
};

/** One entry's points as the index has them now: undefined while it does not list the entry yet. */
export const fetchOneEntryPoints = async (indexUrl: string, owner: string, entry: string, signal?: AbortSignal): Promise<EntryPoints | null | undefined> => {
  // newest first: a swap just made is on the first page
  const all = await fetchEntryPoints(indexUrl, owner, 1, signal);
  return all.has(entry) ? all.get(entry)! : undefined;
};

/** The sum of figures ("2.00" + "0.50" is "2.50"), exactly, in hundredths. */
export const sumPoints = (values: readonly string[]): string =>
  pointsOfUnits(values.reduce((s, v) => (POINTS.test(v) ? s + BigInt(v.replace('.', '')) : s), 0n) * (UNITS_PER_POINT / 100n));
