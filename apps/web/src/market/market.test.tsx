// The page's market elements (docs/architecture.md §15) on the Worker's answers to recorded
// CoinGecko data (fixtures/, checked against the Worker by apps/api test/coingecko.test.ts): the
// answers read strictly, the price hint's threshold, and the copy as the buyer reads it.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MarketUnavailable, fetchCapabilities, fetchChart, fetchMarket, parseCapabilities, parseMarket, type MarketPoint } from './api';
import { PRICE_HINT_THRESHOLD_PCT, priceCheck } from './hint';
import { Attribution, PickerChange, PriceHintView, changeLabel, usdPrice } from './Market';
import prices from './fixtures/market-prices.json';
import chartJup from './fixtures/market-chart-jup.json';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOL = 'So11111111111111111111111111111111111111112';
const JUP = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const UNLISTED = '321eh8it77bybx3eE5usWnpao99dhNKbgkkFxSh638fo';
const API = 'https://swap.fade.finance';
const NOW = 1796396000;

const answering = (status: number, body: unknown, headers: Record<string, string> = {}) => {
  const asked: string[] = [];
  const f = (async (input: RequestInfo | URL) => {
    asked.push(String(input));
    return new Response(JSON.stringify(body), { status, headers });
  }) as typeof fetch;
  return { f, asked };
};

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

describe('the Worker’s answers', () => {
  it('reads each mint asked from /v1/market/prices, its own Worker only', async () => {
    const { f, asked } = answering(200, prices.body);
    const m = await fetchMarket(API, [USDC, SOL, JUP, UNLISTED], f);
    expect(asked).toEqual([`${API}${prices.path}`]);
    expect(m[SOL]).toEqual({ usd: 64.87, change24hPct: -1.9593675799932955, marketCapUsd: 38332800163.01747, updatedAt: 1796395997 });
    expect(m[UNLISTED]).toBeNull();
  });

  it('drops what it did not ask for and a point without a price', () => {
    const m = parseMarket({ market: { [USDC]: { usd: -1 }, [JUP]: { usd: 1, change24hPct: 'x' }, [SOL]: { usd: 2 } } }, [USDC, JUP]);
    expect(m).toEqual({ [USDC]: null, [JUP]: { usd: 1, change24hPct: null, marketCapUsd: null, updatedAt: null } });
  });

  it('reads the capabilities from /v1/market/capabilities, the features it knows only', async () => {
    const { f, asked } = answering(200, { features: ['prices', 'chart'] });
    expect([...(await fetchCapabilities(API, f))]).toEqual(['prices', 'chart']);
    expect(asked).toEqual([`${API}/v1/market/capabilities`]);
    expect([...parseCapabilities({ features: [] })]).toEqual([]);
    expect([...parseCapabilities({ features: ['chart', 'news', 7] })]).toEqual(['chart']);
    for (const bad of [null, {}, { features: 'prices' }, []]) expect(() => parseCapabilities(bad)).toThrow(MarketUnavailable);
    await expect(fetchCapabilities(API, answering(503, { error: 'market_unavailable' }, { 'retry-after': '60' }).f)).rejects.toEqual(new MarketUnavailable(60));
  });

  it('reads a chart', async () => {
    const { f } = answering(200, chartJup.body);
    const c = await fetchChart(API, JUP, f);
    expect(c!.points).toHaveLength(48);
    expect(c!.toMs).toBeGreaterThan(c!.fromMs);
  });

  it('market_unavailable, any failure and a malformed answer: MarketUnavailable, with the Retry-After it got', async () => {
    const off = answering(503, { error: 'market_unavailable' }, { 'retry-after': '30' });
    await expect(fetchMarket(API, [USDC], off.f)).rejects.toEqual(new MarketUnavailable(30));
    await expect(fetchMarket(API, [USDC], answering(503, { error: 'market_unavailable' }).f)).rejects.toBeInstanceOf(MarketUnavailable);
    await expect(fetchMarket(API, [USDC], answering(200, { prices: {} }).f)).rejects.toBeInstanceOf(MarketUnavailable);
    const down = (async () => {
      throw new TypeError('offline');
    }) as typeof fetch;
    await expect(fetchChart(API, JUP, down)).rejects.toBeInstanceOf(MarketUnavailable);
  });
});

