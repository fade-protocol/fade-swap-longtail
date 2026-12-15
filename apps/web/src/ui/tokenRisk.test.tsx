// A token's risks (founders, 15 December 2026, D18): derived from Jupiter's data alone, at the
// documented thresholds, never a refusal; the sheet's words, its data with and without market data,
// its actions and its accessibility; the picker's and the swap screen's tags; once per token per
// session.
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Token } from '../engine/types';
import type { MarketContext } from '../market/api';
import type { ExtensionSummary } from '../engine/token2022';
import { memoryStorage } from '../testStorage';
// @ts-expect-error the bundle check is plain JavaScript, without types
import { EM_DASH, UNBACKED_CLAIMS } from '../../scripts/check-bundle.mjs';
import { toToken } from '../engine/jupiterTokens';
import { RiskSheet } from './RiskSheet';
import { TokenSheet } from './TokenSheet';
import {
  CONCENTRATED_TOP10_PCT,
  FEW_HOLDERS,
  HIGH_FEE_BPS,
  LOW_LIQUIDITY_USD,
  LOW_SCORE,
  asksFirst,
  markRiskSeen,
  riskData,
  riskLine,
  riskSeen,
  riskTag,
  riskTitle,
  tokenRisks,
  type RiskKind,
} from './tokenRisk';

const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const MINT = '9n4nbM75f5Ui33ZbPYXn59EwSgE8CGsHtAeTH5YFeJ9E';
const tok = (o: Partial<Token> = {}): Token => ({ mint: MINT, symbol: 'NEW', name: 'New Token', decimals: 6, displayDecimals: 2, logo: null, usdPrice: 1, liquidityUsd: 5_000_000, verified: true, eligible: true, ...o });
const ext = (o: Partial<ExtensionSummary> = {}): ExtensionSummary => ({ names: [], hookProgram: null, transferFeeBps: 0, transferFeeNextBps: null, paused: false, defaultFrozen: false, permanentDelegate: false, uiMultiplier: 1, refusal: null, ...o });
const market = (o: Partial<MarketContext> = {}): MarketContext => ({ priceUsd: 1, priceSource: 'onchain', change24hPct: 0, marketCapUsd: null, fdvUsd: null, liquidityUsd: 40_000, volume24hUsd: 12_000, holders: 312, top10Pct: 71.2, score: 22, ...o });

