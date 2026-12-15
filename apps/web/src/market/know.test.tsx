// "Know before you swap" (market/KnowCard.tsx) on the Worker's answer to recorded GeckoTerminal data
// (fixtures/market-context-bonk.json, checked against the Worker by apps/api test/coingecko.test.ts):
// the devnet stand-ins (display only), the answer read strictly, each state of the card (loading, ok,
// partial, off, key_rejected, error, none) and CoinGecko's attribution wherever its data shows.
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Token } from '../engine/types';
import { MarketUnavailable, parseCapabilitiesState, parseContext, type MarketContext } from './api';
import { CONCENTRATED_PCT, HoldersBar, KnowCardView, type KnowCardViewProps } from './KnowCard';
import { ATTRIBUTION_TEXT } from './Market';
import { devnetStandIns, marketMints, standInFor } from './standIn';
import type { ContextState } from './store';
import contextBonk from './fixtures/market-context-bonk.json';

const API = 'https://swap-api-devnet.fade.finance';
const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WSOL = 'So11111111111111111111111111111111111111112';
const DEVNET_USDC = '4Bhynkq8NVXwijur3SBuyZoDzAaMpqsD1XPdTY3kCxWQ';
const DSOL = '8H75FNsqWgpT6y6vEqKNbczy1awm7sSsZmhzYn7i6STV';

const bonk: Token = {
  mint: BONK,
  symbol: 'BONK',
  name: 'Bonk',
  decimals: 5,
  displayDecimals: 0,
  logo: '/tokens/bonk.webp',
  usdPrice: null,
  liquidityUsd: null,
  verified: true,
  eligible: true,
};

const context = contextBonk.body.context as MarketContext;
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const render = (state: ContextState, over: Partial<KnowCardViewProps> = {}) =>
  renderToStaticMarkup(<KnowCardView token={bonk} state={state} chart={null} standIn={null} movedPct={null} open onToggle={() => {}} {...over} />);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('devnet stand-ins: display only', () => {
  it('devnet USDC reads as Circle’s USDC and dSOL as wrapped SOL, in a devnet build only', () => {
    expect(devnetStandIns()).toEqual({ [DEVNET_USDC]: { mint: USDC, symbol: 'USDC' }, [DSOL]: { mint: WSOL, symbol: 'SOL' } });
    vi.stubEnv('VITE_FADE_NETWORK', 'devnet');
    expect(standInFor(DSOL)).toEqual({ mint: WSOL, symbol: 'SOL' });
    expect(standInFor(DEVNET_USDC)).toEqual({ mint: USDC, symbol: 'USDC' });
    expect(standInFor(BONK)).toEqual({ mint: BONK, symbol: null });
    expect(marketMints([DSOL, DEVNET_USDC, BONK])).toEqual([WSOL, USDC, BONK]);
    for (const network of ['mainnet', 'simulated']) {
      vi.stubEnv('VITE_FADE_NETWORK', network);
      expect(standInFor(DSOL)).toEqual({ mint: DSOL, symbol: null });
      expect(marketMints([DEVNET_USDC])).toEqual([DEVNET_USDC]);
    }
  });

  it('the stand-in is named on the card', () => {
    const html = render({ kind: 'ok', context, partial: false }, { standIn: 'SOL' });
    expect(text(html)).toContain('Mainnet SOL data');
    expect(text(render({ kind: 'ok', context, partial: false }))).not.toContain('Mainnet');
  });

  it('closed, the summary names the stand-in too: its numbers are never read as the devnet token’s', () => {
    const aside = render({ kind: 'ok', context, partial: false }, { standIn: 'SOL' });
    expect(text(aside.match(/<div class="kbys-head">[\s\S]*?<\/span><\/span><\/div>/)![0])).toMatch(/^Know before you swap Mainnet SOL · Liquidity \$/);
    const line = render({ kind: 'ok', context, partial: false }, { standIn: 'SOL', open: false, layout: 'inline' });
    expect(text(line.match(/<button[\s\S]*?<\/button>/)![0])).toBe('Know before you swap Mainnet SOL · $0.00000199 -4.18% 24 h');
  });

  it('the price hint never reads a stand-in: it is given the swap’s own mints (ui/SwapScreen.tsx)', async () => {
    const { readFileSync } = await import('node:fs');
    const screen = readFileSync(new URL('../ui/SwapScreen.tsx', import.meta.url), 'utf8');
    expect(screen).toMatch(/<PriceHint pay=\{p\.pay\.mint\} receive=\{p\.receive\.mint\}/);
    const market = readFileSync(new URL('./Market.tsx', import.meta.url), 'utf8');
    const hint = market.slice(market.indexOf('export const PriceHint'));
    expect(hint.slice(0, hint.indexOf('};'))).not.toMatch(/standIn|marketMints/);
  });
});

