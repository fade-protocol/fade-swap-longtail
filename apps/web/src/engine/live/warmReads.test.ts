// The click-to-wallet path (diagnosis of 10 December 2026: "10 s between Swap and the wallet"): the
// revealer's active chain read in the same getMultipleAccounts as its state, and the swap's reads
// sent while the quote is shown, so that the press of Swap waits on no RPC round trip before
// Jupiter's route.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBase64Decoder, type Address, type Blockhash, type Rpc, type SolanaRpcApi } from '@solana/kit';
import {
  ChainStatus,
  findConfigPda,
  findHashChainPda,
  findRevealerStatePda,
  findVaultPda,
  getConfigDecoder,
  getConfigEncoder,
  getConfigSize,
  getHashChainDecoder,
  getHashChainEncoder,
  getHashChainSize,
  getRevealerStateDecoder,
  getRevealerStateEncoder,
  getRevealerStateSize,
  getVaultDecoder,
  getVaultEncoder,
  getVaultSize,
} from '@swapback/fade';
import { readOpenState, readQuoteState, type OpenState } from '../fade/state';
import { READS_FRESH_MS, freshReads } from '../fade/prepare';
import { WARM_FOR_MS, WARM_REFRESH_MS, hiddenSince, keepWarm, markHidden } from '../warm';
import { createJupiterEngine, readsFromWarm, WARM_BLOCKHASH_MAX_AGE_MS, WARM_MAX_AGE_MS } from './engine';
import { PROGRAM, SHARE, TREASURY, USDC } from './testing';

const BUYER = 'A4pPqkjBTD65xVqhWjPUvuYswBTo7PD24rf6HhcagUe4' as Address;
const b64 = getBase64Decoder();

/** Fade's Config, vault, revealer naming `active` and its chain, as a fake RPC serves them. */
const fadeChain = async (active: bigint) => {
  const programAddress = PROGRAM;
  const config = getConfigEncoder().encode({ ...getConfigDecoder().decode(new Uint8Array(getConfigSize())), version: 1 });
  const vault = getVaultEncoder().encode({ ...getVaultDecoder().decode(new Uint8Array(getVaultSize())), version: 1 });
  const revealer = getRevealerStateEncoder().encode({ ...getRevealerStateDecoder().decode(new Uint8Array(getRevealerStateSize())), version: 1, activeChainId: active });
  const accounts = new Map<string, Uint8Array>([
    [(await findConfigPda({ programAddress }))[0], new Uint8Array(config)],
    [(await findVaultPda({ programAddress }))[0], new Uint8Array(vault)],
    [(await findRevealerStatePda(0, programAddress))[0], new Uint8Array(revealer)],
  ]);
  for (const id of [1n, 2n]) {
    const chain = getHashChainEncoder().encode({ ...getHashChainDecoder().decode(new Uint8Array(getHashChainSize())), version: 1, status: ChainStatus.Active, chainId: id, length: 1_000n, nextIndex: id });
    accounts.set((await findHashChainPda(id, 0, programAddress))[0], new Uint8Array(chain));
  }
  return accounts;
};

const fakeRpc = (accounts: Map<string, Uint8Array>) => {
  const reads: string[][] = [];
  const rpc = {
    getMultipleAccounts: (addresses: string[]) => ({
      send: async () => {
        reads.push(addresses);
        return {
          context: { slot: 1n },
          value: addresses.map((a) => {
            const d = accounts.get(a);
            return d ? { data: [b64.decode(d), 'base64'], owner: PROGRAM, lamports: 1_000_000n, executable: false, rentEpoch: 0n, space: BigInt(d.length) } : null;
          }),
        };
      },
    }),
  } as unknown as Rpc<SolanaRpcApi>;
  return { rpc, reads };
};

const net = { program: PROGRAM, usdcMint: USDC };

