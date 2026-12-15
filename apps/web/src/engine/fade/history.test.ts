// The history's points come from Fade's index, matched to the rows by entry, and its total is the
// index's own figure for the wallet; an index that does not answer leaves the points out, never the history.
import { address } from '@solana/kit';
import { findIntegratorPda } from '@swapback/fade';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EntryPoints } from '../types';
import { HISTORY_POINTS_MS, historyOf, historyPage, resultOf, type HistoryPoints, type ResultBase } from './results';
import type { WalletEntryRow } from './follow';

const OWNER = '321eh8it77bybx3eE5usWnpao99dhNKbgkkFxSh638fo';
const PROGRAM = address('FADEqXiuK5nK2KgigvUXMKRxccN27Nq7CwSLggwoWT3z');
const explorer = (sig: string) => `https://explorer.example/tx/${sig}`;
const net = { apiUrl: 'https://api.example', program: PROGRAM, explorer };

const row = (entry: string, end: WalletEntryRow['end'], integrator = ''): WalletEntryRow => ({
  entry,
  integrator,
  recipient: OWNER,
  price: '1000000',
  maxReward: '25000000',
  openedAt: 1796311404,
  openSig: `open-${entry}`,
  order: '100000000',
  end,
});
const settled = (reward: string) => ({ kind: 'settled', reward, at: 1796311410, signature: 'sig' });

afterEach(() => vi.unstubAllGlobals());

describe("the history's points", () => {
  it("takes an entry's points from the index, none for an entry returned", () => {
    const counted: EntryPoints = { value: '2.00', pending: false };
    expect(historyOf(row('a', settled('0')), undefined, explorer, counted).points).toEqual(counted);
    expect(historyOf(row('b', null), undefined, explorer, { value: '2.00', pending: true }).points).toEqual({ value: '2.00', pending: true });
    expect(historyOf(row('c', { kind: 'expired', at: 1, signature: 's' }), undefined, explorer, counted).points).toBeNull();
    // not listed by the index (yet): nothing, never a figure of its own
    expect(historyOf(row('d', settled('0')), undefined, explorer).points).toBeNull();
  });

  it('keeps the result screen at its share, and drops it when the entry came back', () => {
    const base = { id: 'e', points: { value: '2.00', pending: true } } as unknown as ResultBase;
    expect(resultOf(base, { kind: 'noReward', signature: 's' }).points).toEqual({ value: '2.00', pending: true });
    expect(resultOf(base, { kind: 'rewarded', reward: 1n, pending: false, signature: 's' }).points).toEqual({ value: '2.00', pending: true });
    expect(resultOf(base, { kind: 'returned', signature: 's' }).points).toBeNull();
  });

  it("matches the index's entries to the rows and shows its total, and leaves them out when it fails", async () => {
    const [integrator] = await findIntegratorPda({ integratorAuthority: address(OWNER) }, { programAddress: PROGRAM });
    const rows = [row('a', settled('0'), integrator), row('b', null, integrator), row('x', settled('0'), 'another app')];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ owner: OWNER, entries: { rows, totals: { entries: 3 } } }))));
    const points: HistoryPoints = {
      entries: async () =>
        new Map<string, EntryPoints | null>([
          ['a', { value: '2.00', pending: false }],
          ['b', { value: '4.00', pending: true }],
          ['x', { value: '9.00', pending: false }],
        ]),
      total: async () => '1240.50',
    };
    const page = await historyPage(net, {}, OWNER, null, 'all', points);
    expect(page.entries.map((e) => [e.id, e.points])).toEqual([
      ['a', { value: '2.00', pending: false }],
      ['b', { value: '4.00', pending: true }],
    ]);
    expect(page.summary.points).toBe('1240.50');

    const down: HistoryPoints = { entries: () => Promise.reject(new Error('index: HTTP 503')), total: () => Promise.reject(new Error('index: HTTP 503')) };
    const without = await historyPage(net, {}, OWNER, null, 'all', down);
    expect(without.entries.map((e) => e.points)).toEqual([null, null]);
    expect(without.summary.points).toBeNull();
    expect(without.summary.swaps).toBe(2);

    // mainnet: no index, no points
    expect((await historyPage(net, {}, OWNER, null, 'all')).summary.points).toBeNull();
  });

  it('never waits on an index that hangs: its reads are aborted and the points left out', async () => {
    vi.useFakeTimers();
    try {
      const [integrator] = await findIntegratorPda({ integratorAuthority: address(OWNER) }, { programAddress: PROGRAM });
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ owner: OWNER, entries: { rows: [row('a', settled('0'), integrator)], totals: { entries: 1 } } }))));
      const signals: AbortSignal[] = [];
      const hang = (signal?: AbortSignal) => {
        if (signal) signals.push(signal);
        return new Promise<never>(() => undefined);
      };
      const hung: HistoryPoints = { entries: (_o, s) => hang(s), total: (_o, s) => hang(s) };
      const page = historyPage(net, {}, OWNER, null, 'all', hung);
      await vi.advanceTimersByTimeAsync(HISTORY_POINTS_MS);
      const got = await page;
      expect(got.entries.map((e) => e.points)).toEqual([null]);
      expect(got.summary.points).toBeNull();
      expect(got.summary.swaps).toBe(1);
      expect(signals).toHaveLength(2);
      expect(signals.every((s) => s.aborted)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
