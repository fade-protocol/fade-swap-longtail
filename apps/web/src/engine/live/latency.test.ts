// What makes the swap and its result quicker (founder, 9 December 2026: "Swap et check reward très
// long"; 10 December 2026: a swap lands in a second since Alpenglow, and its result should follow
// in seconds): the swap's landing watched by a status read every 0.4 s and its bytes sent again
// while it is not seen, the wallet history read fresh every 0.5 s while the result is due; the live
// read and the blockhash sent once, beside the route's build, not after it.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Rpc, SolanaRpcApi } from '@solana/kit';
import {
  CATCH_UP_EVERY_MS,
  CATCH_UP_TRIES,
  FAILED_ON_CHAIN,
  HISTORY_EVERY_MS,
  HISTORY_FAST_EVERY_MS,
  HISTORY_FAST_FOR_MS,
  HISTORY_FOR_MS,
  RESENDS,
  STATUS_EVERY_MS,
  STATUS_READ_MS,
  STATUS_TRIES,
  SENT_UNKNOWN,
  followResult,
  type ResultBase,
} from '../fade/results';
import { READS_FRESH_MS, freshReads, startReads } from '../fade/prepare';
import type { SwapPhase } from '../types';
import { PROGRAM, USDC } from './testing';

const API = 'https://api.example.invalid';
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const view = (rows: unknown[]) => ({ owner: 'o', integrator: 'i', usdcAccount: 'u', syncing: false, through: 1, entries: { rows, totals: { entries: rows.length } } });
const row = (end: unknown) => ({ entry: 'e', integrator: 'i', recipient: 'r', price: '1000000', maxReward: '10000000', openedAt: 1, openSig: 's', end });
const base = { id: 'e', points: null } as unknown as ResultBase;
const settled = view([row({ kind: 'settled', reward: '0', at: 2, signature: 'r' })]);

/** A status answer per read, by its order (0 the first); null: not seen. */
const statuses = (answer: (n: number) => unknown, at: number[] = []) => {
  const start = Date.now();
  let n = 0;
  return {
    rpc: {
      getSignatureStatuses: () => ({
        send: async () => {
          at.push(Date.now() - start);
          return { value: [answer(n++)] };
        },
      }),
    } as unknown as Rpc<SolanaRpcApi>,
    at,
  };
};
const confirmed = { slot: 1, confirmations: null, err: null, confirmationStatus: 'confirmed' };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('watching the swap land', () => {
  it('reads its status every 0.4 s and shows the result screen at the first read that finds it confirmed, then reads no more', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => json(view([]))));
    const start = Date.now();
    // a `processed` status is one validator's view: not yet
    const { rpc, at } = statuses((n) => (n === 0 ? null : n === 1 ? { ...confirmed, confirmationStatus: 'processed' } : confirmed));
    const phases: [SwapPhase, number][] = [];
    void followResult(rpc, { apiUrl: API }, 'o', 'e', 's', base, (p) => phases.push([p, Date.now() - start])).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(STATUS_EVERY_MS).toBe(400);
    expect(at).toEqual([400, 800, 1_200]);
    expect(phases).toEqual([['resolving', 1_200]]);
  });

  it('sends the same bytes again every 2 s while the swap is not seen, at most three times, and never once it is', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => json(view([]))));
    let start = Date.now();
    const resent: number[] = [];
    const resend = async () => void resent.push(Date.now() - start);
    const never = statuses(() => null);
    void followResult(never.rpc, { apiUrl: API }, 'o', 'e', 's', base, () => {}, resend).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(RESENDS).toBe(3);
    expect(resent).toEqual([2_000, 4_000, 6_000]);

    resent.length = 0;
    start = Date.now();
    const soon = statuses((n) => (n < 6 ? null : confirmed));
    void followResult(soon.rpc, { apiUrl: API }, 'o', 'e', 's', base, () => {}, resend).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(60_000);
    // seen at the seventh read (2.8 s): sent again once, at 2 s
    expect(resent).toEqual([2_000]);
  });

  it('refuses a swap whose status carries the transaction’s error as failed on chain, at that read', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => json(view([]))));
    const start = Date.now();
    const { rpc } = statuses((n) => (n < 2 ? null : { ...confirmed, err: { InstructionError: [0, 'Custom'] } }));
    let at = 0;
    const refused = followResult(rpc, { apiUrl: API }, 'o', 'e', 's', base, () => {}).catch((e: unknown) => ((at = Date.now() - start), e));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await refused).toMatchObject({ userMessage: FAILED_ON_CHAIN });
    expect(at).toBe(1_200);
  });

  it('never refuses a swap on a `processed` error alone: it waits for the confirmed status', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => json(view([]))));
    const start = Date.now();
    // a fork's block failed it; the cluster's confirmed block landed it
    const failedOnFork = { ...confirmed, confirmationStatus: 'processed', err: { InstructionError: [0, 'Custom'] } };
    const { rpc } = statuses((n) => (n < 2 ? failedOnFork : confirmed));
    const phases: [SwapPhase, number][] = [];
    let refused = false;
    void followResult(rpc, { apiUrl: API }, 'o', 'e', 's', base, (p) => phases.push([p, Date.now() - start])).catch(() => {
      refused = true;
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(refused).toBe(false);
    expect(phases).toEqual([['resolving', 1_200]]);
  });
});

