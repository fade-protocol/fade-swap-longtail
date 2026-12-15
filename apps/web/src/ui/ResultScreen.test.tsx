// The result screen's receipt: the share and odds the swap carries, never one not known yet
// (founder, 9 December 2026: it read "100% back" while the result was checked, the swap using another).
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Quote, SwapResult, Token } from '../engine/types';
import { POINTS_LINK, POINTS_PENDING, REWARD_CHANCE, RESULT_WAIT, ResultScreen, chanceText, pointsPageUrl } from './ResultScreen';
import { shareLine } from './ShareCardSheet';

const tok = (mint: string, symbol: string): Token => ({ mint, symbol, name: symbol, decimals: 6, displayDecimals: 2, logo: null, usdPrice: 1, liquidityUsd: null, verified: true, eligible: true });
const quote = {
  pay: tok('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'USDC'),
  receive: tok('So11111111111111111111111111111111111111112', 'SOL'),
  inAmount: 100,
  outAmount: 0.5,
  usd: 100,
} as unknown as Quote;

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const row = (html: string) => text(html).match(new RegExp(`${REWARD_CHANCE} (.*?) Reward `))?.[1]?.trim() ?? null;

describe('the result screen', () => {
  it('reads "Reward chance", with the share and odds the swap was sent with while its result is checked', () => {
    const html = renderToStaticMarkup(<ResultScreen quote={quote} shape="quarter" odds={25.8} result={null} onDone={() => {}} />);
    expect(row(html)).toBe('25% back, 1 in 25.8');
    expect(text(html)).not.toContain('Your share');
    expect(text(html)).toContain('Checking your reward chance…');
    expect(text(html)).toContain(RESULT_WAIT);
  });

  it('shows a placeholder, never a share, while none is known', () => {
    const html = renderToStaticMarkup(<ResultScreen quote={quote} shape={null} odds={null} result={null} onDone={() => {}} />);
    expect(text(html)).toContain(`${REWARD_CHANCE} Reward `);
    expect(html).toContain('class="skeleton-bar" aria-label="Not known yet"');
    expect(text(html)).not.toMatch(/% back/);
  });

  it('reads the result’s own share and odds once it is in, and the wait line goes', () => {
    const result = { id: 'e', quote, shape: 'tenth', odds: 10.4, costUsdc: 1, points: null, proofUrl: null, resolved: true, rewarded: false, returned: false, rewardUsdc: 0 } as unknown as SwapResult;
    const html = renderToStaticMarkup(<ResultScreen quote={quote} shape="quarter" odds={25.8} result={result} onDone={() => {}} />);
    expect(row(html)).toBe('10% back, 1 in 10.4');
    expect(text(html)).not.toContain(RESULT_WAIT);
  });

  it('words the chance from a share and its odds, or nothing', () => {
    expect(chanceText('full', 103.1)).toBe('100% back, 1 in 103.1');
    expect(chanceText('half', 52)).toBe('50% back, 1 in 52');
    expect([chanceText(null, 10.4), chanceText('tenth', null)]).toEqual([null, null]);
  });

  it("shows the entry's protocol share as points, pending until Fade's index counts them, with a link to the wallet's Points page", () => {
    const result = { id: 'e', quote, shape: 'tenth', odds: 10.4, costUsdc: 1, points: { value: '2.00', pending: true }, proofUrl: null, resolved: true, rewarded: false, returned: false, rewardUsdc: 0 } as unknown as SwapResult;
    const html = renderToStaticMarkup(<ResultScreen quote={quote} shape="tenth" odds={10.4} result={result} owner="Own3r" onDone={() => {}} />);
    // the count starts at 0.00 (it runs in an effect); the figure, its state and the link are there
    expect(text(html)).toMatch(/\+0\.00 points · pending/);
    expect(html).toContain(`href="${pointsPageUrl('Own3r')}"`);
    expect(text(html)).toContain(POINTS_LINK);
    expect(text(html)).toContain('Points only');
    expect(POINTS_PENDING).toBe('pending');
  });

  it('shows no points for an entry returned, nor for one the index counts none', () => {
    const returned = { id: 'e', quote, shape: 'tenth', odds: 10.4, costUsdc: 1, points: null, proofUrl: null, resolved: true, rewarded: false, returned: true, rewardUsdc: 0 } as unknown as SwapResult;
    const html = renderToStaticMarkup(<ResultScreen quote={quote} shape="tenth" odds={10.4} result={returned} owner="Own3r" onDone={() => {}} />);
    expect(text(html)).not.toMatch(/points/i);
    const none = { ...returned, returned: false };
    expect(text(renderToStaticMarkup(<ResultScreen quote={quote} shape="tenth" odds={10.4} result={none} owner="Own3r" onDone={() => {}} />))).toContain('No reward');
  });

  it("links the Fade app's Points page on this build's network", () => {
    expect(pointsPageUrl('Own3r')).toBe('https://devnet.app.fade.finance/points/Own3r');
    expect(pointsPageUrl(null)).toBe('https://devnet.app.fade.finance/points');
  });

  it("posts the index's figure, never a figure of its own", () => {
    expect(shareLine({ rewardUsdc: 0, points: '1240.50' })).toBe('My swap earned 1,240.50 points on Fade Swap.');
    expect(shareLine({ rewardUsdc: 2.5, points: '2.00' })).toBe('My swap was rewarded: 2.50 USDC on Fade Swap.');
  });
});
