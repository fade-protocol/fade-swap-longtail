// What the Worker's market routes (routes.ts, docs/architecture.md §15) need from a source of market
// data, for display only: the features it serves now, each token's point and a one-day chart. Two
// providers fill it: cg.ts (CoinGecko) and null.ts (nothing, when CoinGecko is off, misconfigured or
// gone). The routes never name CoinGecko's API, so replacing or removing it changes no route.
//
// Nothing here decides a swap: no token's eligibility, quote, route, check before signing or entry
// reads it (test/coingecko-isolation.test.mjs: only index.ts imports this folder).

/**
 * A feature the page may show, each named in `GET /v1/market/capabilities` while it is served:
 * `prices` (a token's USD price, 24 h change and market cap, the picker's change and the price
 * hint), `chart` (the one-day sparkline) and `context` (the "Know before you swap" card: a token's
 * on-chain market, liquidity and holders). The page shows nothing a provider does not list.
 */
export type MarketFeature = 'prices' | 'chart' | 'context';
export const MARKET_FEATURES: readonly MarketFeature[] = ['prices', 'chart', 'context'];

export interface MarketPoint {
  usd: number;
  /** The 24 h change, in percent. */
  change24hPct: number | null;
  marketCapUsd: number | null;
  /** When the source last updated it, Unix seconds. */
  updatedAt: number | null;
}

export interface MarketChart {
  /** USD prices, oldest first, evenly spaced over the last day. */
  points: number[];
  fromMs: number;
  toMs: number;
}

/**
 * What the "Know before you swap" card shows of a token, all numbers, each null when the source
 * does not know it (a partial card). No name, symbol, image or link from the source: the page names
 * the token from its own list.
 */
export interface MarketContext {
  /** USD price: the aggregated market price when the source has one, else the on-chain one. */
  priceUsd: number | null;
  /** `aggregated` (CoinGecko's coin price) or `onchain` (its DEX pools, a long-tail token's price). */
  priceSource: 'aggregated' | 'onchain' | null;
  change24hPct: number | null;
  marketCapUsd: number | null;
  fdvUsd: number | null;
  /** USD held in the token's pools. */
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  /** Wallets holding the token. */
  holders: number | null;
  /** Share of the supply the ten largest holders hold, percent. */
  top10Pct: number | null;
  /** The source's own 0 to 100 score of the token's pools, transactions and holders. */
  score: number | null;
}

/** No market data now: the route answers 503 `market_unavailable`, with a Retry-After when set. */
export class MarketUnavailable extends Error {
  constructor(readonly retryAfterSecs: number | null = null) {
    super('market data is unavailable');
    this.name = 'MarketUnavailable';
  }
}

export interface MarketProvider {
  /** The features it serves now, without calling its upstream: the page shows only these. */
  features(): Promise<readonly MarketFeature[]>;
  /** Each mint asked, its point or null (not listed). Throws MarketUnavailable or a failure. */
  prices(mints: readonly string[]): Promise<Record<string, MarketPoint | null>>;
  /** A mint's one-day chart, or null (not listed). Throws MarketUnavailable or a failure. */
  chart(mint: string): Promise<MarketChart | null>;
  /** A mint's context card, or null (not listed). Throws MarketUnavailable or a failure. */
  context(mint: string): Promise<MarketContext | null>;
  /** True when the provider is off because its key was rejected (status for the page, no upstream call). */
  keyRejected?(): Promise<boolean>;
}
