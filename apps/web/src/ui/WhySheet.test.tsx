// The "Why?" sheet (ui/WhySheet.tsx) for each reason a swap cannot go ahead, the token sheet's short
// reasons, and the simulated engine held to the live engine's rule: every side that is not USDC
// must carry the entry.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Why } from '../engine/fade/results';
import { createSimulatedEngine } from '../engine/simulated';
import { INITIAL_PAY, INITIAL_RECEIVE } from '../engine/jupiterTokens';
// @ts-expect-error the bundle check is plain JavaScript, without types
import { EM_DASH, UNBACKED_CLAIMS } from '../../scripts/check-bundle.mjs';
import { NO_ROOM_WHY, NO_ROUTE_WHY, NO_USDC_CONVERSION_WHY, PRICE_UNCHECKED_WHY, UNSUPPORTED_SHORT, WALLET_VERSION_WHY, WhySheet, unsupportedLine } from './WhySheet';
import { ENTRY_INFO, SOL_INFO } from './SwapScreen';

const text = (why: Why) =>
  renderToStaticMarkup(<WhySheet why={why} onClose={() => {}} />)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ');

describe('the "Why?" sheet', () => {
  it('says what Fade Swap cannot move, then the token’s own line, then that nothing left the wallet', () => {
    const t = text({ kind: 'unsupported', symbol: 'HOOK', side: 'receive', reason: 'transferHook' });
    expect(t).toContain('Why can’t I swap this?');
    expect(t).toContain('Fade Swap lets you swap any token it can move.');
    // no rule about Jupiter's check, a flag or liquidity any more (D18): those are said as risks, never refused
    expect(t).not.toMatch(/verified on Jupiter|flagged|250,000/);
    expect(t).toContain('HOOK runs its issuer’s own program on every transfer (a transfer hook).');
    expect(t.indexOf('HOOK runs')).toBeLessThan(t.indexOf('Nothing left your wallet.'));
  });

  it('names the technical impossibility the token meets', () => {
    expect(unsupportedLine('X', 'token2022')).toBe('X uses a Token-2022 feature Fade Swap doesn’t support yet.');
    expect(unsupportedLine('X', 'unknownExtension')).toBe('X uses a Token-2022 feature Fade Swap doesn’t support yet.');
    expect(unsupportedLine('X', 'transferHook')).toBe('X runs its issuer’s own program on every transfer (a transfer hook).');
    // a fee of any rate is swapped since 15 December 2026 (a warning above 5 %): only a fee whose setting in force cannot be told refuses
    expect(unsupportedLine('X', 'transferFee')).toBe('Fade Swap couldn’t read which transfer fee X charges right now, so it can’t price the swap. Try again in a moment.');
    expect(UNSUPPORTED_SHORT.transferFee).toBe('Its transfer fee can’t be read right now');
    expect(text({ kind: 'unsupported', symbol: 'X', side: 'pay', reason: 'transferFee' })).not.toMatch(/5%/);
    expect(unsupportedLine('X', 'nonTransferable')).toBe('X can’t be transferred, so it can’t be swapped.');
    expect(unsupportedLine('X', 'frozenByDefault')).toBe('X’s issuer freezes every new account until it approves it.');
    expect(unsupportedLine('X', 'paused')).toBe('X’s issuer has paused its transfers.');
    expect(unsupportedLine('X', null)).toBeNull();
    expect(Object.keys(UNSUPPORTED_SHORT).sort()).toEqual(['frozenByDefault', 'nonTransferable', 'paused', 'token2022', 'transferFee', 'transferHook', 'unknownExtension']);
  });

  it('explains no route, an unchecked price, a wallet that cannot sign the pair, and a full vault', () => {
    expect(text({ kind: 'noRoute' })).toContain(NO_ROUTE_WHY);
    expect(text({ kind: 'priceUnchecked' })).toContain(PRICE_UNCHECKED_WHY);
    expect(text({ kind: 'noUsdcConversion' })).toContain(NO_USDC_CONVERSION_WHY);
    expect(text({ kind: 'noRoom' })).toContain(NO_ROOM_WHY);
    // a wallet that signs no v1: a wallet that does (measured 13 December 2026) is the only way, never another amount or USDC
    expect(text({ kind: 'walletVersion' })).toContain(WALLET_VERSION_WHY);
    for (const s of [WALLET_VERSION_WHY, NO_USDC_CONVERSION_WHY]) {
      expect(s).toContain('Solflare and the Seeker wallet can, and so can Phantom on a computer.');
      expect(s).not.toMatch(/amount|USDC on one side/);
    }
  });

  // "Reward fee" labels the 1 % since the founders' decision of 9 December 2026; "swap fee" stays out
  it('holds every new line to the mainnet copy rules: no em dash, no claim the app cannot back, no swap fee', () => {
    const all = [NO_ROOM_WHY, NO_ROUTE_WHY, NO_USDC_CONVERSION_WHY, WALLET_VERSION_WHY, PRICE_UNCHECKED_WHY, ENTRY_INFO, SOL_INFO, ...Object.values(UNSUPPORTED_SHORT)];
    for (const s of all) {
      expect(s, s).not.toMatch(EM_DASH);
      expect(s, s).not.toMatch(UNBACKED_CLAIMS);
      expect(s, s).not.toMatch(/\bfees? (for|on) (the|your) (entry|reward)|swap fee/i);
    }
  });
});

describe('the simulated engine', () => {
  it('refuses only a token it cannot move, on any side that is not USDC, as the live engine does', async () => {
    const e = createSimulatedEngine();
    const hook = { ...INITIAL_RECEIVE, mint: 'HOOK', symbol: 'HOOK', usdPrice: 1, eligible: false, unsupported: 'transferHook' as const };
    await expect(e.quote(INITIAL_PAY, hook, 1)).rejects.toMatchObject({ userMessage: 'HOOK isn’t supported on Fade Swap.', why: { kind: 'unsupported', side: 'receive', reason: 'transferHook' } });
    await expect(e.quote(hook, { ...INITIAL_RECEIVE, usdPrice: 200 }, 1)).rejects.toMatchObject({ why: { kind: 'unsupported', side: 'pay' } });
  });

  it('quotes a token flagged by Jupiter, unverified or with little liquidity (D18)', async () => {
    // no network: Jupiter's quote fails, the simulation prices from the tokens' prices
    vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
    const e = createSimulatedEngine();
    for (const risky of [
      { ...INITIAL_RECEIVE, mint: 'THIN', symbol: 'THIN', usdPrice: 1, liquidityUsd: 1_000 },
      { ...INITIAL_RECEIVE, mint: 'NEW', symbol: 'NEW', usdPrice: 1, verified: false },
      { ...INITIAL_RECEIVE, mint: 'SUS', symbol: 'SUS', usdPrice: 1, flagged: true, verified: false, liquidityUsd: 10 },
    ]) {
      const q = await e.quote({ ...INITIAL_PAY, usdPrice: 1 }, risky, 10);
      expect(q, risky.symbol).not.toBeNull();
      expect(q!.refusal, risky.symbol).toBeNull();
    }
    vi.unstubAllGlobals();
  });
});
