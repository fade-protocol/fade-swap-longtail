// The swap screen without waits (founder, 10 December 2026: "the wallet and the quotes are slow to
// show"): Fade's state a quote reads is kept a minute per wallet and read ahead (at the wallet's
// connect, as the buyer types), the quote's own refresh reads it again (its retries take the one
// kept), a read the proxy refused (busy, switched off) leaves nothing kept, and a swap leaves nothing
// kept either.
// Every RPC call of the page has a deadline of its own past the Worker's, but the send.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Rpc, SolanaRpcApi } from '@solana/kit';
import { STATUS_READ_MS, SwapRefused, followResult, type ResultBase } from '../fade/results';
import { BUSY, OFFLINE } from '../states';
import type { Token } from '../types';
import { QUOTE_STATE_RECENT_MS, QUOTE_STATE_TTL_MS, QUOTE_STATE_WARM_MS, RPC_DEADLINE_MS, createJupiterEngine, proxiedRpc } from './engine';
import { liveNetwork } from './network';
import { PROGRAM, USDC } from './testing';

const h = vi.hoisted(() => ({
  reads: [] as { owner: string | null; at: number }[],
  /** How the next reads answer: by default at once, with an empty state. */
  answer: null as null | ((owner: string | null) => Promise<unknown>),
}));

vi.mock('../fade/state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../fade/state')>()),
  readQuoteState: async (_rpc: unknown, _program: unknown, owner: string | null) => {
    h.reads.push({ owner, at: Date.now() });
    if (h.answer) return h.answer(owner);
    return { at: Date.now(), owner, limits: {}, closed: false, extra: [null] };
  },
}));

const API = 'https://swap-api.example.invalid';
const net = liveNetwork({
  VITE_MAINNET_FADE_PROGRAM: PROGRAM,
  VITE_MAINNET_USDC_MINT: USDC,
  VITE_MAINNET_SHARE_ACCOUNT: 'A4pPqkjBTD65xVqhWjPUvuYswBTo7PD24rf6HhcagUe4',
  VITE_MAINNET_SWAP_API_URL: API,
  VITE_MAINNET_FADE_API_URL: 'https://api.example.invalid',
  VITE_MAINNET_RPC_URL: `${API}/rpc`,
})!;
const JUP = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const BUYER = 'A4pPqkjBTD65xVqhWjPUvuYswBTo7PD24rf6HhcagUe4';
const OTHER = '2Xa1Jjj35FvWuspDiJP2N4pomKfKMWeri9yxHciGq6nM';
const token = (mint: string, symbol: string): Token => ({ mint, symbol, name: symbol, decimals: 6, displayDecimals: 2, logo: null, usdPrice: 1, liquidityUsd: null, verified: true, eligible: true });
const usdcToken = token(USDC, 'USDC');
const jupToken = token(JUP, 'JUP');

type Recorded = { quote: { inAmount: string; outAmount: string; otherAmountThreshold: string; slippageBps: number } };
const r = JSON.parse(readFileSync(new URL('./fixtures/fork/jupiter-usdc-jup-raydium.json', import.meta.url), 'utf8')) as Recorded;
const AMOUNT = Number(r.quote.inAmount) / 1e6;
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

/** The Worker answering every quote with swap #4's. */
const worker = () =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL) => {
      const u = new URL(String(url));
      if (u.pathname === '/v1/quote')
        return json({ paused: false, quote: { inputMint: USDC, outputMint: JUP, ...r.quote, priceImpactPct: '0.0001', routePlan: [] }, signToken: 't', signTokenStage: 'quote', signTokenExpiresAt: 9_999_999_999 });
      throw new Error(`unexpected fetch ${u}`);
    }),
  );