describe('the open’s live read and the revealer’s active chain', () => {
  it('reads the chain the quote saw in the same getMultipleAccounts as the revealer’s state: one round trip', async () => {
    const { rpc, reads } = fakeRpc(await fadeChain(2n));
    const s = await readOpenState(rpc, BUYER, net, 2n);
    expect(reads).toHaveLength(1);
    expect(reads[0]).toContain((await findHashChainPda(2n, 0, PROGRAM))[0]);
    expect(s.activeChain?.chainId).toBe(2n);
  });

  it('reads the chain the revealer names after its state when it moved since the quote, or with no hint', async () => {
    for (const hint of [1n, null]) {
      const { rpc, reads } = fakeRpc(await fadeChain(2n));
      const s = await readOpenState(rpc, BUYER, net, hint);
      expect(reads).toHaveLength(2);
      expect(reads[1]).toEqual([(await findHashChainPda(2n, 0, PROGRAM))[0]]);
      // never the hinted chain's data in place of the active one's
      expect(s.activeChain?.chainId).toBe(2n);
    }
  });

  it('the quote’s read carries the active chain it saw', async () => {
    const { rpc, reads } = fakeRpc(await fadeChain(2n));
    expect((await readQuoteState(rpc, PROGRAM, null)).activeChainId).toBe(2n);
    expect(reads).toHaveLength(1);
  });
});

const hash = (s: string) => ({ blockhash: s as Blockhash, lastValidBlockHeight: 1n });

describe('the reads a swap starts from, sent while the quote was shown', () => {
  it('uses the blockhash asked at the press of Swap when it is in by the composition, the earlier one otherwise', async () => {
    const state = Promise.resolve({} as OpenState);
    let answer!: (b: ReturnType<typeof hash>) => void;
    const pending = new Promise<ReturnType<typeof hash>>((r) => (answer = r));
    const reads = readsFromWarm({ state, blockhash: Promise.resolve(hash('earlier')), at: Date.now() }, () => state, () => pending);
    // the route is built before the RPC answers: the composition does not wait for it
    expect((await reads.blockhash).blockhash).toBe('earlier');
    answer(hash('fresh'));
    await pending;
    // a lower retry composes again: by then the fresh one is in
    expect((await reads.blockhash).blockhash).toBe('fresh');
  });

  it('uses the earlier blockhash in place of the one asked at the press only while it is at most 10 s old when composed: older, it waits for the fresh one', async () => {
    const state = Promise.resolve({} as OpenState);
    let clock = 1_000_000;
    const now = () => clock;
    let answer!: (b: ReturnType<typeof hash>) => void;
    const pending = new Promise<ReturnType<typeof hash>>((r) => (answer = r));
    // read with the quote 10 s before the composition asks: still used
    const young = readsFromWarm({ state, blockhash: Promise.resolve(hash('earlier')), at: clock - WARM_BLOCKHASH_MAX_AGE_MS }, () => state, () => pending, now);
    expect(WARM_BLOCKHASH_MAX_AGE_MS).toBe(10_000);
    expect((await young.blockhash).blockhash).toBe('earlier');
    // a millisecond more by the time it is composed (a build held back): the composition waits
    clock += 1;
    let composed: string | null = null;
    void Promise.resolve(young.blockhash).then((b) => (composed = b.blockhash));
    await new Promise((r) => setTimeout(r, 0));
    expect(composed).toBeNull();
    answer(hash('fresh'));
    await pending;
    await new Promise((r) => setTimeout(r, 0));
    expect(composed).toBe('fresh');
    // sent ahead up to WARM_MAX_AGE_MS before the press: its live read used, its blockhash never
    const old = readsFromWarm({ state, blockhash: Promise.resolve(hash('earlier')), at: clock - WARM_MAX_AGE_MS }, () => state, () => Promise.resolve(hash('fresh')), now);
    expect((await old.blockhash).blockhash).toBe('fresh');
    expect(await old.state).toBe(await state);
  });

  it('an earlier blockhash too old and the one asked at the press failing: the composition fails, never signed on the stale one', async () => {
    const state = Promise.resolve({} as OpenState);
    const clock = 1_000_000;
    const reads = readsFromWarm({ state, blockhash: Promise.resolve(hash('earlier')), at: clock - WARM_BLOCKHASH_MAX_AGE_MS - 1 }, () => state, () => Promise.reject(new Error('offline')), () => clock);
    await expect(Promise.resolve(reads.blockhash)).rejects.toThrow('offline');
  });

  it('reads again what failed ahead: the live read now, the blockhash asked at the press', async () => {
    const again = { again: true } as unknown as OpenState;
    const readAgain = vi.fn(() => Promise.resolve(again));
    let answer!: (b: ReturnType<typeof hash>) => void;
    const fresh = new Promise<ReturnType<typeof hash>>((r) => (answer = r));
    const reads = readsFromWarm({ state: Promise.reject(new Error('offline')), blockhash: Promise.reject(new Error('offline')), at: Date.now() }, readAgain, () => fresh);
    expect(await reads.state).toBe(again);
    expect(readAgain).toHaveBeenCalledTimes(1);
    setTimeout(() => answer(hash('fresh')), 0);
    expect((await reads.blockhash).blockhash).toBe('fresh');
  });

  it('count from the press of Swap for READS_FRESH_MS, not from when they were sent ahead: kept for a build within it, both sent again past it', async () => {
    const { rpc: accountsRpc, reads: accountReads } = fakeRpc(await fadeChain(1n));
    let blockhashes = 0;
    const rpc = { ...accountsRpc, getLatestBlockhash: () => ({ send: async () => (blockhashes++, { context: { slot: 1n }, value: hash('later') }) }) } as unknown as Rpc<SolanaRpcApi>;
    let clock = 1_000_000;
    const now = () => clock;
    const state = Promise.resolve({} as OpenState);
    // sent ahead up to WARM_MAX_AGE_MS before the press, taken at the press
    const taken = readsFromWarm({ state, blockhash: Promise.resolve(hash('earlier')), at: clock - WARM_MAX_AGE_MS }, () => state, () => Promise.resolve(hash('fresh')), now);
    expect(taken.at).toBe(clock);
    // a build in by READS_FRESH_MS after the press: the reads taken, nothing sent again
    clock += READS_FRESH_MS;
    expect(freshReads(taken, rpc, net, BUYER, 1n, now)).toBe(taken);
    expect(blockhashes).toBe(0);
    expect(accountReads).toHaveLength(0);
    // a build held back past it (a busy Worker, a retry): the live read and a blockhash sent again
    clock += 1;
    const again = freshReads(taken, rpc, net, BUYER, 1n, now);
    expect(again.at).toBe(clock);
    expect((await again.blockhash).blockhash).toBe('later');
    expect((await again.state).activeChain?.chainId).toBe(1n);
    expect(blockhashes).toBe(1);
    // the quote's chain asked in the same read: one round trip
    expect(accountReads).toHaveLength(1);
  });
});