describe('the Worker’s answer, read strictly', () => {
  it('reads the recorded BONK card', () => {
    expect(parseContext(contextBonk.body)).toEqual(context);
    expect(context.top10Pct).toBe(40.36);
  });

  it('drops a number out of its range; nothing known is null; a body that is not one is unavailable', () => {
    const c = parseContext({ context: { priceUsd: -1, priceSource: 'aggregated', top10Pct: 140, score: -2, holders: 1.5, liquidityUsd: 10 } })!;
    expect(c).toMatchObject({ priceUsd: null, priceSource: null, top10Pct: null, score: null, holders: null, liquidityUsd: 10 });
    expect(parseContext({ context: null })).toBeNull();
    expect(parseContext({ context: {} })).toBeNull();
    expect(() => parseContext(null)).toThrow(MarketUnavailable);
  });

  it('the capabilities say why nothing is listed', () => {
    expect(parseCapabilitiesState({ features: ['prices', 'chart', 'context'], state: 'on' }).state).toBe('on');
    expect(parseCapabilitiesState({ features: [], state: 'key_rejected' }).state).toBe('key_rejected');
    expect(parseCapabilitiesState({ features: [] }).state).toBe('off');
    // an older Worker that lists no state
    expect([...parseCapabilitiesState({ features: ['prices'] }).features]).toEqual(['prices']);
  });
});