describe('the risks of a token (ui/tokenRisk.ts)', () => {
  it('none for a verified, liquid token, nor for the network’s USDC whatever it says', () => {
    expect(tokenRisks(tok(), USDC_MINT)).toEqual([]);
    expect(tokenRisks(tok({ mint: USDC_MINT, verified: false, liquidityUsd: null, flagged: true }), USDC_MINT)).toEqual([]);
  });

  it('flagged, unverified, low liquidity, high fee, issuer control, strongest first', () => {
    const all = tok({ flagged: true, verified: false, liquidityUsd: 10, extensions: ext({ transferFeeBps: 800, permanentDelegate: true }) });
    expect(tokenRisks(all, USDC_MINT)).toEqual(['flagged', 'unverified', 'lowLiquidity', 'highFee', 'issuerControl']);
  });

  it('the thresholds: liquidity under 250,000 USD (known only), a fee above 5 % in force or scheduled', () => {
    expect(LOW_LIQUIDITY_USD).toBe(250_000);
    expect(HIGH_FEE_BPS).toBe(500);
    expect(tokenRisks(tok({ liquidityUsd: 249_999 }), USDC_MINT)).toEqual(['lowLiquidity']);
    expect(tokenRisks(tok({ liquidityUsd: 250_000 }), USDC_MINT)).toEqual([]);
    // an unknown liquidity is not said to be low (a pinned placeholder before the list answers)
    expect(tokenRisks(tok({ liquidityUsd: null }), USDC_MINT)).toEqual([]);
    expect(tokenRisks(tok({ extensions: ext({ transferFeeBps: 500 }) }), USDC_MINT)).toEqual([]);
    expect(tokenRisks(tok({ extensions: ext({ transferFeeBps: 501 }) }), USDC_MINT)).toEqual(['highFee']);
    expect(tokenRisks(tok({ extensions: ext({ transferFeeBps: 100, transferFeeNextBps: 1_200 }) }), USDC_MINT)).toEqual(['highFee']);
  });

  it('asks first for every risk but the issuer’s control, which keeps its own quiet tag', () => {
    for (const k of ['flagged', 'unverified', 'lowLiquidity', 'highFee'] as RiskKind[]) expect(asksFirst([k]), k).toBe(true);
    expect(asksFirst(['issuerControl'])).toBe(false);
    expect(asksFirst([])).toBe(false);
  });

  it('tags the strongest of flagged, unverified and low liquidity; a high fee has its own tag', () => {
    expect(riskTag(['flagged', 'unverified'])).toEqual({ text: 'Flagged', tone: 'high' });
    expect(riskTag(['unverified', 'lowLiquidity'])).toEqual({ text: 'Not verified', tone: 'warn' });
    expect(riskTag(['lowLiquidity'])).toEqual({ text: 'Low liquidity', tone: 'warn' });
    expect(riskTag(['highFee', 'issuerControl'])).toBeNull();
  });

  it('says each risk in plain words, with the fact behind it', () => {
    const t = tok({ symbol: 'THIN', liquidityUsd: 12_345.6, extensions: ext({ transferFeeBps: 800 }) });
    expect(riskLine('flagged', t)).toEqual({ title: 'Flagged by Jupiter', text: 'Jupiter’s token checks mark THIN as suspicious. Compare its address below with the one its project publishes.' });
    expect(riskLine('unverified', t).text).toBe('Anyone can create a token with any name and logo. Check that the address below is the one THIN’s project publishes.');
    // the figure is the Liquidity row's alone, so the sheet never shows two (one from Jupiter, one from the market)
    expect(riskLine('lowLiquidity', t)).toEqual({ title: 'Low liquidity', text: 'Under $250k of liquidity, a small swap can move THIN’s price. Check the price impact before you swap.' });
    expect(riskLine('lowLiquidity', t, 3.456).text).toContain('On this swap, the price impact is 3.46%.');
    expect(riskLine('lowLiquidity', t, 0.001).text).toContain('under 0.01%');
    expect(riskLine('highFee', t)).toEqual({ title: 'High transfer fee: 8%', text: 'THIN charges a fee on every transfer, set by its issuer, not by Fade.' });
    expect(riskLine('highFee', tok({ symbol: 'X', extensions: ext({ transferFeeBps: 100, transferFeeNextBps: 1_200 }) })).title).toBe('Transfer fee: 12% soon');
    expect(riskLine('issuerControl', t).text).toBe('THIN’s issuer can move or burn THIN in any wallet.');
    expect(riskTitle('THIN')).toBe('Before you swap THIN');
  });

  it('holds its words to the copy rules: no em dash, no claim the app cannot back, nothing alarming about Fade', () => {
    const t = tok({ liquidityUsd: 1_000, extensions: ext({ transferFeeBps: 800, transferFeeNextBps: 1_200 }) });
    const all = (['flagged', 'unverified', 'lowLiquidity', 'highFee', 'issuerControl'] as RiskKind[]).flatMap((k) => Object.values(riskLine(k, t)));
    for (const s of all) {
      expect(s, s).not.toMatch(EM_DASH);
      expect(s, s).not.toMatch(UNBACKED_CLAIMS);
      expect(s, s).not.toMatch(/\b(scam|danger|lose|losing|gamble|bet|jackpot|casino|unsafe|Fade Swap (is|can)|Fade (is|can))\b/i);
    }
  });
});

describe('Jupiter’s list as the simulation reads it (engine/jupiterTokens.ts `toToken`)', () => {
  it('lists a flagged, unverified, thin token as one the swap can carry, its flag and audit kept for the sheet', () => {
    const t = toToken({ id: MINT, symbol: 'SUS', decimals: 6, isVerified: false, liquidity: 10, holderCount: 12, audit: { isSus: true, topHoldersPercentage: 80, mintAuthorityDisabled: true } })!;
    expect(t).toMatchObject({ eligible: true, unsupported: null, flagged: true, verified: false, liquidityUsd: 10 });
    expect(t.audit).toEqual({ mintAuthorityDisabled: true, freezeAuthorityDisabled: false, topHoldersPct: 80, holders: 12 });
    expect(tokenRisks(t, USDC_MINT)).toEqual(['flagged', 'unverified', 'lowLiquidity']);
    expect(toToken({ id: MINT, symbol: 'X', decimals: 6 })!.audit).toBeNull();
  });
});

