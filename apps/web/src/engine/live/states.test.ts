// M6 (docs/architecture.md §4, §13): each state the live engine can end a quote or a swap in,
// driven from the Worker's or the RPC's own answer, and the message it carries.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSigner, type Address, type Rpc, type SolanaRpcApi } from '@solana/kit';
import { FADE_ERROR__SHARE_ACCOUNT_MISMATCH, FADE_ERROR__UTILISATION_BREAKER, isOpenEntry } from '@swapback/fade';
import { compose } from '../compose';
import { FAILED_ON_CHAIN, SENT_UNKNOWN, followResult, type ResultBase } from '../fade/results';
import { BUSY, FADE_REFUSED, NOT_ENOUGH_SOL, OFFLINE, SHARE_ACCOUNT_MISMATCH, SWAPS_UNAVAILABLE, SWAP_PAUSED, VAULT_FULL, WOULD_FAIL, noticeOf, QUOTE_FAILED } from '../states';
import type { Token } from '../types';
import { ApiError } from './api';
import { apiRefusal, createJupiterEngine, swapRefusal } from './engine';
import { JUPITER_PROGRAM } from './jupiterCheck';
import { liveNetwork } from './network';
import { preflight, type PreflightRpc } from './preflight';
import { PROGRAM, SOL, USDC, recorded, scenario } from './testing';

const API = 'https://swap-api.example.invalid';
const RPC = `${API}/rpc`;
const net = liveNetwork({
  VITE_MAINNET_FADE_PROGRAM: PROGRAM,
  VITE_MAINNET_USDC_MINT: USDC,
  VITE_MAINNET_SHARE_ACCOUNT: 'A4pPqkjBTD65xVqhWjPUvuYswBTo7PD24rf6HhcagUe4',
  VITE_MAINNET_SWAP_API_URL: API,
  VITE_MAINNET_FADE_API_URL: 'https://api.example.invalid',
  VITE_MAINNET_RPC_URL: RPC,
})!;
const token = (mint: string, symbol = 'X'): Token => ({ mint, symbol, name: symbol, decimals: 6, displayDecimals: 2, logo: null, usdPrice: 1, liquidityUsd: null, verified: true, eligible: true });
const JUP = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const never = () => new Promise<Response>(() => {});
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/** A fetch that answers the Worker's routes with `worker` and its /rpc with `rpc`; either may never answer. */
const world = (o: { worker?: () => Promise<Response>; rpc?: () => Promise<Response> }) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.startsWith(RPC)) return (o.rpc ?? never)();
      if (u.startsWith(API)) return (o.worker ?? never)();
      throw new Error(`unexpected fetch ${u}`);
    }),
  );
/** The Worker's quote answer for 100 USDC to SOL, as `/v1/quote` serves it. */
const workerQuote = async () =>
  json(200, {
    paused: false,
    quote: { inputMint: USDC, outputMint: SOL, inAmount: '100000000', outAmount: '500000000', otherAmountThreshold: '497500000', slippageBps: 50, priceImpactPct: '0.0001', routePlan: [] },
    signToken: 't',
    signTokenStage: 'quote',
    signTokenExpiresAt: 9_999_999_999,
  });
const quoteFails = async () => {
  const e = createJupiterEngine(net);
  return e.quote(token(USDC, 'USDC'), token(SOL, 'SOL'), 100, null).then(
    () => null,
    (err: unknown) => noticeOf(err, QUOTE_FAILED),
  );
};

afterEach(() => vi.unstubAllGlobals());

