// The token picker, a wallet connected: the tokens it holds first, by their value in USD (zero
// balances, flagged and unverified tokens left out of that section), then
// the popular ones; a search lists its held matches first; no wallet, the list as it was.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Balances, Token } from '../engine/types';
import { HELD_SHOWN, copiesSymbol, heldFirst, pickerSections } from './pickerOrder';
import { TokenSheet, heldValueText } from './TokenSheet';
import { pickerAmount } from '../format';

const tok = (mint: string, symbol: string, o: Partial<Token> = {}): Token => ({ mint, symbol, name: symbol, decimals: 6, displayDecimals: 2, logo: null, usdPrice: 1, liquidityUsd: null, verified: true, eligible: true, ...o });
const USDC = tok('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'USDC');
const SOL = tok('So11111111111111111111111111111111111111112', 'SOL', { usdPrice: 200 });
const JUP = tok('JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', 'JUP', { usdPrice: 0.5 });
const BONK = tok('DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', 'BONK', { usdPrice: null });
const FOUND = tok('mSoLzYCxHdYgdzU16g5QSh3i5K3z3KxK7z9Hy7nG9xN', 'MSOL', { usdPrice: 250 });
const SCAM = tok('Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', 'SCAM', { flagged: true });
const AIRDROP = tok('7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU', 'FREE', { verified: false, usdPrice: null });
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
    const LURE = tok('9n4nbM75f5Ui33ZbPYXn59EwSgE8CGsHtAeTH5YFeJ9E', 'USDC', { verified: false, usdPrice: 250 });
    const s = pickerSections(POPULAR, [LURE], { [SCAM.mint]: 1_000, [AIRDROP.mint]: 1_000, [LURE.mint]: 1_000 });
    expect(s.held).toEqual([]);
    expect(symbols(s.rest)).toEqual(symbols(POPULAR));
  });

  it('a search: the held matches first by value, then the others as they came', () => {
    expect(symbols(heldFirst([JUP, BONK, USDC, SOL], { [USDC.mint]: 5, [SOL.mint]: 1 }))).toEqual(['SOL', 'USDC', 'JUP', 'BONK']);
    expect(symbols(heldFirst([JUP, BONK], null))).toEqual(['JUP', 'BONK']);
  });

  it('a search never raises a held token not verified or flagged: an airdropped "USDC" worth more stays below the real one', () => {
    const FAKE = tok('9n4nbM75f5Ui33ZbPYXn59EwSgE8CGsHtAeTH5YFeJ9E', 'USDC', { verified: false, usdPrice: 1 });
    const b: Balances = { [FAKE.mint]: 50_000, [USDC.mint]: 40, [SCAM.mint]: 1_000 };
    // Jupiter's order puts the copy first: the real one, held, rises above it; the copy and the flagged keep their place
    expect(heldFirst([FAKE, SCAM, USDC], b).map((t) => t.mint)).toEqual([USDC.mint, FAKE.mint, SCAM.mint]);
  });

  it('a token not verified, or flagged, that takes a verified token’s symbol is a copy; the verified one and other symbols are not', () => {
    const FAKE = tok('9n4nbM75f5Ui33ZbPYXn59EwSgE8CGsHtAeTH5YFeJ9E', 'usdc', { verified: false });
    expect(copiesSymbol(FAKE, [USDC, SOL])).toBe(true);
    expect(copiesSymbol({ ...FAKE, verified: true, flagged: true }, [USDC])).toBe(true);
    expect(copiesSymbol(USDC, [USDC, FAKE])).toBe(false);
    expect(copiesSymbol(AIRDROP, POPULAR)).toBe(false);
    expect(copiesSymbol(FAKE, [FAKE])).toBe(false);
  });

  it('a value as listed', () => {
    expect(heldValueText(1234.5)).toBe('$1,234.50');
    expect(heldValueText(0.004)).toBe('< $0.01');
  });

  it('an amount held as listed: compact when big, never "0" when small, no trailing zero', () => {
    expect(pickerAmount(5.94091234, 4)).toBe('5.9409');
    expect(pickerAmount(330.39, 2)).toBe('330.39');
    expect(pickerAmount(10, 2)).toBe('10');
    expect(pickerAmount(1_234.5678, 4)).toBe('1,234.57');
    expect(pickerAmount(12_345.67, 2)).toBe('12,346');
    expect(pickerAmount(4_200_000, 0)).toBe('4.2M');
    expect(pickerAmount(1_500_000_000, 0)).toBe('1.5B');
    expect(pickerAmount(0.00012345, 8)).toBe('0.000123');
    expect(pickerAmount(0.0000001, 8)).toBe('<0.000001');
    expect(pickerAmount(0.004, 2)).toBe('<0.01');
    expect(pickerAmount(0.3, 0)).toBe('<1');
  });
});