describe('the data behind the risks', () => {
  it('from Jupiter alone when market data is off: liquidity, holders, top holders, mint and freeze authority', () => {
    const t = tok({ liquidityUsd: 40_000, audit: { mintAuthorityDisabled: false, freezeAuthorityDisabled: true, topHoldersPct: 55, holders: 900 } });
    expect(riskData(t, null)).toEqual([
      { label: 'Liquidity', value: '$40k', warn: true },
      { label: 'Holders', value: '900', warn: true },
      { label: 'Top 10 holders hold', value: '55.0%', warn: true },
      { label: 'More can be minted', value: 'Yes, by its issuer' },
      { label: 'Accounts can be frozen', value: 'No' },
    ]);
  });

  it('an authority kept by the issuer is amber only on a token not verified or flagged (USDC keeps both)', () => {
    const audit = { mintAuthorityDisabled: false, freezeAuthorityDisabled: false, topHoldersPct: null, holders: null };
    const amber = (t: Token) => riskData(t, null).filter((r) => r.label.startsWith('More') || r.label.startsWith('Accounts')).map((r) => !!r.warn);
    expect(amber(tok({ liquidityUsd: null, audit }))).toEqual([false, false]);
    expect(amber(tok({ liquidityUsd: null, audit, verified: false }))).toEqual([true, true]);
    expect(amber(tok({ liquidityUsd: null, audit, flagged: true }))).toEqual([true, true]);
    expect(amber(tok({ liquidityUsd: null, verified: false, audit: { ...audit, mintAuthorityDisabled: true, freezeAuthorityDisabled: true } }))).toEqual([false, false]);
  });

  it('Jupiter’s audit with no flag nor holders’ share (only isSus) leaves the authorities unknown', () => {
    expect(toToken({ id: MINT, symbol: 'X', decimals: 6, audit: { isSus: true } })!.audit).toBeNull();
    expect(toToken({ id: MINT, symbol: 'X', decimals: 6, audit: { topHoldersPercentage: 24 } })!.audit).toEqual({ mintAuthorityDisabled: false, freezeAuthorityDisabled: false, topHoldersPct: 24, holders: null });
  });

  it('empty without data', () => {
    expect(riskData(tok({ liquidityUsd: null }), null)).toEqual([]);
  });

  it('CoinGecko’s and GeckoTerminal’s numbers first when served, with the thresholds that turn a row amber', () => {
    expect(CONCENTRATED_TOP10_PCT).toBe(50);
    expect(FEW_HOLDERS).toBe(1_000);
    expect(LOW_SCORE).toBe(30);
    const rows = riskData(tok({ liquidityUsd: 90_000, audit: { mintAuthorityDisabled: true, freezeAuthorityDisabled: true, topHoldersPct: 20, holders: 50_000 } }), market());
    expect(rows).toEqual([
      { label: 'Liquidity', value: '$40k', warn: true },
      { label: '24h volume', value: '$12k' },
      { label: 'Holders', value: '312', warn: true },
      { label: 'Top 10 holders hold', value: '71.2%', warn: true },
      { label: 'GeckoTerminal score', value: '22 of 100', warn: true },
      { label: 'On CoinGecko', value: 'Not listed' },
      { label: 'More can be minted', value: 'No' },
      { label: 'Accounts can be frozen', value: 'No' },
    ]);
    const listed = riskData(tok(), market({ priceSource: 'aggregated', score: 80, top10Pct: 10, holders: 2_000_000, liquidityUsd: 3_000_000 }));
    expect(listed.find((r) => r.label === 'On CoinGecko')?.value).toBe('Listed');
    expect(listed.filter((r) => r.warn)).toEqual([]);
  });
});

