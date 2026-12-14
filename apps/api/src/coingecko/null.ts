// The provider with nothing to serve (docs/architecture.md §15): CoinGecko off, misconfigured or
// removed. It lists no feature, so the page shows no market element, and every market route
// answers 503 `market_unavailable`. It never imports cg.ts (test/coingecko-isolation.test.mjs).
import { MarketUnavailable, type MarketProvider } from './provider';

export const nullProvider: MarketProvider = {
  features: async () => [],
  prices: async () => {
    throw new MarketUnavailable();
  },
  chart: async () => {
    throw new MarketUnavailable();
  },
  context: async () => {
    throw new MarketUnavailable();
  },
};