describe('the picker (ui/TokenSheet.tsx)', () => {
  const sheet = (balances: Balances | null, held: Token[] = []) =>
    renderToStaticMarkup(<TokenSheet title="You pay" popular={POPULAR} popularError={false} selected={USDC.mint} usdcMint={USDC.mint} balances={balances} balancesUpdating={false} held={held} onPick={() => {}} onClose={() => {}} />);

  it('no wallet: no section, the list unchanged', () => {
    const html = sheet(null);
    expect(html).not.toContain('Your tokens');
    expect(html).not.toContain('list-heading');
    expect(html.indexOf('USDC')).toBeLessThan(html.indexOf('>SOL'));
  });

  it('a wallet: "Your tokens" with each amount and value on the right, then "Popular"', () => {
    const html = sheet({ [SOL.mint]: 2, [USDC.mint]: 10 }, [FOUND]);
    expect(html.indexOf('Your tokens')).toBeLessThan(html.indexOf('>SOL'));
    expect(html.indexOf('>SOL')).toBeLessThan(html.indexOf('>USDC'));
    expect(html.indexOf('>USDC')).toBeLessThan(html.indexOf('Popular'));
    expect(html.indexOf('Popular')).toBeLessThan(html.indexOf('>JUP'));
    expect(html).toContain('<span class="row-held"><span class="held">2</span><span class="row-value">$400.00</span></span>');
    // the token selected keeps its amount and value, said selected by its border and to a screen reader
    expect(html).toContain('<span class="row-held"><span class="held">10</span><span class="row-value">$10.00</span><span class="sr-only">Selected</span></span>');
    expect(html).not.toContain('<span class="row-tag">Selected</span>');
    // the amount is on the right only, no longer in the line under the name
    expect(html).not.toMatch(/row-sub[^>]*>[^<]*· 2(\.00)?</);
  });

  it('a held token without a price: its amount, no value line', () => {
    const html = sheet({ [BONK.mint]: 4_200_000 });
    expect(html).toContain('<span class="row-held"><span class="held">4.2M</span></span>');
  });

  it('a held token flagged: its amount, its value, its risk tag below (D18)', () => {
    const html = sheet({ [SCAM.mint]: 12 });
    expect(html).toContain('<span class="row-held"><span class="held">12</span><span class="row-value">$12.00</span><span class="row-tag risk-tag high">Flagged</span></span>');
  });

  it('a search for "USDC": an airdropped copy, held for more, lists below the real one, its address in amber', () => {
    const FAKE = tok('9n4nbM75f5Ui33ZbPYXn59EwSgE8CGsHtAeTH5YFeJ9E', 'USDC', { verified: false, usdPrice: 1 });
    const html = renderToStaticMarkup(
      <TokenSheet title="You receive" popular={[USDC, FAKE]} popularError={false} selected={SOL.mint} usdcMint={USDC.mint} balances={{ [FAKE.mint]: 50_000, [USDC.mint]: 40 }} balancesUpdating={false} onPick={() => {}} onClose={() => {}} />,
    );
    // no search typed: the copy is not among "Your tokens"; its row says its address in amber, the real one's plain
    expect(html.indexOf('EPjF…Dt1v')).toBeLessThan(html.indexOf('9n4n…eJ9E'));
    expect(html).toContain('<span class="row-mint warn" title="Not the verified USDC: check its address">9n4n…eJ9E</span>');
    expect(html).not.toContain('row-mint warn" title="Not the verified USDC: check its address">EPjF');
  });

  it('a held token the swap cannot move: its amount, "Not supported" in place of its value', () => {
    const hook = { ...SCAM, flagged: false, eligible: false, unsupported: 'transferHook' as const };
    const html = renderToStaticMarkup(<TokenSheet title="You pay" popular={[USDC, hook]} popularError={false} selected={USDC.mint} usdcMint={USDC.mint} balances={{ [hook.mint]: 12 }} balancesUpdating={false} onPick={() => {}} onClose={() => {}} />);
    expect(html).toContain('<span class="row-held"><span class="held">12</span><span class="row-tag warn">Not supported</span></span>');
  });

  it('a non-held token keeps its tag; the balances being read again dim the column', () => {
    const none = sheet({ [SOL.mint]: 2 });
    expect(none).toContain('<span class="row-tag">Selected</span>');
    const updating = renderToStaticMarkup(
      <TokenSheet title="You pay" popular={POPULAR} popularError={false} selected={USDC.mint} usdcMint={USDC.mint} balances={{ [SOL.mint]: 2 }} balancesUpdating held={[]} onPick={() => {}} onClose={() => {}} />,
    );
    expect(updating).toContain('<span class="row-held updating" aria-busy="true" title="Updating">');
  });

  it(`lists ${HELD_SHOWN} held tokens, then "Show N more"`, () => {
    const many = Array.from({ length: HELD_SHOWN + 3 }, (_, i) => tok(`${'1'.repeat(31)}${String.fromCharCode(65 + i)}`, `T${i}`));
    const html = sheet(Object.fromEntries(many.map((t) => [t.mint, 1])), many);
    expect(html).toContain('Show 3 more');
    expect(html.match(/class="row-value"/g)).toHaveLength(HELD_SHOWN);
  });
});
