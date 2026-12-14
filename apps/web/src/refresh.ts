// The screen's own refreshes (App.tsx): the two tokens' prices and the quote on screen. Each runs
// only while the page is seen: a period that ends while the tab is hidden (or the phone is in its
// wallet app) waits for the page to come back, then runs once. A price refresh that brings the same
// price keeps the token as it was, so nothing that follows the token runs again for it.
import type { Token } from './engine/types';

/** The two tokens' prices read again this often, while the page is seen. */
export const PRICE_REFRESH_MS = 60_000;
/**
 * The quote on screen asked again this long after it landed, while the page is seen: it never
 * stands much older than this (the live swap asks a quote of its own when it is sent).
 */
export const QUOTE_REFRESH_MS = 120_000;
/** The quote asked this long after the last keystroke, not at every one; a tap (MAX, the flip, a token picked) is quoted at once (App.tsx). */
export const QUOTE_DELAY_MS = 500;

/** The document's side the refreshes read: whether the page is seen, and when that changes. */
export interface Visibility {
  readonly visibilityState: DocumentVisibilityState;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

/**
 * Runs `run` once, `ms` from now if the page is seen then, else as soon as it is seen again.
 * Returns what cancels it (the timer, or the wait for the page).
 */
export function afterVisible(run: () => void, ms: number, doc: Visibility = document): () => void {
  let done = false;
  const onShow = () => {
    if (done || doc.visibilityState !== 'visible') return;
    done = true;
    doc.removeEventListener('visibilitychange', onShow);
    run();
  };
  const timer = setTimeout(() => {
    if (doc.visibilityState === 'visible') onShow();
    else doc.addEventListener('visibilitychange', onShow);
  }, ms);
  return () => {
    done = true;
    clearTimeout(timer);
    doc.removeEventListener('visibilitychange', onShow);
  };
}

/**
 * Runs `run` every `ms` while the page is seen: a period that ends while it is hidden runs it once
 * the page is seen again, and the next period starts from there. Returns what stops it.
 */
export function everyVisible(run: () => void, ms: number, doc: Visibility = document): () => void {
  let cancel = () => {};
  const next = () => {
    cancel = afterVisible(() => {
      run();
      next();
    }, ms, doc);
  };
  next();
  return () => cancel();
}

/** The token after a price refresh: the fresh one when its price moved, else the same object. */
export const withFreshPrice = (cur: Token, fresh: Token): Token => (cur.mint === fresh.mint && cur.usdPrice !== fresh.usdPrice ? fresh : cur);