describe('the kill switch (SWAP_PAUSED)', () => {
  it('from a quote answer: paused, the funds untouched, nothing sent', async () => {
    world({ worker: async () => json(200, { paused: true }) });
    expect(await quoteFails()).toEqual({ kind: 'paused', message: SWAP_PAUSED, retryAfterSecs: null });
    expect(SWAP_PAUSED).toMatch(/funds stay in your wallet/);
  });

  it('wins over an RPC that fails first', async () => {
    world({ worker: () => new Promise((r) => setTimeout(() => r(json(200, { paused: true })), 20)), rpc: async () => Promise.reject(new TypeError('Failed to fetch')) });
    expect(await quoteFails()).toMatchObject({ kind: 'paused', message: SWAP_PAUSED });
  });

  it('from a build answer (503 paused) and from the RPC proxy (503): the same screen', async () => {
    expect(apiRefusal(new ApiError(503, 'paused'))).toMatchObject({ kind: 'paused', userMessage: SWAP_PAUSED });
    world({ worker: workerQuote, rpc: async () => json(503, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Fade Swap is paused' } }) });
    expect(await quoteFails()).toMatchObject({ kind: 'paused', message: SWAPS_UNAVAILABLE });
  });
});

describe('busy: the Worker’s 429', () => {
  it('from Jupiter’s budget, with its Retry-After', async () => {
    world({ worker: async () => json(429, { error: 'busy' }, { 'retry-after': '7' }) });
    expect(await quoteFails()).toEqual({ kind: 'busy', message: BUSY, retryAfterSecs: 7 });
  });

  it('from the /rpc proxy’s caps', async () => {
    world({ worker: workerQuote, rpc: async () => json(429, { jsonrpc: '2.0', id: null, error: { code: -32005, message: 'Fade Swap is busy' } }, { 'retry-after': '12' }) });
    expect(await quoteFails()).toEqual({ kind: 'busy', message: BUSY, retryAfterSecs: 12 });
  });

  it('is not a malformed answer, which reads as prices not available and is not retried', async () => {
    world({ worker: async () => json(200, { paused: false, quote: null }) });
    expect(await quoteFails()).toMatchObject({ kind: 'refused', message: QUOTE_FAILED });
  });
});

describe('a network or RPC outage', () => {
  it('the Worker unreachable, or answering 5xx', async () => {
    world({ worker: async () => Promise.reject(new TypeError('Failed to fetch')) });
    expect(await quoteFails()).toMatchObject({ kind: 'offline', message: OFFLINE });
    world({ worker: async () => json(502, { error: 'upstream' }) });
    expect(await quoteFails()).toMatchObject({ kind: 'offline', message: OFFLINE });
  });

  it('the RPC unreachable, or its provider failing', async () => {
    world({ worker: workerQuote, rpc: async () => Promise.reject(new TypeError('Failed to fetch')) });
    expect(await quoteFails()).toMatchObject({ kind: 'offline', message: OFFLINE });
    world({ worker: workerQuote, rpc: async () => json(500, {}) });
    expect(await quoteFails()).toMatchObject({ kind: 'offline', message: OFFLINE });
  });

  it('after the send, a status read that fails is followed on, never shown as a failed swap', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))));
      const rpc = { getSignatureStatuses: () => ({ send: async () => Promise.reject(new TypeError('Failed to fetch')) }) } as unknown as Rpc<SolanaRpcApi>;
      const base = { id: 'e', points: null } as unknown as ResultBase;
      const done = followResult(rpc, { apiUrl: 'https://api.example.invalid' }, 'o', 'e', 's', base, () => {}).catch((e: unknown) => e);
      await vi.runAllTimersAsync();
      // never seen: the buyer checks his wallet, never told it failed nor that it went through
      expect(await done).toMatchObject({ userMessage: SENT_UNKNOWN, detail: 'not-seen' });
      expect(await done).not.toMatchObject({ userMessage: FAILED_ON_CHAIN });
      // one that answers with the transaction's error is a swap that failed on chain
      const failed = { getSignatureStatuses: () => ({ send: async () => ({ value: [{ err: { InstructionError: [0, 'Custom'] } }] }) }) } as unknown as Rpc<SolanaRpcApi>;
      const refused = followResult(failed, { apiUrl: 'https://api.example.invalid' }, 'o', 'e', 's', base, () => {}).catch((e: unknown) => e);
      await vi.runAllTimersAsync();
      expect(await refused).toMatchObject({ userMessage: FAILED_ON_CHAIN });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('no USDC leg', () => {
  it('is quoted with the conversion that would pay its entry: 1.005 % of the input to USDC, at maxAccounts 16 (D-4)', async () => {
    const spy = vi.fn(async () => new Response('{}', { status: 503 }));
    vi.stubGlobal('fetch', spy);
    const n = await createJupiterEngine(net)
      .quote(token(SOL, 'SOL'), token(JUP, 'JUP'), 1, null)
      .catch((e: unknown) => noticeOf(e, QUOTE_FAILED));
    expect((n as { kind?: string } | null)?.kind).not.toBe('noUsdcLeg');
    const quotes = spy.mock.calls.map((c) => new URL(String((c as unknown[])[0]))).filter((u) => u.pathname === '/v1/quote');
    const asked = quotes.map((u) => [u.searchParams.get('outputMint'), u.searchParams.get('amount'), u.searchParams.get('maxAccounts')]);
    expect(asked).toContainEqual([JUP, '1000000', '40']);
    expect(asked).toContainEqual([USDC, '10050', '16']);
  });
});

describe('Fade’s program refusing the entry in the pre-sign simulation', () => {
  /** A preflight over a recorded build whose simulation fails with `err`: every account read missing. */
  const simulated = async (err: unknown, logs: string[] = []) => {
    const buyer = (await generateKeyPairSigner()).address;
    const name = 'build-usdc-sol-v1';
    const s = await scenario(name, buyer);
    const c = await compose(s.input);
    const rpc = {
      getMultipleAccounts: (addresses: Address[]) => ({ send: async () => ({ context: { slot: 1n }, value: addresses.map(() => null) }) }),
      simulateTransaction: () => ({ send: async () => ({ context: { slot: 1n }, value: { err, unitsConsumed: 50_000n, logs, accounts: null } }) }),
    } as unknown as PreflightRpc;
    const body = recorded(name);
    const pf = await preflight(rpc, {
      buyer,
      program: PROGRAM,
      usdcMint: USDC,
      buyerUsdc: s.buyerUsdc,
      composed: c,
      leg: 'usdcIn',
      inputMint: USDC,
      outputMint: SOL,
      intermediates: [],
      amountIn: BigInt(body.inAmount),
      minOut: 1n,
      cost: s.input.cost,
    });
    return { pf, open: c.instructions.findIndex((i) => isOpenEntry(i, PROGRAM)), swap: c.instructions.findIndex((i) => i.programAddress === JUPITER_PROGRAM) };
  };

  it('ShareAccountMismatch: its plain explanation, before the wallet sees anything', async () => {
    const { open } = await simulated(null);
    const { pf } = await simulated({ InstructionError: [open, { Custom: FADE_ERROR__SHARE_ACCOUNT_MISMATCH }] });
    expect(pf).toMatchObject({ ok: false, fadeError: FADE_ERROR__SHARE_ACCOUNT_MISMATCH });
    expect(swapRefusal(pf as { reason: string; fadeError: number })).toBe(SHARE_ACCOUNT_MISMATCH);
  });

  it('the vault’s breakers, in their own words; a failure in Jupiter’s instruction is not Fade’s', async () => {
    const { open, swap } = await simulated(null);
    const breaker = await simulated({ InstructionError: [open, { Custom: FADE_ERROR__UTILISATION_BREAKER }] });
    expect(swapRefusal(breaker.pf as { reason: string })).toBe(VAULT_FULL);
    const slippage = await simulated({ InstructionError: [swap, { Custom: 6001 }] });
    expect(slippage.pf).toMatchObject({ ok: false, fadeError: null });
    expect(swapRefusal(slippage.pf as { reason: string })).toBe(WOULD_FAIL);
  });

  it('a wallet short of SOL, failing in the System program inside Fade’s instruction: not enough SOL, not Fade refusing', async () => {
    const { open } = await simulated(null);
    const short = await simulated({ InstructionError: [open, { Custom: 1 }] }, [
      'Transfer: insufficient lamports 856425, need 5953760',
      'Program 11111111111111111111111111111111 failed: custom program error: 0x1',
      `Program ${PROGRAM} failed: custom program error: 0x1`,
    ]);
    expect(short.pf).toMatchObject({ ok: false, fadeError: null });
    expect(swapRefusal(short.pf as { reason: string })).toBe(NOT_ENOUGH_SOL);
    expect(swapRefusal(short.pf as { reason: string })).not.toBe(FADE_REFUSED);
  });
});
