// The "Why?" sheet (ui/WhySheet.tsx) for each reason a swap cannot go ahead, the token sheet's short
// reasons, and the simulated engine held to the live engine's rule: every side that is not USDC
// must carry the entry.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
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
  it('lists the four token rules, then the token’s own line, then that nothing left the wallet', () => {
    const t = text({ kind: 'unsupported', symbol: 'THIN', side: 'receive', reason: 'illiquid', liquidityUsd: 12_345.6 });
    expect(t).toContain('Why can’t I swap this?');
    expect(t).toContain('Every swap on Fade Swap carries a Fade reward entry, so each token you swap, other than USDC, must be:');
    for (const rule of ['verified on Jupiter;', 'not flagged as suspicious;', 'backed by at least 250,000 USD of liquidity;', 'a standard Solana token (Token-2022 isn’t supported yet).']) expect(t).toContain(rule);
    expect(t).toContain('THIN has about 12,346 USD of liquidity, under the 250,000 USD minimum.');
    expect(t.indexOf('THIN has about')).toBeLessThan(t.indexOf('Nothing left your wallet.'));
  });

  it('names the rule the token fails', () => {
    expect(unsupportedLine('X', 'token2022', null)).toBe('X uses the Token-2022 standard.');
    expect(unsupportedLine('X', 'flagged', null)).toBe('Jupiter flags X as suspicious.');
    expect(unsupportedLine('X', 'unverified', null)).toBe('X isn’t verified on Jupiter.');
    expect(unsupportedLine('X', 'illiquid', null)).toBe('X has less than the 250,000 USD minimum of liquidity.');
    expect(unsupportedLine('X', null, null)).toBeNull();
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
  it('refuses a token that cannot carry an entry on any side that is not USDC, as the live engine does', async () => {
    const e = createSimulatedEngine();
    const thin = { ...INITIAL_RECEIVE, mint: 'THIN', symbol: 'THIN', usdPrice: 1, eligible: false, unsupported: 'illiquid' as const, liquidityUsd: 1_000 };
    await expect(e.quote(INITIAL_PAY, thin, 1)).rejects.toMatchObject({ userMessage: 'THIN isn’t supported on Fade Swap.', why: { kind: 'unsupported', side: 'receive', reason: 'illiquid' } });
    await expect(e.quote(thin, { ...INITIAL_RECEIVE, usdPrice: 200 }, 1)).rejects.toMatchObject({ why: { kind: 'unsupported', side: 'pay' } });
  });
});
