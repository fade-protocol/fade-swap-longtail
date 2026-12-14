// A wallet's declared transaction versions are a hint (docs/spikes/2026-12-12-wallet-v1.md: Solflare
// declares legacy and 0 and signs v1; Phantom declares the same and fails with "Unexpected error").
// The live engine asks every wallet with signTransaction to sign its v1 swap (M4: "v0 never fits",
// docs/m4-measurements.md); one that did not declare v1 and fails to sign is told NO_V1, never its
// raw error, and never "try another amount". Only a wallet without signTransaction is refused before
// any call, and at connect (App.tsx, `needsV1`).
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSigner } from '@solana/kit';
import { NO_V1, SIGN_ONLY, WALLET_DECLINED, WALLET_FAILED, noticeOf, signRefusal, walletVersionRefusal, PREPARE_FAILED } from '../states';
import type { Token } from '../types';
import { createJupiterEngine } from './engine';
import { liveNetwork } from './network';
import { PROGRAM, USDC } from './testing';
import { createSimulatedEngine } from '../simulated';
import { createUnavailableEngine } from '../live';

vi.mock('../fade/state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../fade/state')>()),
  readQuoteState: async (_rpc: unknown, _program: unknown, owner: string | null) => ({ at: Date.now(), owner, limits: {}, closed: false, extra: [null] }),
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
const r = JSON.parse(readFileSync(new URL('./fixtures/fork/jupiter-usdc-jup-raydium.json', import.meta.url), 'utf8')) as { quote: Record<string, unknown> & { inAmount: string } };
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

afterEach(() => vi.unstubAllGlobals());

describe('a wallet that does not declare v1', () => {
  it('is no longer refused before the build: the swap goes on to the Worker, its build asked in v1', async () => {
    const calls: string[] = [];
    const versionsAsked: (string | null)[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        const u = new URL(String(url));
        calls.push(u.pathname);
        if (u.pathname === '/v1/quote') {
          const stage = u.searchParams.has('taker') ? 'build' : 'quote';
          return json({ paused: false, quote: { inputMint: USDC, outputMint: JUP, ...r.quote, priceImpactPct: '0.0001', routePlan: [] }, signToken: 't', signTokenStage: stage, signTokenExpiresAt: 9_999_999_999 });
        }
        if (u.pathname === '/v1/build') versionsAsked.push(u.searchParams.get('transactionVersion'));
        throw new Error(`stop at ${u.pathname}`);
      }),
    );
    const e = createJupiterEngine(net);
    const owner = (await generateKeyPairSigner()).address;
    const q = await e.quote(token(USDC, 'USDC'), token(JUP, 'JUP'), Number(r.quote.inAmount) / 1e6, owner);
    calls.length = 0;
    const signTransaction = vi.fn(async (w: Uint8Array) => w);
    for (const versions of [['legacy', 0], [0], ['legacy']] as const) {
      const request = { owner, quote: q, shape: 'x26', defaultShape: 'x26', defaultSource: 'compiled', signMessage: async () => {}, signTransaction, versions } as unknown as Parameters<typeof e.swap>[0];
      const err = await e.swap(request, () => {}).then(
        () => null,
        (x: unknown) => x as { userMessage?: string; why?: { kind: string } | null },
      );
      // stopped by this test's Worker, not by what the wallet declares
      expect(err?.userMessage).not.toBe(NO_V1);
      expect(err?.why ?? null).toBeNull();
    }
    expect(calls).toContain('/v1/build');
    expect(versionsAsked).toEqual(['1', '1', '1']);
    expect(signTransaction).not.toHaveBeenCalled();
  });

  it('that fails to sign is told NO_V1 for any error but the buyer’s own no; a wallet that declared v1 keeps its own words', () => {
    for (const versions of [['legacy', 0], [0]] as const) {
      // Phantom 26.46's answer to a v1 transaction, and the test wallet's
      for (const e of [new Error('Unexpected error'), new Error('This wallet does not sign version 1 transactions.'), { code: -32603, message: 'Internal error' }, 'boom']) {
        const refused = signRefusal(e, versions);
        expect(refused.userMessage).toBe(NO_V1);
        expect(noticeOf(refused, PREPARE_FAILED)).toMatchObject({ kind: 'refused', message: NO_V1, why: { kind: 'walletVersion' } });
      }
      expect(signRefusal({ code: 4001, message: 'User rejected the request.' }, versions).userMessage).toBe(WALLET_DECLINED);
      // Mobile Wallet Adapter's "not signed" (-3) on the cause, as its Wallet Standard wrapper rethrows it
      expect(signRefusal(new Error('Not signed', { cause: { code: -3 } }), versions).userMessage).toBe(WALLET_DECLINED);
      expect(signRefusal({ code: -3, message: 'Not signed' }, versions).userMessage).toBe(WALLET_DECLINED);
      // its other protocol errors (-2, invalid payloads: a wallet that cannot read v1) stay NO_V1
      expect(signRefusal(new Error('Invalid payloads', { cause: { code: -2 } }), versions).userMessage).toBe(NO_V1);
    }
    expect(signRefusal(new Error('Unexpected error'), ['legacy', 0, 1]).userMessage).toBe(WALLET_FAILED);
    expect(signRefusal(new Error('Unexpected error'), ['legacy', 0, 1]).why).toBeNull();
  });

  it('connects: only a wallet that declares no version at all (no signTransaction) is refused, as sign-only', () => {
    expect(walletVersionRefusal(['legacy', 0, 1])).toBeNull();
    expect(walletVersionRefusal([1])).toBeNull();
    expect(walletVersionRefusal(['legacy', 0])).toBeNull();
    expect(walletVersionRefusal([0])).toBeNull();
    expect(walletVersionRefusal([])?.userMessage).toBe(SIGN_ONLY);
  });

  it('is the live engine’s rule only: the simulation and the unconfigured stub sign what the wallet declares', () => {
    expect(createJupiterEngine(net).needsV1).toBe(true);
    expect(createSimulatedEngine().needsV1).toBeFalsy();
    expect(createUnavailableEngine().needsV1).toBeFalsy();
  });
});
