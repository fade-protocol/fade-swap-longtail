// The engine's "the price moved" check (M6, B4 and F5), driven through createJupiterEngine's swap:
// the Worker serves swap #4's recorded quote (fixtures/fork/jupiter-usdc-jup-raydium.json), then a
// build carrying swap #4's instruction data, as recorded or edited. The Fade state the quote reads
// is stubbed, and the route's authority side stops the swap right after the price check: what is
// tested is only which builds reach it. The minimum shown is the quote's own less
// MIN_OUT_TOLERANCE_BPS (jupiterCheck.ts): builds within it go ahead, one unit beyond is refused.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSigner } from '@solana/kit';
import { PRICE_MOVED } from '../states';
import type { Token } from '../types';
import { createJupiterEngine } from './engine';
import { MIN_OUT_TOLERANCE_BPS, belowShownMinimum, minOutOf, readJupiterSwap, shownMinimumOf } from './jupiterCheck';
import { liveNetwork } from './network';
import { PROGRAM, USDC, recorded, workerBuild } from './testing';

/** What the swap throws once its build passed the price check. */
const PAST_PRICE_CHECK = 'past the price check';

vi.mock('../fade/state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../fade/state')>()),
  readQuoteState: async (_rpc: unknown, _program: unknown, owner: string | null) => ({ at: Date.now(), owner, limits: {}, closed: false, extra: [null] }),
}));
vi.mock('./jupiterCheck', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./jupiterCheck')>()),
  authoritySide: async () => {
    throw new Error(PAST_PRICE_CHECK);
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

type Recorded = { quote: { inAmount: string; outAmount: string; otherAmountThreshold: string; slippageBps: number }; build: { swapInstructionData: string } };
const r = JSON.parse(readFileSync(new URL('./fixtures/fork/jupiter-usdc-jup-raydium.json', import.meta.url), 'utf8')) as Recorded;
const SWAP4 = () => Uint8Array.from(atob(r.build.swapInstructionData), (c) => c.charCodeAt(0));

/** Swap #4's instruction data with its quoted amount and slippage replaced. */
const edited = (quotedOut: bigint, slippageBps: number) => {
  const d = SWAP4();
  const at = readJupiterSwap(d)!.layout === 'route_v2' ? 8 : 9;
  const view = new DataView(d.buffer);
  view.setBigUint64(at + 8, quotedOut, true);
  view.setUint16(at + 16, slippageBps, true);
  return d;
};

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

type QuoteBody = Recorded['quote'];

/** The Worker: a quote (swap #4's by default; quote-stage token, then build-stage with the taker), and a v1 build carrying `data`. */
const worker = (data: Uint8Array, shown: QuoteBody = r.quote) => {
  const quote = { inputMint: USDC, outputMint: JUP, ...shown, priceImpactPct: '0.0001', routePlan: [] };
  const body = recorded('build-usdc-jup-v1');
  const jup = readJupiterSwap(data)!;
  const build = workerBuild({
    ...body,
    ...shown,
    outAmount: String(jup.quotedOut),
    otherAmountThreshold: String(jup.minOut),
    swapInstruction: { ...(body.swapInstruction as object), data: btoa(String.fromCharCode(...data)) },
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL) => {
      const u = new URL(String(url));
      if (u.pathname === '/v1/quote') return json({ paused: false, quote, signToken: 't', signTokenStage: u.searchParams.has('taker') ? 'build' : 'quote', signTokenExpiresAt: 9_999_999_999 });
      if (u.pathname === '/v1/build') return json(build);
      throw new Error(`unexpected fetch ${u}`);
    }),
  );
};

const usdcToken = token(USDC, 'USDC');
const jupToken = token(JUP, 'JUP');
type Engine = ReturnType<typeof createJupiterEngine>;
const swapWith = (e: Engine, owner: string, q: NonNullable<Awaited<ReturnType<Engine['quote']>>>) => {
  const request = { owner, quote: q, shape: 'x26', defaultShape: 'x26', defaultSource: 'compiled', signMessage: async () => {}, signTransaction: async (w: Uint8Array) => w, versions: [1] } as unknown as Parameters<Engine['swap']>[0];
  return e.swap(request, () => {}).then(
    () => 'sent',
    (err: unknown) => (err as Error).message,
  );
};

/** `shown` quoted on screen (swap #4's by default), then swapped against `data`: the message it stops with. */
const swapAgainst = async (data: Uint8Array, shown: QuoteBody = r.quote) => {
  worker(data, shown);
  const e = createJupiterEngine(net);
  const owner = (await generateKeyPairSigner()).address;
  const q = await e.quote(usdcToken, jupToken, Number(shown.inAmount) / 1e6, owner);
  expect(q!.minOut).toBe(Number(shownMinimumOf(BigInt(shown.otherAmountThreshold))) / 1e6);
  return swapWith(e, owner, q!);
};

afterEach(() => vi.unstubAllGlobals());

const THRESHOLD = BigInt(r.quote.otherAmountThreshold);
const SHOWN = shownMinimumOf(THRESHOLD);
/** Swap #4's instruction with a quoted amount whose minimum out at 50 bp is exactly `minOut`. */
const guaranteeing = (minOut: bigint) => {
  // minOutOf rounds up: the least quoted amount whose minimum is `minOut`
  let quoted = (minOut * 10_000n) / 9_950n - 2n;
  while (minOutOf(quoted, 50) < minOut) quoted++;
  const d = edited(quoted, 50);
  expect(readJupiterSwap(d)!.minOut).toBe(minOut);
  return d;
};

describe('the engine refuses as "the price moved" exactly when the build guarantees less than the minimum shown', () => {
  it('shows as its minimum the quote’s own less MIN_OUT_TOLERANCE_BPS, rounded up', async () => {
    expect(MIN_OUT_TOLERANCE_BPS).toBe(10);
    expect(SHOWN).toBe(698_381_086n);
    expect(SHOWN * 10_000n).toBeGreaterThanOrEqual(THRESHOLD * 9_990n);
    expect((SHOWN - 1n) * 10_000n).toBeLessThan(THRESHOLD * 9_990n);
  });

  it('swap #4 as recorded, quote and build identical: past the price check', async () => {
    expect(await swapAgainst(SWAP4())).toBe(PAST_PRICE_CHECK);
  });

  it('a build quoting one unit less at the same slippage, within the margin: past the price check', async () => {
    expect(readJupiterSwap(edited(BigInt(r.quote.outAmount) - 1n, 50))!.minOut).toBe(699_080_165n);
    expect(await swapAgainst(edited(BigInt(r.quote.outAmount) - 1n, 50))).toBe(PAST_PRICE_CHECK);
  });

  it('a build guaranteeing exactly the minimum shown: past the price check', async () => {
    expect(await swapAgainst(guaranteeing(SHOWN))).toBe(PAST_PRICE_CHECK);
  });

  it('a build guaranteeing one unit less than the minimum shown: the price moved', async () => {
    expect(await swapAgainst(guaranteeing(SHOWN - 1n))).toBe(PRICE_MOVED);
  });

  it('a build quoting less at a tighter slippage that still guarantees the minimum shown: past the price check', async () => {
    const tighter = edited(700_000_000n, 10);
    expect(readJupiterSwap(tighter)!.quotedOut).toBeLessThan(BigInt(r.quote.outAmount));
    expect(readJupiterSwap(tighter)!.minOut).toBeGreaterThanOrEqual(BigInt(r.quote.otherAmountThreshold));
    expect(await swapAgainst(tighter)).toBe(PAST_PRICE_CHECK);
  });
});

describe('USDC to SOL on mainnet, 9 December 2026: builds a few seconds after the quote, under its own minimum', () => {
  type Case = { name: string; quote: { inAmount: string; outAmount: string; otherAmountThreshold: string }; build: { quotedOut: string; slippageBps: number; minOut: string } };
  const { cases } = JSON.parse(readFileSync(new URL('./fixtures/price-moved-2026-12-09.json', import.meta.url), 'utf8')) as { cases: Case[] };

  it.each(cases.map((c) => [c.name, c] as const))('%s: once refused as the price moved, now past the price check', async (_, c) => {
    const data = edited(BigInt(c.build.quotedOut), c.build.slippageBps);
    expect(readJupiterSwap(data)!.minOut).toBe(BigInt(c.build.minOut));
    // the quote's own minimum: what the screen showed and held builds to before
    expect(belowShownMinimum({ minOut: BigInt(c.build.minOut) }, BigInt(c.quote.otherAmountThreshold))).toBe(true);
    expect(await swapAgainst(data, { ...r.quote, ...c.quote })).toBe(PAST_PRICE_CHECK);
  });
});

describe('beyond the margin: refused, and the screen’s next quote shows the new minimum, which that build then meets', () => {
  it('no build below the minimum shown is accepted silently; the quote taken again shows the moved price', async () => {
    // the price fell 0.2 %: the build guarantees well under the minimum shown
    const moved = guaranteeing(THRESHOLD - (THRESHOLD * 20n) / 10_000n);
    worker(moved);
    const e = createJupiterEngine(net);
    const owner = (await generateKeyPairSigner()).address;
    const first = (await e.quote(usdcToken, jupToken, 150, owner))!;
    expect(await swapWith(e, owner, first)).toBe(PRICE_MOVED);
    // App.tsx quotes again after every swap attempt: the Worker now quotes the moved price
    const jup = readJupiterSwap(moved)!;
    worker(moved, { ...r.quote, outAmount: String(jup.quotedOut), otherAmountThreshold: String(jup.minOut) });
    const again = (await e.quote(usdcToken, jupToken, 150, owner))!;
    expect(again.minOut).toBeLessThan(first.minOut);
    expect(again.minOut).toBe(Number(shownMinimumOf(jup.minOut)) / 1e6);
    expect(await swapWith(e, owner, again)).toBe(PAST_PRICE_CHECK);
    // and the quote first shown still refuses it: its promise is never lowered behind the screen
    expect(await swapWith(e, owner, first)).toBe(PRICE_MOVED);
  });
});