describe('following a swap’s result', () => {
  it('reads the wallet history never from the browser’s cache, every 0.5 s for 20 s after the send, then every 2 s', async () => {
    vi.useFakeTimers();
    const reads: { at: number; cache: RequestCache | undefined }[] = [];
    const start = Date.now();
    let answer = view([]);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        expect(url).toBe(`${API}/v1/wallet/o`);
        reads.push({ at: Date.now() - start, cache: init?.cache });
        return json(answer);
      }),
    );
    const done = followResult(statuses(() => confirmed).rpc, { apiUrl: API }, 'o', 'e', 's', base, () => {});
    await vi.advanceTimersByTimeAsync(HISTORY_FAST_FOR_MS + 2 * HISTORY_EVERY_MS);
    expect(HISTORY_FAST_EVERY_MS).toBe(500);
    expect(reads.slice(0, 3)).toEqual([
      { at: 500, cache: 'no-store' },
      { at: 1_000, cache: 'no-store' },
      { at: 1_500, cache: 'no-store' },
    ]);
    expect(reads.slice(-3).map((r) => r.at)).toEqual([20_000, 22_000, 24_000]);
    expect(reads).toHaveLength(40 + 2);
    answer = settled;
    await vi.advanceTimersByTimeAsync(HISTORY_EVERY_MS);
    expect(await done).toMatchObject({ resolved: true, rewarded: false });
  });

  it('returns the result at the first read that lists its end, half a second after Fade writes it', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    // Fade's revealer resolves the entry 3.6 s after the send
    vi.stubGlobal('fetch', vi.fn(async () => json(Date.now() - start >= 3_600 ? settled : view([]))));
    let at = 0;
    const done = followResult(statuses(() => confirmed).rpc, { apiUrl: API }, 'o', 'e', 's', base, () => {}).then((r) => ((at = Date.now() - start), r));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await done).toMatchObject({ resolved: true });
    expect(at).toBe(4_000);
  });

  it('stays within the per-IP limits on a swap whose result never comes: at most 34 RPC calls and 20 history reads in any 10 s', async () => {
    vi.useFakeTimers();
    const reads: number[] = [];
    const start = Date.now();
    vi.stubGlobal('fetch', vi.fn(async () => (reads.push(Date.now() - start), json(view([])))));
    let resends = 0;
    const { rpc, at } = statuses(() => null);
    const phases: SwapPhase[] = [];
    const done = followResult(rpc, { apiUrl: API }, 'o', 'e', 's', base, (p) => phases.push(p), async () => void resends++).catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    // never seen landed: refused at the end of the follow, never shown as a swap that went through
    expect(await done).toMatchObject({ userMessage: SENT_UNKNOWN, detail: 'not-seen' });
    expect(phases).not.toContain('resolving');
    expect(resends).toBe(RESENDS);
    expect(at).toHaveLength(STATUS_TRIES);
    // the send, its resends and the status reads: under the proxy's RPC_PER_IP_RPM, 120 a minute
    expect(1 + resends + at.length).toBe(34);
    expect(Math.max(...at)).toBeLessThan(60_000);
    // the keeper's per-IP limit is 100 in 10 s
    for (const t of reads) expect(reads.filter((r) => r > t - 10_000 && r <= t).length).toBeLessThanOrEqual(20);
    expect(Math.max(...reads)).toBe(HISTORY_FOR_MS);
  });
});

