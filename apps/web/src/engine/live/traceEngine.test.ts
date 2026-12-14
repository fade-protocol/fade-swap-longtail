// The instruction-trace checks as createJupiterEngine's swap wires them (PR #73 review): the build
// at each maxAccounts, the prediction before the wallet is asked, the count of the bytes the wallet
// returned before the swap authority signs, the send refused for its trace, the pair's simpler-route
// memory and what the engine learns from the wallet. The Worker serves swap #4's recorded quote and
// build; everything between the build and the send is stubbed to a route of chosen size per
// maxAccounts: its top-level instructions, its CPIs and its writable accounts.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSigner } from '@solana/kit';
import { TOO_MANY_STEPS, WALLET_STEPS_FULL, WALLET_STEPS_FULL_AT_SIMPLEST, WOULD_FAIL } from '../states';
import type { Token } from '../types';
import { createJupiterEngine } from './engine';
import { liveNetwork } from './network';
import { PROGRAM, USDC, recorded, workerBuild } from './testing';
import { lighthouseFor } from './trace';

/** A route as built at one maxAccounts: its top-level instructions, its CPIs (null: not reported) and its writable accounts. */
type Route = { topLevel: number; inner: number | null; writable: number };

const h = vi.hoisted(() => ({
  /** The maxAccounts of each build the Worker was asked for, in order. */
  builds: [] as number[],
  /** The route each maxAccounts builds. */
  routes: new Map<number, Route>(),
  /** maxAccounts the composition refuses as too many accounts (a size retry). */
  tooLarge: new Set<number>(),
  /** What the wallet adds: Lighthouse assertions, then other instructions. */
  wallet: { lighthouse: 0, other: 0 },
  /** What the first send answers. */
  send: null as unknown,
  signedByAuthority: 0,
  sends: 0,
}));
const current = () => h.routes.get(h.builds[h.builds.length - 1])!;
/** A legacy compiled message with `writable` writable accounts (one signer, none read-only) and no instruction: what `writableCountOf` reads. */
const message = (writable: number) => Uint8Array.from([1, 0, 0, writable, ...Array(32 * writable).fill(7), ...Array(32).fill(9), 0]);
const ixs = (n: number, programAddress = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4') => Array.from({ length: n }, () => ({ programAddress, accounts: [], data: new Uint8Array() }));

vi.mock('../fade/state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../fade/state')>()),
  readQuoteState: async (_rpc: unknown, _program: unknown, owner: string | null) => ({ at: Date.now(), owner, limits: { marginBps: 500n, protocolShareBps: 2_000n, minCost: 10_000n, maxCost: { tenth: 10n ** 12n, quarter: 10n ** 12n, half: 10n ** 12n, full: 10n ** 12n } }, closed: false, extra: [null] }),
}));
vi.mock('../fade/prepare', async (importOriginal) => {
  const real = await importOriginal<typeof import('../fade/prepare')>();
  const reads = () => ({ at: Date.now(), state: new Promise<never>(() => {}), blockhash: new Promise<never>(() => {}) });
  return {
    ...real,
    startReads: reads,
    freshReads: (r: unknown) => r,
    expectationsOf: () => ({}),
    prepareOpen: async () => {
      const maxAccounts = h.builds[h.builds.length - 1];
      if (h.tooLarge.has(maxAccounts)) return { ok: false, refusal: 'verifier', detail: 'too many accounts' };
      return {
        ok: true,
        composed: {},
        expected: { buyer: 'b', authority: { address: 'a', fundLamports: 0n, closes: [] } },
        input: {},
        plan: { ok: true, cost: 1n, odds: 10, shape: 'tenth' },
        entry: 'e',
        state: { buyerUsdc: 'u', buyerUsdcAmount: 10n ** 15n },
        attributed: true,
      };
    },
    composeChecked: async () => {
      const r = current();
      return { ok: true, composed: { version: 1, instructions: ixs(r.topLevel), messageBytes: message(r.writable), wire: new Uint8Array([1]) } };
    },
  };
});
vi.mock('../fade/results', async (importOriginal) => ({ ...(await importOriginal<typeof import('../fade/results')>()), planMoved: () => false }));
vi.mock('./jupiterCheck', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./jupiterCheck')>()),
  authoritySide: async () => ({ build: async () => ({ swap: {} }) }),
}));
vi.mock('./preflight', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./preflight')>()),
  preflight: async () => ({ ok: true, unitsConsumed: 200_000n, sweepLamports: 0n, loadedAccountsDataSize: null, innerInstructions: current().inner }),
}));
vi.mock('../verify', async (importOriginal) => {
  const real = await importOriginal<typeof import('../verify')>();
  return {
    ...real,
    verifyWalletFirst: async () => ({
      ok: true,
      checked: {
        wire: new Uint8Array([1]),
        messageBytes: new Uint8Array(),
        instructions: [...ixs(current().topLevel), ...ixs(h.wallet.lighthouse, real.LIGHTHOUSE_PROGRAM), ...ixs(h.wallet.other, 'ComputeBudget111111111111111111111111111111')],
        blockhash: '',
        signature: 'sig',
        networkFeeLamports: 10_000n,
      },
    }),
  };
});
vi.mock('../authority', () => ({
  signAsAuthority: async () => {
    h.signedByAuthority++;
    return new Uint8Array([1]);
  },
}));
vi.mock('./send', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./send')>()),
  sendFirst: async () => {
    h.sends++;
    return h.send;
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
const token = (mint: string, symbol: string): Token => ({ mint, symbol, name: symbol, decimals: 6, displayDecimals: 2, logo: null, usdPrice: 1, liquidityUsd: null, verified: true, eligible: true });
const r = JSON.parse(readFileSync(new URL('./fixtures/fork/jupiter-usdc-jup-raydium.json', import.meta.url), 'utf8')) as {
  quote: Record<string, unknown> & { inAmount: string; outAmount: string; otherAmountThreshold: string };
  build: { swapInstructionData: string };
};
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

/** A send the RPC's preflight refused for its trace, and one refused for another reason. */
const TRACE_FULL = { sent: false, code: 'send-would-fail', fadeError: null, solShort: false, failure: { at: 'lighthouse', index: 60, custom: null, error: 'MaxInstructionTraceLengthExceeded' } };
const OTHER_FAILURE = { sent: false, code: 'send-would-fail', fadeError: null, solShort: false, failure: { at: 'jupiter', index: 5, custom: null, error: 'ComputationalBudgetExceeded' } };

beforeEach(() => {
  h.builds.length = 0;
  h.routes.clear();
  h.tooLarge.clear();
  h.wallet = { lighthouse: 0, other: 0 };
  h.send = OTHER_FAILURE;
  h.signedByAuthority = 0;
  h.sends = 0;
  // swap #4's build, as recorded: it passes the price check against its own quote (enginePrice.test.ts)
  const body = recorded('build-usdc-jup-v1');
  const build = workerBuild({
    ...body,
    ...r.quote,
    swapInstruction: { ...(body.swapInstruction as object), data: r.build.swapInstructionData },
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL) => {
      const u = new URL(String(url));
      if (u.pathname === '/v1/quote') {
        const stage = u.searchParams.has('taker') ? 'build' : 'quote';
        return json({ paused: false, quote: { inputMint: USDC, outputMint: JUP, ...r.quote, priceImpactPct: '0.0001', routePlan: [] }, signToken: 't', signTokenStage: stage, signTokenExpiresAt: 9_999_999_999 });
      }
      if (u.pathname === '/v1/build') {
        h.builds.push(Number(u.searchParams.get('maxAccounts')));
        return json(build);
      }
      throw new Error(`unexpected fetch ${u}`);
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

/** An engine, its buyer, and a swap of USDC to JUP: the message it stops with, and how many times the wallet was asked. */
const setup = async () => {
  const e = createJupiterEngine(net);
  const owner = (await generateKeyPairSigner()).address;
  const signTransaction = vi.fn(async (w: Uint8Array) => w);
  const swap = async () => {
    const q = await e.quote(token(USDC, 'USDC'), token(JUP, 'JUP'), Number(r.quote.inAmount) / 1e6, owner);
    h.builds.length = 0;
    const request = { owner, quote: q, shape: 'tenth', defaultShape: 'tenth', defaultSource: 'compiled', signMessage: async () => {}, signTransaction, versions: [1] } as unknown as Parameters<typeof e.swap>[0];
    return e.swap(request, () => {}).then(
      () => 'sent',
      (err: unknown) => (err as { userMessage?: string }).userMessage ?? String(err),
    );
  };
  return { swap, signTransaction };
};

// Phantom's full mode on these routes: writable + 1 assertions. A route of 20 top-level, 20 CPIs and
// 20 writable predicts 20 + 20 + 21 + 2 = 63 (fits); 22 CPIs, 65 (over).
const FITS: Route = { topLevel: 20, inner: 20, writable: 20 };
const OVER: Route = { topLevel: 20, inner: 22, writable: 20 };
const phantom = (route: Route) => ({ lighthouse: lighthouseFor(route.writable), other: 0 });

describe('before the wallet is asked (fitTrace as the engine wires it)', () => {
  it('over at 40: built again at 30, which fits, and only that one is signed', async () => {
    h.routes.set(40, OVER).set(30, FITS);
    h.wallet = phantom(FITS);
    const { swap, signTransaction } = await setup();
    expect(await swap()).toBe(WOULD_FAIL);
    expect(h.builds).toEqual([40, 30]);
    expect(signTransaction).toHaveBeenCalledTimes(1);
    expect(h.signedByAuthority).toBe(1);
  });

  it('over at 40 and at 30: refused before the wallet is asked, two builds in all', async () => {
    h.routes.set(40, OVER).set(30, OVER);
    const { swap, signTransaction } = await setup();
    expect(await swap()).toBe(TOO_MANY_STEPS);
    expect(h.builds).toEqual([40, 30]);
    expect(signTransaction).not.toHaveBeenCalled();
  });

  it('after a size retry already went to 30: over there is refused, never a third build', async () => {
    h.tooLarge.add(40);
    h.routes.set(40, FITS).set(30, OVER);
    const { swap, signTransaction } = await setup();
    expect(await swap()).toBe(TOO_MANY_STEPS);
    expect(h.builds).toEqual([40, 30]);
    expect(signTransaction).not.toHaveBeenCalled();
  });
});

describe('after the wallet signed, before the swap authority does', () => {
  it('built at 40, the wallet’s checks fill the trace: T never signs, nothing is sent, a simpler route promised and kept', async () => {
    h.routes.set(40, FITS).set(30, FITS);
    // 6 more than Phantom's full mode: 20 + 20 + 27 = 67 signed
    h.wallet = { lighthouse: lighthouseFor(FITS.writable) + 6, other: 0 };
    const { swap, signTransaction } = await setup();
    expect(await swap()).toBe(WALLET_STEPS_FULL);
    expect(h.builds).toEqual([40]);
    expect(h.signedByAuthority).toBe(0);
    expect(h.sends).toBe(0);
    // the next swap of the pair starts at 30: the simpler route promised, which fits with what the
    // wallet was seen adding (15 + 15 + 16 + 6 + 2 = 54)
    h.routes.set(30, { topLevel: 15, inner: 15, writable: 15 });
    h.wallet = { lighthouse: lighthouseFor(15) + 6, other: 0 };
    expect(await swap()).toBe(WOULD_FAIL);
    expect(h.builds).toEqual([30]);
    expect(signTransaction).toHaveBeenCalledTimes(2);
  });

  it('built at 30 already: no simpler route promised, and the next swap of the same route is refused before the wallet is asked', async () => {
    h.tooLarge.add(40);
    h.routes.set(30, FITS);
    h.wallet = { lighthouse: lighthouseFor(FITS.writable) + 6, other: 0 };
    const { swap, signTransaction } = await setup();
    expect(await swap()).toBe(WALLET_STEPS_FULL_AT_SIMPLEST);
    expect(h.builds).toEqual([40, 30]);
    expect(h.signedByAuthority).toBe(0);
    // the same route again: what the wallet added is now predicted, so it is not asked a second time
    expect(await swap()).toBe(TOO_MANY_STEPS);
    expect(signTransaction).toHaveBeenCalledTimes(1);
  });

  it('a trace the RPC did not report: no count here, the send’s preflight refuses it in the words the engine picks', async () => {
    h.routes.set(40, { ...FITS, inner: null }).set(30, FITS);
    h.wallet = phantom(FITS);
    h.send = TRACE_FULL;
    const { swap } = await setup();
    expect(await swap()).toBe(WALLET_STEPS_FULL);
    expect(h.sends).toBe(1);
    // and the pair starts at 30 next
    h.send = OTHER_FAILURE;
    await swap();
    expect(h.builds).toEqual([30]);
  });
});

describe('what the engine learns from the wallet', () => {
  it('a wallet that adds no assertion: a route Phantom’s checks would fill is built at 40 for it, once seen', async () => {
    h.routes.set(40, OVER).set(30, FITS);
    const { swap, signTransaction } = await setup();
    // never seen: Phantom's full mode predicted, 40 over, built again at 30
    expect(await swap()).toBe(WOULD_FAIL);
    expect(h.builds).toEqual([40, 30]);
    // seen adding nothing: 20 + 22 + 0 + 2 = 44 at 40, which fits
    expect(await swap()).toBe(WOULD_FAIL);
    expect(h.builds).toEqual([40]);
    expect(signTransaction).toHaveBeenCalledTimes(2);
  });

  it('a send refused for its trace when the wallet added nothing: the route’s own length, never the wallet’s checks', async () => {
    h.routes.set(40, { ...FITS, inner: null }).set(30, FITS);
    h.send = TRACE_FULL;
    const { swap } = await setup();
    expect(await swap()).toBe(TOO_MANY_STEPS);
  });

  it('the trace still counts each wallet exactly after signing: one seen without assertions that adds them is refused, and seen again', async () => {
    const { swap, signTransaction } = await setup();
    // first seen adding nothing
    h.routes.set(40, FITS).set(30, FITS);
    expect(await swap()).toBe(WOULD_FAIL);
    // then a route Phantom's checks would fill: 20 + 22 + 0 + 2 = 44 predicted for this wallet, built at 40
    h.routes.set(40, OVER).set(30, OVER);
    // but now it adds assertions, two more than Phantom's full mode: 20 + 22 + 23 = 65, caught before T signs
    h.wallet = { lighthouse: lighthouseFor(OVER.writable) + 2, other: 0 };
    expect(await swap()).toBe(WALLET_STEPS_FULL);
    expect(h.builds).toEqual([40]);
    expect(h.signedByAuthority).toBe(1);
    // its next prediction counts them (20 + 22 + 21 + 2 + 2 = 67 at 30, the simpler route): refused before it is asked
    expect(await swap()).toBe(TOO_MANY_STEPS);
    expect(h.builds).toEqual([30]);
    expect(signTransaction).toHaveBeenCalledTimes(2);
  });
});
