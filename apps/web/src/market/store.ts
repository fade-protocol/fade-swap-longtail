// What the page keeps of the market data (market/api.ts): the Worker's capabilities for five
// minutes, each mint's point for a minute and each chart for ten, shared by every component, one
// request per set of missing mints at a time. A feature the capabilities do not list is never asked
// for and never shown. A `market_unavailable` answer hides every feature until the Worker's
// Retry-After (five minutes without one). Refreshed once a minute while the tab is visible.
import { useEffect, useState } from 'react';
import {
  MarketUnavailable,
  fetchCapabilitiesState,
  fetchChart,
  fetchContext,
  fetchMarket,
  marketApiUrl,
  type Capabilities,
  type MarketChart,
  type MarketContext,
  type MarketFeature,
  type MarketPoint,
} from './api';

const POINT_TTL_MS = 60_000;
const CHART_TTL_MS = 10 * 60_000;
const CAPABILITIES_TTL_MS = 5 * 60_000;
/** The card's numbers: the Worker keeps them five minutes, the page one. */
const CONTEXT_TTL_MS = 60_000;
const REFRESH_MS = 60_000;
const UNAVAILABLE_MS = 5 * 60_000;

const points = new Map<string, { at: number; value: MarketPoint | null }>();
const charts = new Map<string, { at: number; value: MarketChart | null }>();
const contexts = new Map<string, { at: number; value: MarketContext | null }>();
const inFlight = new Map<string, Promise<unknown>>();
let capabilities: { at: number; value: Capabilities } | null = null;
let unavailableUntil = 0;

const fresh = <T>(m: Map<string, { at: number; value: T }>, k: string, ttl: number, now: number) => {
  const e = m.get(k);
  return e !== undefined && now - e.at < ttl;
};

const unavailable = (e: unknown) => {
  const secs = e instanceof MarketUnavailable ? e.retryAfterSecs : null;
  unavailableUntil = Date.now() + (secs ? secs * 1000 : UNAVAILABLE_MS);
};

const once = <T>(key: string, run: () => Promise<T>): Promise<T> => {
  const pending = inFlight.get(key);
  if (pending) return pending as Promise<T>;
  const p = run().finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
};

/** The Worker's capabilities now, or null while market data is unavailable (the Worker failing or saying so). */
export const capabilitiesNow = async (apiUrl: string): Promise<Capabilities | null> => {
  if (Date.now() < unavailableUntil) return null;
  if (!capabilities || Date.now() - capabilities.at >= CAPABILITIES_TTL_MS) {
    try {
      const value = await once('capabilities', () => fetchCapabilitiesState(apiUrl));
      capabilities = { at: Date.now(), value };
    } catch (e) {
      unavailable(e);
      return null;
    }
  }
  return capabilities.value;
};

/** Whether the Worker serves `feature` now; false while market data is unavailable. */
export const serves = async (apiUrl: string, feature: MarketFeature): Promise<boolean> =>
  (await capabilitiesNow(apiUrl))?.features.has(feature) ?? false;

/** The points of `mints`, null while none is known, when the Worker does not serve prices or market data is unavailable. */
export const loadPoints = async (apiUrl: string, mints: readonly string[]): Promise<Record<string, MarketPoint | null> | null> => {
  if (!(await serves(apiUrl, 'prices'))) return null;
  const missing = mints.filter((m) => !fresh(points, m, POINT_TTL_MS, Date.now()));
  if (missing.length) {
    try {
      const got = await once(`p:${missing.join(',')}`, () => fetchMarket(apiUrl, missing));
      const at = Date.now();
      for (const m of missing) points.set(m, { at, value: got[m] ?? null });
    } catch (e) {
      unavailable(e);
      return null;
    }
  }
  return Object.fromEntries(mints.map((m) => [m, points.get(m)?.value ?? null]));
};

const visible = () => typeof document === 'undefined' || document.visibilityState === 'visible';

