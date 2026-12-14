// The token picker, a wallet connected: the tokens it holds first, by their value in USD (zero
// balances, flagged and unverified tokens left out of that section), then
// the popular ones; a search lists its held matches first; no wallet, the list as it was.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Balances, Token } from '../engine/types';
import { HELD_SHOWN, heldFirst, pickerSections } from './pickerOrder';
import { TokenSheet, heldValueText } from './TokenSheet';

const tok = (mint: string, symbol: string, o: Partial<Token> = {}): Token => ({ mint, symbol, name: symbol, decimals: 6, displayDecimals: 2, logo: null, usdPrice: 1, liquidityUsd: null, verified: true, eligible: true, ...o });
const USDC = tok('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'USDC');
const SOL = tok('So11111111111111111111111111111111111111112', 'SOL', { usdPrice: 200 });
const JUP = tok('JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', 'JUP', { usdPrice: 0.5 });
const BONK = tok('DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', 'BONK', { usdPrice: null });
const FOUND = tok('mSoLzYCxHdYgdzU16g5QSh3i5K3z3KxK7z9Hy7nG9xN', 'MSOL', { usdPrice: 250 });
const SCAM = tok('Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', 'SCAM', { eligible: false, unsupported: 'flagged' });
const AIRDROP = tok('7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU', 'FREE', { verified: false, usdPrice: null, eligible: false, unsupported: 'unverified' });
const POPULAR = [USDC, SOL, JUP, BONK, SCAM, AIRDROP];
const symbols = (l: Token[]) => l.map((t) => t.symbol);

describe('the picker’s order (ui/pickerOrder.ts)', () => {
  it('no wallet: the popular tokens as they came, nothing held', () => {
    expect(pickerSections(POPULAR, [], null)).toEqual({ held: [], rest: POPULAR });
  });

  it('a wallet: its tokens by value (priced first, then unpriced by symbol), found ones included, zero balances left out; then the rest', () => {
    const b: Balances = { [USDC.mint]: 50, [SOL.mint]: 1, [JUP.mint]: 0, [BONK.mint]: 1_000, [FOUND.mint]: 0.1 };
    const s = pickerSections(POPULAR, [FOUND, SOL], b);
    expect(symbols(s.held)).toEqual(['SOL', 'USDC', 'MSOL', 'BONK']);
    expect(symbols(s.rest)).toEqual(['JUP', 'SCAM', 'FREE']);
  });

  it('never lists a flagged or an unverified token among the held, priced or not', () => {
    const LURE = tok('9n4nbM75f5Ui33ZbPYXn59EwSgE8CGsHtAeTH5YFeJ9E', 'USDC', { verified: false, usdPrice: 250, eligible: false, unsupported: 'unverified' });
    const s = pickerSections(POPULAR, [LURE], { [SCAM.mint]: 1_000, [AIRDROP.mint]: 1_000, [LURE.mint]: 1_000 });
    expect(s.held).toEqual([]);
    expect(symbols(s.rest)).toEqual(symbols(POPULAR));
  });

  it('a search: the held matches first by value, then the others as they came', () => {
    expect(symbols(heldFirst([JUP, BONK, USDC, SOL], { [USDC.mint]: 5, [SOL.mint]: 1 }))).toEqual(['SOL', 'USDC', 'JUP', 'BONK']);
    expect(symbols(heldFirst([JUP, BONK], null))).toEqual(['JUP', 'BONK']);
  });

  it('a value as listed', () => {
    expect(heldValueText(1234.5)).toBe('≈ $1,234.50');
    expect(heldValueText(0.004)).toBe('< $0.01');
  });
});

describe('the picker (ui/TokenSheet.tsx)', () => {
  const sheet = (balances: Balances | null, held: Token[] = []) =>
    renderToStaticMarkup(<TokenSheet title="You pay" popular={POPULAR} popularError={false} selected={USDC.mint} balances={balances} balancesUpdating={false} held={held} onPick={() => {}} onClose={() => {}} />);

  it('no wallet: no section, the list unchanged', () => {
    const html = sheet(null);
    expect(html).not.toContain('Your tokens');
    expect(html).not.toContain('list-heading');
    expect(html.indexOf('USDC')).toBeLessThan(html.indexOf('>SOL'));
  });

  it('a wallet: "Your tokens" with each value, then "Popular"', () => {
    const html = sheet({ [SOL.mint]: 2, [USDC.mint]: 10 }, [FOUND]);
    expect(html.indexOf('Your tokens')).toBeLessThan(html.indexOf('>SOL'));
    expect(html.indexOf('>SOL')).toBeLessThan(html.indexOf('>USDC'));
    expect(html.indexOf('>USDC')).toBeLessThan(html.indexOf('Popular'));
    expect(html.indexOf('Popular')).toBeLessThan(html.indexOf('>JUP'));
    expect(html).toContain('<span class="row-value">≈ $400.00</span>');
    // the token selected keeps its tag in place of its value
    expect(html).not.toContain('≈ $10.00');
  });

  it(`lists ${HELD_SHOWN} held tokens, then "Show N more"`, () => {
    const many = Array.from({ length: HELD_SHOWN + 3 }, (_, i) => tok(`${'1'.repeat(31)}${String.fromCharCode(65 + i)}`, `T${i}`));
    const html = sheet(Object.fromEntries(many.map((t) => [t.mint, 1])), many);
    expect(html).toContain('Show 3 more');
    expect(html.match(/class="row-value"/g)).toHaveLength(HELD_SHOWN);
  });
});