describe('once per token per session', () => {
  beforeEach(() => vi.stubGlobal('sessionStorage', memoryStorage()));
  afterEach(() => vi.unstubAllGlobals());

  it('remembers a token the buyer went on with, in this session only', () => {
    expect(riskSeen(MINT)).toBe(false);
    markRiskSeen(MINT);
    markRiskSeen(MINT);
    expect(riskSeen(MINT)).toBe(true);
    expect(riskSeen(USDC_MINT)).toBe(false);
    expect(JSON.parse(sessionStorage.getItem('swapback.riskSeen')!)).toEqual([MINT]);
  });

  it('works without storage: the sheet then opens on each pick', () => {
    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    });
    expect(() => markRiskSeen(MINT)).not.toThrow();
    expect(riskSeen(MINT)).toBe(false);
  });
});

describe('the risk sheet (ui/RiskSheet.tsx)', () => {
  const sheet = (t: Token) =>
    renderToStaticMarkup(<RiskSheet token={t} risks={tokenRisks(t, USDC_MINT)} onContinue={() => {}} onPickAnother={() => {}} onClose={() => {}} />);
  const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ');

  it('a modal dialog named for the token, described by its risks, with the full address to copy and two actions', () => {
    const html = sheet(tok({ symbol: 'SUS', flagged: true, verified: false, liquidityUsd: 3_000 }));
    expect(html).toMatch(/role="dialog" aria-modal="true" aria-labelledby="[^"]+" aria-describedby="[^"]+"/);
    expect(html).toContain('class="sheet risk-sheet high"');
    expect(text(html)).toContain('Before you swap SUS');
    expect(html).toContain(`<span class="risk-address" translate="no">${MINT}</span>`);
    expect(html).toContain('aria-label="Copy SUS’s address"');
    const t = text(html);
    expect(t).toContain('Flagged by Jupiter.');
    expect(t).toContain('Not verified on Jupiter.');
    expect(t).toContain('Low liquidity. Under $250k');
    expect(t.indexOf('Flagged by Jupiter')).toBeLessThan(t.indexOf('Not verified'));
    expect(html).toContain('<li class="risk-line high">');
    expect(html).toMatch(/<button type="button" class="main-button">Continue with SUS<\/button><button type="button" class="secondary-button">Pick another token<\/button>/);
    // with no market Worker in this build, Jupiter's data only, and no CoinGecko attribution
    expect(t).toContain('Liquidity $3k');
    expect(html).not.toContain('market-attribution');
  });

  it('not flagged: no red frame', () => {
    expect(sheet(tok({ verified: false }))).toContain('class="sheet risk-sheet"');
  });
});

describe('the picker’s tags', () => {
  const sheet = (popular: Token[]) =>
    renderToStaticMarkup(<TokenSheet title="You receive" popular={popular} popularError={false} selected={USDC_MINT} usdcMint={USDC_MINT} balances={null} balancesUpdating={false} onPick={() => {}} onClose={() => {}} />);
  const usdc = tok({ mint: USDC_MINT, symbol: 'USDC' });

  it('a small risk tag, never “Not supported”, for a flagged, unverified or thin token: each a row to pick', () => {
    const html = sheet([usdc, tok({ mint: 'A1', symbol: 'SUS', flagged: true }), tok({ mint: 'A2', symbol: 'NEW', verified: false }), tok({ mint: 'A3', symbol: 'THIN', liquidityUsd: 1_000 })]);
    expect(html).not.toContain('Not supported');
    expect(html).not.toContain('row unsupported');
    expect(html).toContain('<span class="row-tag risk-tag high">Flagged</span>');
    expect(html).toContain('<span class="row-tag risk-tag warn">Not verified</span>');
    expect(html).toContain('<span class="row-tag risk-tag warn">Low liquidity</span>');
  });

  it('“Not supported” with its reason only for a token the swap cannot move', () => {
    const html = sheet([usdc, tok({ mint: 'B1', symbol: 'HOOK', eligible: false, unsupported: 'transferHook' })]);
    expect(html).toContain('<span class="row-tag warn">Not supported</span>');
    expect(html).toContain('Runs a transfer hook');
  });
});