describe('the card’s states', () => {
  it('none: nothing at all (no market Worker, or it is unreachable)', () => {
    expect(render({ kind: 'none' })).toBe('');
  });

  it('loading: a skeleton, busy, no number and no attribution yet', () => {
    const html = render({ kind: 'loading' });
    expect(html).toContain('data-state="loading"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('kbys-shimmer');
    expect(text(html)).toContain('Know before you swap');
    expect(text(html)).not.toContain(ATTRIBUTION_TEXT);
    // the skeleton holds the loaded card's rows (the 24 h line, the score, the attribution's place): nothing below jumps
    for (const slot of ['kbys-shimmer-meta', 'kbys-shimmer-foot', 'kbys-attribution-slot']) expect(html).toContain(slot);
  });

  it('ok: price, 24 h change, market cap, liquidity, volume, holders, top 10, score, and the attribution', () => {
    const html = render({ kind: 'ok', context, partial: false });
    const t = text(html);
    expect(html).toContain('data-state="ok"');
    expect(t).toContain('$0.00000199');
    expect(t).toContain('-4.18% 24 h');
    expect(t).toContain('Market cap $175M');
    expect(t).toContain('Liquidity $1.3M');
    expect(t).toContain('24 h volume $174k');
    expect(t).toContain('Holders 1M');
    expect(t).toContain('Top 10 holders 40%');
    expect(t).toContain('GT score 54');
    expect(t).toContain('Liquidity $1.3M · Top 10 hold 40%');
    expect(t).toContain('Verified');
    expect(html).toContain(`>${ATTRIBUTION_TEXT}</a>`);
    expect(html).toContain('href="https://www.coingecko.com"');
    expect(t).not.toContain('On-chain price');
    expect(t).not.toContain('Concentrated');
  });

  it('partial: the unknown numbers as dashes, the on-chain price named, still attributed', () => {
    const partial: MarketContext = { ...context, priceSource: 'onchain', marketCapUsd: null, fdvUsd: null, holders: null, top10Pct: null, score: null };
    const html = render({ kind: 'ok', context: partial, partial: true });
    const t = text(html);
    expect(html).toContain('data-state="partial"');
    expect(t).toContain('Market cap -');
    expect(t).toContain('Holders -');
    expect(t).toContain('On-chain price');
    expect(t).not.toContain('Top 10 holders');
    expect(t).not.toContain('GT score');
    expect(t).toContain(ATTRIBUTION_TEXT);
  });

  it('off: the token’s address and Jupiter’s check only, no CoinGecko data and no attribution', () => {
    const html = render({ kind: 'off', reason: 'off' });
    const t = text(html);
    expect(html).toContain('data-state="off"');
    expect(t).toContain('Bonk · DezX…B263');
    expect(t).toContain('Verified on Jupiter. Check the address before you swap.');
    expect(t).not.toContain(ATTRIBUTION_TEXT);
    expect(t).not.toMatch(/\$|%/);
  });

  it('key_rejected: as off, and when market data comes back', () => {
    const html = render({ kind: 'off', reason: 'key_rejected' });
    expect(html).toContain('data-state="key_rejected"');
    expect(text(html)).toContain('Market data back at 00:00 UTC.');
    expect(text(html)).not.toContain(ATTRIBUTION_TEXT);
  });

  it('error: as off, without the 00:00 line', () => {
    const html = render({ kind: 'off', reason: 'error' });
    expect(html).toContain('data-state="error"');
    expect(text(html)).toContain('Check the address before you swap.');
    expect(text(html)).not.toContain('00:00');
    expect(text(html)).not.toContain(ATTRIBUTION_TEXT);
  });

  it('aside (from 1280 px): always open, whatever was asked', () => {
    const html = render({ kind: 'ok', context, partial: false }, { open: false });
    expect(html).toContain('kbys kbys-aside');
    expect(html).not.toMatch(/inert=""/);
    // nothing to open: a plain head, never a button that does nothing (by keyboard either)
    expect(html).not.toContain('<button');
    expect(html).not.toContain('aria-expanded');
    expect(html).not.toContain('kbys-chevron');
  });

  it('inline (under the swap button), closed by the buyer: one line, the price and its 24 h change, the body inert, CoinGecko still credited', () => {
    const html = render({ kind: 'ok', context, partial: false }, { open: false, layout: 'inline' });
    expect(html).toContain('kbys kbys-inline');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toMatch(/class="kbys-body"[^>]*inert=""/);
    expect(text(html.match(/<button[\s\S]*?<\/button>/)![0])).toBe('Know before you swap $0.00000199 -4.18% 24 h');
    // the attribution sits outside the part that closes
    expect(html.slice(html.lastIndexOf('</div>'))).toContain(`>${ATTRIBUTION_TEXT}</a>`);
  });

  it('inline, open: the price once, in the body; the line gives the summary instead', () => {
    const html = render({ kind: 'ok', context, partial: false }, { open: true, layout: 'inline' });
    expect(html).toContain('aria-expanded="true"');
    expect(html.match(/\$0\.00000199/g)).toHaveLength(1);
    expect(text(html.match(/<button[\s\S]*?<\/button>/)![0])).toBe('Know before you swap Liquidity $1.3M · Top 10 hold 40%');
  });

  it('inline, closed: the price once too; neither price nor change known, the summary', () => {
    const closed = render({ kind: 'ok', context, partial: false }, { open: false, layout: 'inline' });
    expect(closed.match(/\$0\.00000199/g)).toHaveLength(2); // the line, and the inert body (hidden, for its opening)
    const bare = render({ kind: 'ok', context: { ...context, priceUsd: null, change24hPct: null }, partial: true }, { open: false, layout: 'inline' });
    expect(text(bare.match(/<button[\s\S]*?<\/button>/)![0])).toBe('Know before you swap Liquidity $1.3M · Top 10 hold 40%');
  });

  it('under the swap button (phones, desktop below 1280 px): the card opens expanded, its chevron can close it', async () => {
    vi.stubEnv('VITE_FADE_NETWORK', 'devnet');
    const { KnowBeforeYouSwap } = await import('./KnowCard');
    // no matchMedia on the server: the inline layout, as under 1280 px
    const html = renderToStaticMarkup(<KnowBeforeYouSwap token={bonk} quoteKey={null} />);
    expect(html).toContain('kbys kbys-inline');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toMatch(/class="kbys-body open"/);
    expect(html).not.toMatch(/class="kbys-body[^"]*"[^>]*inert=""/);
  });

  it('inline, loading: the line holds its place with a shimmer, nothing else shows', () => {
    const html = render({ kind: 'loading' }, { open: false, layout: 'inline' });
    expect(text(html.match(/<button[\s\S]*?<\/button>/)![0])).toBe('Know before you swap');
    expect(html).toContain('kbys-shimmer-line');
    expect(html).toContain('kbys-attribution-slot');
  });

  it('the market moved since the quote: said from 0.5 %, either way', () => {
    expect(text(render({ kind: 'ok', context, partial: false }, { movedPct: 0.62 }))).toContain('Since your quote +0.62%');
    expect(text(render({ kind: 'ok', context, partial: false }, { movedPct: -1.5 }))).toContain('Since your quote -1.50%');
    expect(text(render({ kind: 'ok', context, partial: false }, { movedPct: 0.2 }))).not.toContain('Since your quote');
  });

  it('the top 10 bar turns amber with a note from 50 %', () => {
    expect(CONCENTRATED_PCT).toBe(50);
    expect(renderToStaticMarkup(<HoldersBar pct={49.9} />)).not.toContain('high');
    const high = renderToStaticMarkup(<HoldersBar pct={62} />);
    expect(high).toContain('kbys-holders high');
    expect(text(high)).toContain('Concentrated supply. Advice only.');
    expect(high).toContain('--pct:62%');
  });
});

describe('the store: the card goes through the capabilities', () => {
  const stub = (caps: () => Response, ctx: () => Response = () => new Response(JSON.stringify(contextBonk.body))) => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input);
      asked.push(url);
      return url.endsWith('/v1/market/capabilities') ? caps() : ctx();
    });
    return asked;
  };
  const caps = (body: unknown) => () => new Response(JSON.stringify(body));

  it('ok: one capabilities read, one card read, kept a minute', async () => {
    const asked = stub(caps({ features: ['prices', 'chart', 'context'], state: 'on' }));
    const { loadContext } = await import('./store');
    expect(await loadContext(API, BONK)).toEqual({ kind: 'ok', context, partial: false });
    expect(await loadContext(API, BONK)).toEqual({ kind: 'ok', context, partial: false });
    expect(asked).toEqual([`${API}/v1/market/capabilities`, `${API}/v1/market/context?mint=${BONK}`]);
  });

  it('partial when a number is unknown', async () => {
    stub(caps({ features: ['context'] }), () => new Response(JSON.stringify({ context: { ...context, holders: null } })));
    const { loadContext } = await import('./store');
    expect(await loadContext(API, BONK)).toMatchObject({ kind: 'ok', partial: true });
  });

  it('off and key_rejected: never asks for the card', async () => {
    const asked = stub(caps({ features: [], state: 'key_rejected' }));
    const { loadContext } = await import('./store');
    expect(await loadContext(API, BONK)).toEqual({ kind: 'off', reason: 'key_rejected' });
    expect(asked).toHaveLength(1);
    vi.resetModules();
    stub(caps({ features: ['prices'], state: 'on' }));
    expect(await (await import('./store')).loadContext(API, BONK)).toEqual({ kind: 'off', reason: 'off' });
  });

  it('error: the card read fails or the token is not listed', async () => {
    stub(caps({ features: ['context'] }), () => new Response('{"error":"market_unavailable"}', { status: 503, headers: { 'retry-after': '30' } }));
    const { loadContext } = await import('./store');
    expect(await loadContext(API, BONK)).toEqual({ kind: 'off', reason: 'error' });
    vi.resetModules();
    stub(caps({ features: ['context'] }), () => new Response('{"context":null}'));
    expect(await (await import('./store')).loadContext(API, BONK)).toEqual({ kind: 'off', reason: 'error' });
  });

  it('first paint: the skeleton while the Worker may serve the card, nothing without a Worker', async () => {
    const { useTokenContext } = await import('./store');
    const Probe = () => <>{useTokenContext(BONK).kind}</>;
    vi.stubEnv('VITE_FADE_NETWORK', 'devnet');
    expect(renderToStaticMarkup(<Probe />)).toBe('loading');
    vi.stubEnv('VITE_FADE_NETWORK', 'simulated');
    vi.stubEnv('VITE_MARKET_API_URL', '');
    expect(renderToStaticMarkup(<Probe />)).toBe('none');
  });

  it('none: the Worker unreachable, as every market element', async () => {
    stub(() => new Response('', { status: 503 }));
    const { loadContext } = await import('./store');
    expect(await loadContext(API, BONK)).toEqual({ kind: 'none' });
  });
});