describe('the price hint', () => {
  const market = prices.body.market as Record<string, MarketPoint | null>;
  const usdc = market[USDC]!;
  const sol = market[SOL]!;
  // 100 USDC at CoinGecko's prices
  const fair = (100 * usdc.usd) / sol.usd;

  it('is quiet within the threshold, either way', () => {
    for (const k of [1, 0.99, 1.02, 0.975]) expect(priceCheck(100, fair * k, usdc, sol, NOW)!.off).toBe(false);
    expect(priceCheck(100, fair, usdc, sol, NOW)!.gapPct).toBeCloseTo(0, 10);
  });

  it(`speaks from ${PRICE_HINT_THRESHOLD_PCT} % below or above the market`, () => {
    const low = priceCheck(100, fair * 0.96, usdc, sol, NOW)!;
    expect(low.off).toBe(true);
    expect(low.gapPct).toBeCloseTo(-4, 6);
    expect(priceCheck(100, fair * 1.05, usdc, sol, NOW)!.off).toBe(true);
  });

  it('flags from exactly 3 %, not from 2.9 %', () => {
    expect(PRICE_HINT_THRESHOLD_PCT).toBe(3);
    for (const k of [0.971, 1.029, 0.9901, 1.0299]) expect(priceCheck(100, fair * k, usdc, sol, NOW)!.off).toBe(false);
    // 3 % itself is flagged; (1.03 - 1) * 100 is 3 to the nearest double, so this also pins the threshold
    for (const k of [0.97, 1.03]) {
      const c = priceCheck(1, k, { ...usdc, usd: 1.2345678 }, { ...usdc, usd: 1.2345678 }, NOW)!;
      expect(Math.abs(c.gapPct)).toBeCloseTo(3, 12);
      expect(c.off).toBe(true);
    }
  });

  it('does not compare with a market price too coarse to hold its own 3 %', () => {
    const tiny = (usd: number): MarketPoint => ({ usd, change24hPct: null, marketCapUsd: null, updatedAt: NOW });
    // a token worth 1.24e-7 that CoinGecko rounds to 1.2e-7: a fair quote would read 3.3 % above
    expect(priceCheck(100, (100 * usdc.usd) / 1.24e-7, usdc, tiny(1.2e-7), NOW)).toBeNull();
    expect(priceCheck(100, 1, tiny(1.2e-7), usdc, NOW)).toBeNull();
    // with the digits CoinGecko gives at full precision, it does
    expect(priceCheck(100, (100 * usdc.usd) / 1.24e-7, usdc, tiny(1.2400417e-7), NOW)!.off).toBe(false);
    expect(priceCheck(100, (100 * usdc.usd) / 1.3e-7, usdc, tiny(1.2400417e-7), NOW)!.off).toBe(true);
    // BONK as recorded, 1.99e-6: rounding moves it at most 0.25 %, still compared
    expect(priceCheck(100, (100 * usdc.usd) / 1.99e-6, usdc, tiny(1.99e-6), NOW)!.off).toBe(false);
  });

  it('says nothing without both prices, or with a stale one', () => {
    expect(priceCheck(100, 1, usdc, null, NOW)).toBeNull();
    expect(priceCheck(100, 1, undefined, sol, NOW)).toBeNull();
    expect(priceCheck(0, 1, usdc, sol, NOW)).toBeNull();
    expect(priceCheck(100, fair * 0.5, usdc, sol, sol.updatedAt! + 16 * 60)).toBeNull();
  });

  it('reads as an advisory, with no em dash', () => {
    const below = text(renderToStaticMarkup(<PriceHintView check={{ gapPct: -4.2, off: true }} />));
    expect(below).toBe("Price looks off vs market: you receive 4.2% less than CoinGecko's market price. Check the amount before you swap.");
    const above = text(renderToStaticMarkup(<PriceHintView check={{ gapPct: 5, off: true }} />));
    expect(above).toMatch(/^Price looks off vs market: this quote is 5\.0% above/);
    expect(renderToStaticMarkup(<PriceHintView check={{ gapPct: -2, off: false }} />)).toBe('');
    expect(renderToStaticMarkup(<PriceHintView check={null} />)).toBe('');
    for (const s of [below, above]) expect(s).not.toMatch(/—/);
    // a gap, never a price: the card is the screen's one place for the token's price
    for (const s of [below, above]) expect(s).not.toMatch(/\$/);
  });
});

describe('the token picker’s 24 h change', () => {
  const p = (change24hPct: number | null): MarketPoint => ({ usd: 1.2345, change24hPct, marketCapUsd: null, updatedAt: null });

  it('follows a separator only when there is a change to show', () => {
    expect(text(renderToStaticMarkup(<PickerChange point={p(-4.18)} />))).toBe('· -4.18%');
    for (const point of [p(null), null, undefined]) expect(renderToStaticMarkup(<PickerChange point={point} />)).toBe('');
  });
});

describe('the attribution and the formats', () => {
  it('credits CoinGecko with the hackathon’s words, a link and no image from it', () => {
    const html = renderToStaticMarkup(<Attribution />);
    expect(text(html)).toBe('Data by Coingecko API');
    expect(html).toContain('href="https://www.coingecko.com"');
    expect(html).toContain('rel="noopener noreferrer"');
    // no image from CoinGecko: the visitor's IP address never reaches it
    expect(html).not.toMatch(/<img|coin-images|assets\.coingecko/);
  });

  it('formats', () => {
    expect(usdPrice(64.87)).toBe('$64.87');
    expect(usdPrice(0.00000199)).toBe('$0.00000199');
    expect(changeLabel(-1.959)).toBe('-1.96%');
    expect(changeLabel(0)).toBe('+0.00%');
  });
});