/** CoinGecko's points of `mints`, refreshed while shown; null when there is nothing to show. */
export const useMarket = (mints: readonly string[]): Record<string, MarketPoint | null> | null => {
  const key = mints.join(',');
  const [market, setMarket] = useState<Record<string, MarketPoint | null> | null>(null);
  useEffect(() => {
    const apiUrl = marketApiUrl();
    if (!apiUrl || !key) return setMarket(null);
    const asked = key.split(',');
    let live = true;
    const load = () => void loadPoints(apiUrl, asked).then((m) => live && setMarket(m));
    load();
    const timer = setInterval(() => visible() && load(), REFRESH_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [key]);
  return market;
};

/** The one-day chart of `mint`, null when there is none, the Worker does not serve charts or market data is unavailable. */
export const loadChart = async (apiUrl: string, mint: string): Promise<MarketChart | null> => {
  if (!(await serves(apiUrl, 'chart'))) return null;
  if (fresh(charts, mint, CHART_TTL_MS, Date.now())) return charts.get(mint)?.value ?? null;
  try {
    const c = await once(`c:${mint}`, () => fetchChart(apiUrl, mint));
    charts.set(mint, { at: Date.now(), value: c });
    return c;
  } catch (e) {
    unavailable(e);
    return null;
  }
};

/** CoinGecko's one-day chart of `mint`, or null. */
export const useChart = (mint: string): MarketChart | null => {
  const [chart, setChart] = useState<MarketChart | null>(null);
  useEffect(() => {
    const apiUrl = marketApiUrl();
    setChart(charts.get(mint)?.value ?? null);
    if (!apiUrl) return;
    let live = true;
    void loadChart(apiUrl, mint).then((c) => live && setChart(c));
    return () => {
      live = false;
    };
  }, [mint]);
  return chart;
};

/**
 * The "Know before you swap" card's state for one token:
 * - `none`: this build reads no market Worker, or the Worker is unreachable: no card at all;
 * - `loading`: the Worker serves the card, its numbers are on their way (a skeleton);
 * - `ok`: the numbers (`partial` when some are unknown);
 * - `off`: the Worker does not serve the card (CoinGecko off) or `key_rejected` (its key refused
 *   until 00:00 UTC), or `error` (the Worker failed this card or does not list the token): the card
 *   shows what the page knows without market data.
 */
export type ContextState =
  | { kind: 'none' }
  | { kind: 'loading' }
  | { kind: 'ok'; context: MarketContext; partial: boolean }
  | { kind: 'off'; reason: 'off' | 'key_rejected' | 'error' };

const CONTEXT_FIELDS: readonly (keyof MarketContext)[] = ['priceUsd', 'change24hPct', 'marketCapUsd', 'liquidityUsd', 'volume24hUsd', 'holders', 'top10Pct', 'score'];

/** Partial: a number the card shows is unknown (a long-tail token, a side call that failed). */
export const isPartial = (c: MarketContext): boolean => CONTEXT_FIELDS.some((k) => c[k] === null);

/** The card's state for `mint` (already its stand-in), read through the capabilities like every market read. */
export const loadContext = async (apiUrl: string, mint: string): Promise<ContextState> => {
  const caps = await capabilitiesNow(apiUrl);
  if (!caps) return { kind: 'none' };
  if (!caps.features.has('context')) return { kind: 'off', reason: caps.state === 'key_rejected' ? 'key_rejected' : 'off' };
  let value: MarketContext | null;
  if (fresh(contexts, mint, CONTEXT_TTL_MS, Date.now())) value = contexts.get(mint)!.value;
  else {
    try {
      value = await once(`x:${mint}`, () => fetchContext(apiUrl, mint));
      contexts.set(mint, { at: Date.now(), value });
    } catch (e) {
      // the card's own failure says nothing of the other market elements: no page-wide pause
      if (e instanceof MarketUnavailable && e.retryAfterSecs && e.retryAfterSecs > 3600) unavailable(e);
      return { kind: 'off', reason: 'error' };
    }
  }
  return value ? { kind: 'ok', context: value, partial: isPartial(value) } : { kind: 'off', reason: 'error' };
};

/**
 * Before the first answer: the skeleton while the Worker may serve the card (its capabilities not
 * read yet, or listing it), so that the card holds its place from the first paint and the screen
 * below it does not jump when it comes; nothing when the Worker is known not to serve it.
 */
const firstState = (mint: string): ContextState => {
  const known = contexts.get(mint)?.value;
  if (known) return { kind: 'ok', context: known, partial: isPartial(known) };
  if (!marketApiUrl() || Date.now() < unavailableUntil) return { kind: 'none' };
  return !capabilities || capabilities.value.features.has('context') ? { kind: 'loading' } : { kind: 'none' };
};

/** The card's state for `mint`, refreshed once a minute while the tab is visible; `loading` only until its first answer. */
export const useTokenContext = (mint: string): ContextState => {
  const [state, setState] = useState<ContextState>(() => firstState(mint));
  useEffect(() => {
    const apiUrl = marketApiUrl();
    if (!apiUrl) return setState({ kind: 'none' });
    let live = true;
    setState(firstState(mint));
    const load = (first: boolean) =>
      void loadContext(apiUrl, mint).then((s) => {
        if (!live) return;
        // a refresh that fails keeps the numbers shown
        if (!first && s.kind !== 'ok') return;
        setState(s);
      });
    // the skeleton as soon as the Worker is known to serve the card
    void capabilitiesNow(apiUrl).then((c) => live && !contexts.get(mint) && c?.features.has('context') && setState((s) => (s.kind === 'none' ? { kind: 'loading' } : s)));
    load(true);
    const timer = setInterval(() => visible() && load(false), REFRESH_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [mint]);
  return state;
};

/** For the tests: forget what the store keeps. */
export const resetMarketStore = (): void => {
  points.clear();
  charts.clear();
  contexts.clear();
  inFlight.clear();
  capabilities = null;
  unavailableUntil = 0;
};
