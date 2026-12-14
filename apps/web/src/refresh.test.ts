// The screen's refreshes (refresh.ts): none while the page is hidden, one when it comes back, and a
// price refresh that brings the same price keeps the token as it was.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Token } from './engine/types';
import { PRICE_REFRESH_MS, QUOTE_DELAY_MS, QUOTE_REFRESH_MS, afterVisible, everyVisible, withFreshPrice, type Visibility } from './refresh';

/** A page whose visibility the test sets. */
function page(): Visibility & { set(v: DocumentVisibilityState): void; listeners(): number } {
  let state: DocumentVisibilityState = 'visible';
  const ls = new Set<() => void>();
  return {
    get visibilityState() {
      return state;
    },
    addEventListener: (_t, l) => void ls.add(l),
    removeEventListener: (_t, l) => void ls.delete(l),
    set(v) {
      state = v;
      for (const l of [...ls]) l();
    },
    listeners: () => ls.size,
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('the timings', () => {
  it('prices every minute, the quote every two, the quote 500 ms after the last keystroke', () => {
    expect(PRICE_REFRESH_MS).toBe(60_000);
    expect(QUOTE_REFRESH_MS).toBe(120_000);
    expect(QUOTE_DELAY_MS).toBe(500);
  });
});

describe('once, while the page is seen', () => {
  it('runs after its delay on a page seen', () => {
    const doc = page();
    const run = vi.fn();
    afterVisible(run, 1_000, doc);
    vi.advanceTimersByTime(999);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(10_000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('waits for a hidden page to come back, then runs once', () => {
    const doc = page();
    const run = vi.fn();
    afterVisible(run, 1_000, doc);
    doc.set('hidden');
    vi.advanceTimersByTime(60 * 60_000);
    expect(run).not.toHaveBeenCalled();
    doc.set('visible');
    expect(run).toHaveBeenCalledTimes(1);
    doc.set('hidden');
    doc.set('visible');
    expect(run).toHaveBeenCalledTimes(1);
    expect(doc.listeners()).toBe(0);
  });

  it('a page hidden then back before the delay runs at the delay, not sooner', () => {
    const doc = page();
    const run = vi.fn();
    afterVisible(run, 1_000, doc);
    doc.set('hidden');
    doc.set('visible');
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('cancelled, never runs: neither from its timer nor from the page coming back', () => {
    const doc = page();
    const a = vi.fn();
    afterVisible(a, 1_000, doc)();
    vi.advanceTimersByTime(2_000);
    const b = vi.fn();
    const cancel = afterVisible(b, 1_000, doc);
    doc.set('hidden');
    vi.advanceTimersByTime(2_000);
    cancel();
    doc.set('visible');
    expect(a).not.toHaveBeenCalled();
    expect(b).not.toHaveBeenCalled();
    expect(doc.listeners()).toBe(0);
  });
});

describe('every period, while the page is seen', () => {
  it('runs once a period on a page seen', () => {
    const doc = page();
    const run = vi.fn();
    everyVisible(run, PRICE_REFRESH_MS, doc);
    vi.advanceTimersByTime(PRICE_REFRESH_MS * 3);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('nothing while hidden, one on return, then a period from there', () => {
    const doc = page();
    const run = vi.fn();
    everyVisible(run, PRICE_REFRESH_MS, doc);
    vi.advanceTimersByTime(10_000);
    doc.set('hidden');
    // an hour in a hidden tab: no refresh at all
    vi.advanceTimersByTime(60 * 60_000);
    expect(run).not.toHaveBeenCalled();
    doc.set('visible');
    expect(run).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(PRICE_REFRESH_MS - 1);
    expect(run).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('stopped, runs no more', () => {
    const doc = page();
    const run = vi.fn();
    const stop = everyVisible(run, PRICE_REFRESH_MS, doc);
    vi.advanceTimersByTime(PRICE_REFRESH_MS);
    stop();
    vi.advanceTimersByTime(PRICE_REFRESH_MS * 5);
    doc.set('hidden');
    doc.set('visible');
    expect(run).toHaveBeenCalledTimes(1);
    expect(doc.listeners()).toBe(0);
  });
});

describe('a price refresh', () => {
  const sol: Token = { mint: 'So11111111111111111111111111111111111111112', symbol: 'SOL', name: 'Solana', decimals: 9, displayDecimals: 4, usdPrice: 141, icon: null } as unknown as Token;

  it('keeps the same token when the price did not move', () => {
    expect(withFreshPrice(sol, { ...sol })).toBe(sol);
  });

  it('takes the fresh token when the price moved, or became known', () => {
    const moved = { ...sol, usdPrice: 142 };
    expect(withFreshPrice(sol, moved)).toBe(moved);
    const unpriced = { ...sol, usdPrice: null };
    expect(withFreshPrice(unpriced, sol)).toBe(sol);
  });

  it('never puts another token in its place', () => {
    expect(withFreshPrice(sol, { ...sol, mint: 'other', usdPrice: 1 })).toBe(sol);
  });
});
