// While a quote is shown to a connected wallet, the reads his swap starts from are sent ahead
// (`SwapEngine.prefetch`), so the press of Swap waits on no RPC round trip before Jupiter's route:
// at once, then every WARM_REFRESH_MS while the tab is visible, for WARM_FOR_MS at most. Never
// while the tab is hidden, never past that time: a quote left on screen costs no read after it.
// Reads sent before the tab was hidden are not used after it (the buyer may have funded his wallet
// in another app meanwhile): they are sent again as the tab shows, within WARM_FOR_MS.

/** The reads are sent again this often while the quote is shown. */
export const WARM_REFRESH_MS = 20_000;
/** And for this long at most after the quote showed: then the press of Swap reads them itself. */
export const WARM_FOR_MS = 120_000;

const visible = () => typeof document === 'undefined' || document.visibilityState === 'visible';

/** When the tab was last hidden (ms), 0 if never. */
let hiddenAt = 0;

/** Marks the tab hidden now (the page's own visibilitychange listener; tests call it directly). */
export const markHidden = (at: number = Date.now()): void => {
  hiddenAt = at;
};

/** Whether the tab was hidden at or after `at`: reads sent at `at` predate what the buyer may have done since. */
export const hiddenSince = (at: number): boolean => hiddenAt >= at;

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function')
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') markHidden();
  });

/**
 * Calls `prefetch` now and every WARM_REFRESH_MS, tab visible, for WARM_FOR_MS, and as the tab shows
 * again within that time; returns the stop.
 */
export const keepWarm = (prefetch: () => void, isVisible: () => boolean = visible): (() => void) => {
  let over = false;
  const send = () => {
    if (over || !isVisible()) return;
    try {
      prefetch();
    } catch {
      // a read sent ahead is only a head start: the swap reads it itself
    }
  };
  send();
  const timer = setInterval(send, WARM_REFRESH_MS);
  const end = setTimeout(() => {
    over = true;
    clearInterval(timer);
  }, WARM_FOR_MS);
  const onShow = () => send();
  const listens = typeof document !== 'undefined' && typeof document.addEventListener === 'function';
  if (listens) document.addEventListener('visibilitychange', onShow);
  return () => {
    over = true;
    clearInterval(timer);
    clearTimeout(end);
    if (listens) document.removeEventListener('visibilitychange', onShow);
  };
};
