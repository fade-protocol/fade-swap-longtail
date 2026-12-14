// The end-to-end suite's `test`: Playwright's, extended so that every test is offline and starts at
// one fixed time. Every spec imports `test` and `expect` from here, never from @playwright/test
// (guard.e2e.ts holds every spec to it).
//
// - Offline: a request or a WebSocket that leaves the app's origin and that no route of the test
//   answered is aborted, and the test fails, naming each one. A request on the app's origin under
//   `/fade-api` counts too: the dev and preview servers forward it to Fade's live keeper
//   (vite.config.ts), so it would leave from the server where no browser route sees it. The app's
//   Google Fonts stylesheet is answered with an empty one (the suite asserts no pixel, so the
//   fallback fonts do). The browser also resolves no host name but localhost (playwright.config.ts,
//   e2e/mode.ts), so a connection the routes never see (a preconnect) cannot leave either.
// - A fixed clock: the page's clock starts at T0 (`page.clock.install`) and runs on from there at
//   the machine's pace, so a test reads the same dates whatever day it runs. A spec that times the
//   app's own timers asks for it paused (`test.use({ clock: 'paused' })`): the page then starts at
//   exactly T0 with its clock stopped, and only the test moves it (`page.clock.runFor`), so a timer
//   fires exactly that long after it was set, whatever the machine's pace.
import { test as base, expect, type BrowserContext } from '@playwright/test';

export { expect };

/** The suite's fixed start time: 1 December 2026, 12:00 UTC, in milliseconds. */
export const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);

/** The one stylesheet the app links off its origin (index.html), answered with an empty one. */
export const FONTS_STYLESHEET =
  'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Poppins:wght@600;700&family=Roboto+Mono:wght@500&display=swap';

/** Names for the hosts a leak may be to, so its report says whose it is. */
const KNOWN: readonly (readonly [RegExp, string])[] = [
  [/^lite-api\.jup\.ag$/, 'Jupiter, unrouted'],
  [/^fonts\.(googleapis|gstatic)\.com$/, "Google Fonts, not the app's stylesheet"],
  [/(^|\.)fade\.finance$/, 'Fade, unrouted'],
  [/(^|\.)(solana\.com|solscan\.io)$/, 'Solana, unrouted'],
];

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
};

/** What a leaked request reads as in the report: its owner when known, then what it asked. */
export function describeLeak(kind: string, url: string): string {
  const owner = KNOWN.find(([re]) => re.test(hostOf(url)))?.[1];
  return `${kind} ${url}${owner ? ` (${owner})` : ''}`;
}

/** The failure for the leaks a test made, or null when it made none. */
export function leakFailure(leaks: readonly string[]): Error | null {
  if (leaks.length === 0) return null;
  return new Error(
    `the page reached the network outside the app's origin and the test's routes (${leaks.length}):\n  ${leaks.join('\n  ')}\n` +
      'Answer each in the test (page.route, e2e/jupiter.ts) or stop the page asking.',
  );
}

/** Where the guard records what left: every entry fails the test. */
export type NetworkRecord = { leaks: string[] };

/** A path on the app's origin that its server forwards off the machine (vite.config.ts `fadeApi`). */
const FORWARDED = /^\/fade-api(\/|$)/;

/**
 * Routes, on the whole context, everything that leaves `origin` (and what the server would forward
 * for it): the app's fonts stylesheet answered empty, anything else aborted and recorded in
 * `record.leaks`. A page's own routes (a test's, e2e/jupiter.ts) take precedence over these, so
 * only what no test answered lands here.
 */
export async function guardNetwork(context: BrowserContext, origin: string, record: NetworkRecord): Promise<void> {
  const own = new URL(origin);
  await context.route(
    (url) => url.origin !== own.origin || FORWARDED.test(url.pathname),
    async (route) => {
      const request = route.request();
      const url = request.url();
      if (url === FONTS_STYLESHEET) {
        await route.fulfill({ contentType: 'text/css', headers: { 'access-control-allow-origin': '*' }, body: '' });
        return;
      }
      record.leaks.push(describeLeak(request.method(), url));
      await route.abort('blockedbyclient');
    },
  );
  // the dev server's own socket (Vite's HMR) is on the app's host: let it through
  await context.routeWebSocket(
    (url) => url.host !== own.host,
    async (ws) => {
      record.leaks.push(describeLeak('WebSocket', ws.url()));
      await ws.close({ code: 1008, reason: 'offline test' });
    },
  );
}

type Options = {
  /** The page's clock: from T0 at the machine's pace (the default), or stopped at T0. */
  clock: 'running' | 'paused';
};

type Fixtures = {
  /**
   * The guard's record of what this test let leave the origin, read when the test ends: any leak
   * fails it. Only guard.e2e.ts, the guard's own test, reads it.
   */
  network: NetworkRecord;
};

export const test = base.extend<Options & Fixtures>({
  clock: ['running', { option: true }],
  network: [
    async ({ context, baseURL }, use) => {
      if (!baseURL) throw new Error('the e2e suite needs a baseURL (playwright.config.ts)');
      const record: NetworkRecord = { leaks: [] };
      await guardNetwork(context, baseURL, record);
      await use(record);
      const failure = leakFailure(record.leaks);
      if (failure) throw failure;
    },
    { auto: true },
  ],
  page: async ({ page, clock }, use) => {
    // paused: one call, before any page of the test loads, so no time passes between a start and a
    // stop (a pause read from the running clock could land in its past and be refused)
    if (clock === 'paused') await page.clock.pauseAt(T0);
    else await page.clock.install({ time: T0 });
    await use(page);
  },
});