describe('sending the reads ahead (engine/warm.ts)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    markHidden(0);
  });

  it('at once, then every 20 s while the tab is visible, for two minutes at most, and never after the stop', async () => {
    vi.useFakeTimers();
    let visible = true;
    const at: number[] = [];
    const start = Date.now();
    const stop = keepWarm(() => at.push(Date.now() - start), () => visible);
    await vi.advanceTimersByTimeAsync(2 * WARM_REFRESH_MS);
    visible = false;
    await vi.advanceTimersByTimeAsync(WARM_REFRESH_MS);
    visible = true;
    await vi.advanceTimersByTimeAsync(10 * WARM_REFRESH_MS);
    expect(WARM_FOR_MS).toBe(6 * WARM_REFRESH_MS);
    expect(at).toEqual([0, 20_000, 40_000, 80_000, 100_000]);
    stop();
    const again: number[] = [];
    const stop2 = keepWarm(() => again.push(1));
    stop2();
    await vi.advanceTimersByTimeAsync(WARM_FOR_MS);
    expect(again).toEqual([1]);
  });

  it('sends again as the tab shows within the two minutes, and marks what was sent before it hid', async () => {
    vi.useFakeTimers();
    const listeners = new Set<() => void>();
    let state = 'visible';
    vi.stubGlobal('document', {
      get visibilityState() {
        return state;
      },
      addEventListener: (_: string, f: () => void) => listeners.add(f),
      removeEventListener: (_: string, f: () => void) => listeners.delete(f),
    });
    const at: number[] = [];
    const start = Date.now();
    const stop = keepWarm(() => at.push(Date.now() - start));
    await vi.advanceTimersByTimeAsync(5_000);
    state = 'hidden';
    markHidden();
    expect(hiddenSince(start)).toBe(true);
    listeners.forEach((f) => f());
    await vi.advanceTimersByTimeAsync(5_000);
    state = 'visible';
    listeners.forEach((f) => f());
    expect(at).toEqual([0, 10_000]);
    expect(hiddenSince(Date.now() + 1)).toBe(false);
    await vi.advanceTimersByTimeAsync(WARM_FOR_MS);
    listeners.forEach((f) => f());
    // past the two minutes, a return to the tab sends nothing
    expect(at).toEqual([0, 10_000, 20_000, 40_000, 60_000, 80_000, 100_000]);
    stop();
    expect(listeners.size).toBe(0);
  });

  it('the live engine sends the live read and a blockhash at most once per refresh, and again after a failure', async () => {
    // the clock only: the reads run on real timers and WebCrypto
    vi.useFakeTimers({ toFake: ['Date'] });
    const accounts = await fadeChain(1n);
    const methods: string[] = [];
    let failing = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { id: string; method: string; params: unknown[] };
        methods.push(body.method);
        const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), { status: 200 });
        if (failing) return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'offline' } }), { status: 200 });
        if (body.method === 'getLatestBlockhash') return ok({ context: { slot: 1 }, value: { blockhash: '4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM', lastValidBlockHeight: 1 } });
        const list = body.params[0] as string[];
        return ok({
          context: { slot: 1 },
          value: list.map((a) => {
            const d = accounts.get(a);
            return d ? { data: [b64.decode(d), 'base64'], owner: PROGRAM, lamports: 1_000_000, executable: false, rentEpoch: 0, space: d.length } : null;
          }),
        });
      }),
    );
    const engine = createJupiterEngine({
      program: PROGRAM,
      usdcMint: USDC,
      shareAccount: SHARE,
      rpcUrl: 'https://swap.example.invalid/rpc',
      apiUrl: 'https://api.example.invalid',
      swapApiUrl: 'https://swap.example.invalid',
      explorer: (s: string) => s,
    } as never);
    /** The calls `f` sends: waited for until `n` are out, then a little longer for any more. */
    const sent = async (f: () => void, n: number) => {
      const before = methods.length;
      f();
      await vi.waitFor(() => expect(methods.length - before).toBeGreaterThanOrEqual(n), { timeout: 2_000 });
      await new Promise((r) => setTimeout(r, 100));
      return methods.slice(before).sort();
    };
    // with no quote read yet, the active chain is read after the revealer's state
    const both = ['getLatestBlockhash', 'getMultipleAccounts', 'getMultipleAccounts'];
    expect(await sent(() => engine.prefetch!(BUYER), 2)).toEqual(['getLatestBlockhash', 'getMultipleAccounts']);
    // a failed read is sent again at the next call
    failing = false;
    expect(await sent(() => engine.prefetch!(BUYER), 3)).toEqual(both);
    // reads that went through are not sent again before the next refresh
    expect(await sent(() => engine.prefetch!(BUYER), 0)).toEqual([]);
    vi.setSystemTime(Date.now() + WARM_REFRESH_MS - 3_000);
    expect(await sent(() => engine.prefetch!(BUYER), 0)).toEqual([]);
    vi.setSystemTime(Date.now() + 1_000);
    expect(await sent(() => engine.prefetch!(BUYER), 3)).toEqual(both);
    // reads sent before the tab was hidden are sent again as it shows, refresh or not
    markHidden();
    vi.setSystemTime(Date.now() + 1);
    expect(await sent(() => engine.prefetch!(BUYER), 3)).toEqual(both);
    expect(await sent(() => engine.prefetch!(BUYER), 0)).toEqual([]);
    // another wallet's are its own
    expect(await sent(() => engine.prefetch!(TREASURY), 3)).toEqual(both);
    expect(WARM_MAX_AGE_MS).toBeGreaterThan(WARM_REFRESH_MS);
  });
});