/** Lets the reads the engine started settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  h.reads.length = 0;
  h.answer = null;
});

describe('Fade’s state for quotes, kept a minute and read ahead', () => {
  it('keeps the state a minute per wallet: quotes within it read nothing, one past it reads again, another wallet reads its own', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    worker();
    const e = createJupiterEngine(net);
    expect(QUOTE_STATE_TTL_MS).toBe(60_000);
    await e.quote(usdcToken, jupToken, AMOUNT, BUYER);
    vi.setSystemTime(Date.now() + 30_000);
    await e.quote(usdcToken, jupToken, AMOUNT, BUYER);
    vi.setSystemTime(Date.now() + QUOTE_STATE_TTL_MS - 30_000);
    await e.quote(usdcToken, jupToken, AMOUNT, BUYER);
    expect(h.reads.map((x) => x.owner)).toEqual([BUYER]);
    vi.setSystemTime(Date.now() + 1);
    await e.quote(usdcToken, jupToken, AMOUNT, BUYER);
    expect(h.reads.map((x) => x.owner)).toEqual([BUYER, BUYER]);
    // connected: his own record, read for him
    await e.quote(usdcToken, jupToken, AMOUNT, OTHER);
    expect(h.reads.map((x) => x.owner)).toEqual([BUYER, BUYER, OTHER]);
  });

  it('reads ahead: at the read ahead, not at the quote after it; again only once the state kept is 50 s old', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    worker();
    const e = createJupiterEngine(net);
    let release = () => {};
    h.answer = (owner) => new Promise((resolve) => (release = () => resolve({ at: Date.now(), owner, limits: {}, closed: false, extra: [null] })));
    e.warmQuote!(BUYER);
    expect(h.reads).toHaveLength(1);
    // the quote asked while the read ahead is under way waits for it: no second read
    const q = e.quote(usdcToken, jupToken, AMOUNT, BUYER);
    e.warmQuote!(BUYER);
    release();
    expect(await q).not.toBeNull();
    expect(h.reads).toHaveLength(1);
    h.answer = null;
    // kept: nothing read ahead under QUOTE_STATE_WARM_MS, then one read
    vi.setSystemTime(Date.now() + QUOTE_STATE_WARM_MS - 1);
    e.warmQuote!(BUYER);
    expect(h.reads).toHaveLength(1);
    vi.setSystemTime(Date.now() + 2);
    e.warmQuote!(BUYER);
    expect(h.reads).toHaveLength(2);
    await settle();
    // the not-connected visitor's: his own
    e.warmQuote!(null);
    expect(h.reads.map((x) => x.owner)).toEqual([BUYER, BUYER, null]);
  });

  it('the quote’s own refresh reads again (`fresh`), unless a read settled within the last 2 s', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    worker();
    const e = createJupiterEngine(net);
    await e.quote(usdcToken, jupToken, AMOUNT, BUYER);
    expect(h.reads).toHaveLength(1);
    await e.quote(usdcToken, jupToken, AMOUNT, BUYER, { fresh: true });
    expect(h.reads).toHaveLength(1);
    vi.setSystemTime(Date.now() + QUOTE_STATE_RECENT_MS + 1);
    await e.quote(usdcToken, jupToken, AMOUNT, BUYER, { fresh: true });
    expect(h.reads).toHaveLength(2);
    // and the state it read is kept for the quotes after it
    vi.setSystemTime(Date.now() + 10_000);
    await e.quote(usdcToken, jupToken, AMOUNT, BUYER);
    expect(h.reads).toHaveLength(2);
  });

  it('a read ahead the proxy refused as busy answers the quote after it, and leaves nothing kept', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    worker();
    const e = createJupiterEngine(net);
    await e.quote(usdcToken, jupToken, AMOUNT, BUYER);
    // 55 s on: the state kept is still within its minute, the read ahead is refused
    vi.setSystemTime(Date.now() + 55_000);
    h.answer = async () => {
      throw new SwapRefused(BUSY, 'busy', 5);
    };
    e.warmQuote!(BUYER);
    await settle();
    // the quote after the typing delay: the refusal, not the state kept, and no second read
    vi.setSystemTime(Date.now() + 500);
    await expect(e.quote(usdcToken, jupToken, AMOUNT, BUYER)).rejects.toMatchObject({ kind: 'busy', message: BUSY });
    expect(h.reads).toHaveLength(2);
    // its retry, 5 s on, as App asks it (not `fresh`): nothing kept, so a read of its own
    h.answer = null;
    vi.setSystemTime(Date.now() + 5_000);
    expect(await e.quote(usdcToken, jupToken, AMOUNT, BUYER)).not.toBeNull();
    expect(h.reads).toHaveLength(3);
  });

  it('a read that failed otherwise (an outage) keeps the state kept for the quotes within its minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    worker();
    const e = createJupiterEngine(net);
    await e.quote(usdcToken, jupToken, AMOUNT, BUYER);
    vi.setSystemTime(Date.now() + 55_000);
    h.answer = async () => {
      throw new SwapRefused(OFFLINE, 'offline');
    };
    e.warmQuote!(BUYER);
    await settle();
    h.answer = null;
    vi.setSystemTime(Date.now() + 500);
    expect(await e.quote(usdcToken, jupToken, AMOUNT, BUYER)).not.toBeNull();
    expect(h.reads).toHaveLength(2);
  });

  it('a swap, whatever its end, leaves nothing kept: the next quote reads the buyer’s record again', async () => {
    worker();
    const e = createJupiterEngine(net);
    const q = await e.quote(usdcToken, jupToken, AMOUNT, BUYER);
    expect(h.reads).toHaveLength(1);
    // a wallet that signs no v1 transaction: refused before anything is sent
    await expect(e.swap({ owner: BUYER, quote: q!, versions: [] } as unknown as Parameters<typeof e.swap>[0], () => {})).rejects.toBeInstanceOf(SwapRefused);
    await e.quote(usdcToken, jupToken, AMOUNT, BUYER);
    expect(h.reads).toHaveLength(2);
  });
});

describe('every RPC call of the page has a deadline of its own, but the send', () => {
  /** The proxy never answering: the request hangs until it is aborted. */
  const hanging = () => {
    const asked: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            asked.push((JSON.parse(String(init.body)) as { method: string }).method);
            init.signal?.addEventListener('abort', () => reject(init.signal!.reason ?? new DOMException('aborted', 'AbortError')));
          }),
      ),
    );
    return asked;
  };
  const outcome = <T>(p: Promise<T>) => {
    const o: { done: boolean; error: unknown } = { done: false, error: null };
    p.then(
      () => (o.done = true),
      (e: unknown) => {
        o.done = true;
        o.error = e;
      },
    );
    return o;
  };

  it('a read past 6.5 s and a status read past 2.5 s read as an outage, half a second after the Worker would have answered', async () => {
    vi.useFakeTimers();
    hanging();
    const rpc = proxiedRpc(`${API}/rpc`);
    expect(RPC_DEADLINE_MS).toEqual({ getMultipleAccounts: 6_500, getTokenAccountsByOwner: 6_500, getLatestBlockhash: 6_500, getSignatureStatuses: 2_500 });
    const read = outcome(rpc.getMultipleAccounts([USDC]).send());
    const status = outcome(rpc.getSignatureStatuses(['5'.repeat(88) as never]).send());
    await vi.advanceTimersByTimeAsync(2_499);
    expect(status.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(status.error).toMatchObject({ kind: 'offline', message: OFFLINE });
    await vi.advanceTimersByTimeAsync(3_999);
    expect(read.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(read.error).toMatchObject({ kind: 'offline', message: OFFLINE });
  });

  it('a send has none shorter than the Worker’s own: still waiting after a minute', async () => {
    vi.useFakeTimers();
    const asked = hanging();
    const rpc = proxiedRpc(`${API}/rpc`);
    const sent = outcome(rpc.sendTransaction('A'.repeat(400) as never, { encoding: 'base64', skipPreflight: true }).send());
    const simulated = outcome(rpc.simulateTransaction('A'.repeat(400) as never, { encoding: 'base64' }).send());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked.sort()).toEqual(['sendTransaction', 'simulateTransaction']);
    expect(sent.done).toBe(false);
    expect(simulated.done).toBe(false);
  });

  it('the landing watch moves on from a status read unanswered after 2.5 s: the next read on time, the swap seen landed', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => json({ owner: 'o', integrator: 'i', usdcAccount: 'u', syncing: false, through: 1, entries: { rows: [], totals: { entries: 0 } } })));
    const at: number[] = [];
    const start = Date.now();
    let n = 0;
    // the first status read never answers; the second finds the swap confirmed
    const rpc = {
      getSignatureStatuses: () => ({
        send: ({ abortSignal }: { abortSignal?: AbortSignal } = {}) => {
          at.push(Date.now() - start);
          if (n++ === 0) return new Promise((_resolve, reject) => abortSignal?.addEventListener('abort', () => reject(new Error('aborted'))));
          return Promise.resolve({ value: [{ slot: 1, confirmations: null, err: null, confirmationStatus: 'confirmed' }] });
        },
      }),
    } as unknown as Rpc<SolanaRpcApi>;
    const phases: number[] = [];
    void followResult(rpc, { apiUrl: 'https://api.example.invalid' }, 'o', 'e', 's', { id: 'e', points: 0 } as unknown as ResultBase, () => phases.push(Date.now() - start)).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(STATUS_READ_MS).toBe(2_500);
    expect(at).toEqual([400, 400 + STATUS_READ_MS + 400]);
    expect(phases).toEqual([400 + STATUS_READ_MS + 400]);
  });
});