describe('a swap seen landed without its result', () => {
  it('is shown pending, never refused: its history row with no end yet', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => json(view([row(null)]))));
    const phases: SwapPhase[] = [];
    const done = followResult(statuses(() => null).rpc, { apiUrl: API }, 'o', 'e', 's', base, (p) => phases.push(p));
    await vi.runAllTimersAsync();
    expect(await done).toMatchObject({ resolved: false });
    expect(phases).toContain('resolving');
  });
});

describe('a tab hidden after the send', () => {
  /** The page's document: hidden or shown, its visibilitychange listeners called as it changes. */
  const tab = (hidden: boolean) => {
    const listeners = new Set<() => void>();
    const doc = {
      hidden,
      addEventListener: (_: string, f: () => void) => void listeners.add(f),
      removeEventListener: (_: string, f: () => void) => void listeners.delete(f),
    };
    vi.stubGlobal('document', doc);
    return {
      show: () => {
        doc.hidden = false;
        for (const f of [...listeners]) f();
      },
      hide: () => void (doc.hidden = true),
      listeners,
    };
  };

  it('hidden past the two minutes while the swap landed: nothing read while hidden, then its result read as it shows, never "not confirmed"', async () => {
    vi.useFakeTimers();
    const t = tab(true);
    const reads: number[] = [];
    const start = Date.now();
    vi.stubGlobal('fetch', vi.fn(async () => (reads.push(Date.now() - start), json(settled))));
    const { rpc, at } = statuses(() => confirmed);
    const phases: SwapPhase[] = [];
    let outcome: unknown = null;
    void followResult(rpc, { apiUrl: API }, 'o', 'e', 's', base, (p) => phases.push(p)).then(
      (r) => (outcome = r),
      (e: unknown) => (outcome = e),
    );
    await vi.advanceTimersByTimeAsync(HISTORY_FOR_MS + 60_000);
    expect(at).toEqual([]);
    expect(reads).toEqual([]);
    expect(outcome).toBeNull();
    t.show();
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toMatchObject({ resolved: true, rewarded: false });
    expect(phases).toEqual(['resolving']);
    // one status read and one history read, as it shows
    expect(at).toHaveLength(1);
    expect(reads).toHaveLength(1);
    expect(t.listeners.size).toBe(0);
  });

  it('hidden past the two minutes, the swap landed but its result not yet out: pending as it shows, never refused', async () => {
    vi.useFakeTimers();
    const t = tab(true);
    vi.stubGlobal('fetch', vi.fn(async () => json(view([]))));
    const phases: SwapPhase[] = [];
    const done = followResult(statuses(() => confirmed).rpc, { apiUrl: API }, 'o', 'e', 's', base, (p) => phases.push(p));
    await vi.advanceTimersByTimeAsync(HISTORY_FOR_MS + 1_000);
    t.show();
    expect(await done).toMatchObject({ resolved: false });
    expect(phases).toEqual(['resolving']);
  });

  it('hidden past the two minutes, the swap failed on chain: refused as failed as it shows', async () => {
    vi.useFakeTimers();
    const t = tab(true);
    vi.stubGlobal('fetch', vi.fn(async () => json(view([]))));
    const done = followResult(statuses(() => ({ ...confirmed, err: { InstructionError: [0, 'Custom'] } })).rpc, { apiUrl: API }, 'o', 'e', 's', base, () => {}).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(HISTORY_FOR_MS + 1_000);
    t.show();
    expect(await done).toMatchObject({ userMessage: FAILED_ON_CHAIN });
  });

  it('hidden past the two minutes, the swap never seen: read once more as it shows, then the buyer checks his wallet', async () => {
    vi.useFakeTimers();
    const t = tab(true);
    vi.stubGlobal('fetch', vi.fn(async () => json(view([]))));
    const { rpc, at } = statuses(() => null);
    const done = followResult(rpc, { apiUrl: API }, 'o', 'e', 's', base, () => {}).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(HISTORY_FOR_MS + 1_000);
    t.show();
    expect(await done).toMatchObject({ userMessage: SENT_UNKNOWN, detail: 'not-seen' });
    expect(at).toHaveLength(1);
  });

  it('hidden past the two minutes, the swap landed out of the node\'s recent statuses: a history read that fails as it shows is read again, never "not confirmed"', async () => {
    vi.useFakeTimers();
    const t = tab(true);
    let fetches = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        // the network not back yet as the WebView resumes
        if (fetches++ === 0) throw new TypeError('Failed to fetch');
        return json(settled);
      }),
    );
    const { rpc, at } = statuses(() => null);
    const phases: SwapPhase[] = [];
    const done = followResult(rpc, { apiUrl: API }, 'o', 'e', 's', base, (p) => phases.push(p)).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(HISTORY_FOR_MS + 60_000);
    t.show();
    await vi.advanceTimersByTimeAsync(CATCH_UP_EVERY_MS);
    expect(await done).toMatchObject({ resolved: true, rewarded: false });
    expect(phases).toEqual(['resolving']);
    expect(fetches).toBe(2);
    // the node answered: its status is not read again
    expect(at).toHaveLength(1);
  });

  it('hidden past the two minutes, every read failing as it shows: pending, never "not confirmed"', async () => {
    vi.useFakeTimers();
    const t = tab(true);
    let fetches = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        fetches++;
        throw new TypeError('Failed to fetch');
      }),
    );
    let reads = 0;
    const rpc = {
      getSignatureStatuses: () => ({
        send: async () => {
          reads++;
          throw new Error('offline');
        },
      }),
    } as unknown as Rpc<SolanaRpcApi>;
    const done = followResult(rpc, { apiUrl: API }, 'o', 'e', 's', base, () => {}).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(HISTORY_FOR_MS + 60_000);
    t.show();
    await vi.advanceTimersByTimeAsync(CATCH_UP_TRIES * CATCH_UP_EVERY_MS);
    expect(await done).toMatchObject({ resolved: false });
    expect(fetches).toBe(CATCH_UP_TRIES);
    expect(reads).toBe(CATCH_UP_TRIES);
  });

  it('hidden past the two minutes, a status read unanswered as it shows: dropped after 2.5 s and read again, the swap seen landed', async () => {
    vi.useFakeTimers();
    const t = tab(true);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    const at: number[] = [];
    let n = 0;
    // the first status read as the tab shows never answers; the next finds the swap confirmed
    const rpc = {
      getSignatureStatuses: () => ({
        send: ({ abortSignal }: { abortSignal?: AbortSignal } = {}) => {
          at.push(Date.now());
          if (n++ === 0) return new Promise((_resolve, reject) => abortSignal?.addEventListener('abort', () => reject(new Error('aborted'))));
          return Promise.resolve({ value: [confirmed] });
        },
      }),
    } as unknown as Rpc<SolanaRpcApi>;
    const phases: SwapPhase[] = [];
    const done = followResult(rpc, { apiUrl: API }, 'o', 'e', 's', base, (p) => phases.push(p)).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(HISTORY_FOR_MS + 60_000);
    const shown = Date.now();
    t.show();
    await vi.advanceTimersByTimeAsync(CATCH_UP_TRIES * CATCH_UP_EVERY_MS + STATUS_READ_MS);
    expect(at.map((x) => x - shown)).toEqual([0, STATUS_READ_MS + CATCH_UP_EVERY_MS]);
    expect(phases).toEqual(['resolving']);
    expect(await done).toMatchObject({ resolved: false });
  });

  it('hidden for a while, then shown: no status read spent while hidden, every one of them left for after', async () => {
    vi.useFakeTimers();
    const t = tab(true);
    vi.stubGlobal('fetch', vi.fn(async () => json(view([]))));
    const { rpc, at } = statuses(() => null);
    const done = followResult(rpc, { apiUrl: API }, 'o', 'e', 's', base, () => {}).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(at).toEqual([]);
    t.show();
    await vi.advanceTimersByTimeAsync(HISTORY_FOR_MS);
    // every try, then the one read more for the reads left out while hidden
    expect(at).toHaveLength(STATUS_TRIES + 1);
    expect(await done).toMatchObject({ userMessage: SENT_UNKNOWN, detail: 'not-seen' });
    // and one shown throughout reads no more than its tries
    t.hide();
    vi.unstubAllGlobals();
    vi.stubGlobal('fetch', vi.fn(async () => json(view([]))));
    const shown = statuses(() => null);
    const again = followResult(shown.rpc, { apiUrl: API }, 'o', 'e', 's', base, () => {}).catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    expect(await again).toMatchObject({ detail: 'not-seen' });
    expect(shown.at).toHaveLength(STATUS_TRIES);
  });
});

describe('the reads a swap needs before the wallet', () => {
  it('are sent at once, each once: the live read (one getMultipleAccounts, then the active chain) and one blockhash', async () => {
    const methods: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { id: string; method: string };
        methods.push(body.method);
        return json({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'not in this test' } });
      }),
    );
    const { proxiedRpc } = await import('./engine');
    const reads = startReads(proxiedRpc('https://swap.example.invalid/rpc'), { program: PROGRAM, usdcMint: USDC }, 'A4pPqkjBTD65xVqhWjPUvuYswBTo7PD24rf6HhcagUe4' as never);
    await Promise.allSettled([reads.state, reads.blockhash]);
    expect(methods.sort()).toEqual(['getLatestBlockhash', 'getMultipleAccounts']);
  });

  it('are sent again when the build comes later than READS_FRESH_MS after them, never a stale blockhash or state', async () => {
    const methods: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { id: string; method: string };
        methods.push(body.method);
        return json({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'not in this test' } });
      }),
    );
    const { proxiedRpc } = await import('./engine');
    const rpc = proxiedRpc('https://swap.example.invalid/rpc');
    const buyer = 'A4pPqkjBTD65xVqhWjPUvuYswBTo7PD24rf6HhcagUe4' as never;
    let clock = 1_000_000;
    const now = () => clock;
    const first = startReads(rpc, { program: PROGRAM, usdcMint: USDC }, buyer, null, now);
    // answered before any is sent again (the transport joins identical requests in flight)
    await Promise.allSettled([first.state, first.blockhash]);
    clock += READS_FRESH_MS;
    // young enough: the same reads, nothing sent again
    expect(freshReads(first, rpc, { program: PROGRAM, usdcMint: USDC }, buyer, null, now)).toBe(first);
    clock += 1;
    const again = freshReads(first, rpc, { program: PROGRAM, usdcMint: USDC }, buyer, null, now);
    expect(again).not.toBe(first);
    expect(again.at).toBe(clock);
    await Promise.allSettled([again.state, again.blockhash]);
    expect(methods.filter((m) => m === 'getLatestBlockhash')).toHaveLength(2);
    expect(methods.filter((m) => m === 'getMultipleAccounts')).toHaveLength(2);
  });
});
