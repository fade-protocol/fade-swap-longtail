// M6 on the live engine (dist-e2e), end to end: every state a quote or a swap can end in before it
// lands, each reached by a fault where the network would put it (the Worker, its RPC proxy, the
// unsigned simulation, the wallet, the send; e2e/live/world.ts), with its copy (src/engine/states.ts)
// and what the screen offers next. Every state whose copy says nothing was sent is held to it: no
// `sendTransaction` reached the RPC, and the wallet was asked for no signature unless the state is
// the wallet's own answer; the exceptions are the proxy's busy answer to the send and the RPC's
// preflight refusing it: the wallet has signed, and nothing was forwarded. The page's clock is paused from T0 (e2e/fixtures.ts):
// only the test moves it (`page.clock.runFor`), never a sleep, and each retry is timed on the page's
// own clock (`pageRequests`, e2e/live/world.ts) from the answer it follows, so a retry sooner (or
// one more) than the backoff fails. Desktop only (playwright.config.ts).
import type { Page } from '@playwright/test';
import { decompileTransactionMessage, getCompiledTransactionMessageDecoder, getTransactionDecoder, type Address, type Instruction } from '@solana/kit';
import {
  FADE_ERROR__CHAIN_EXHAUSTED,
  FADE_ERROR__COST_BOUNDS,
  FADE_ERROR__MATH_OVERFLOW,
  FADE_ERROR__PAUSED,
  FADE_ERROR__REVEAL_BACKLOG,
  FADE_ERROR__SHARE_ACCOUNT_MISMATCH,
  FADE_ERROR__UTILISATION_BREAKER,
  FADE_ERROR__WRONG_NONCE,
} from '@swapback/fade';
import { LIMITS_MOVED, PAUSED, WALLET_CHANGED } from '../src/engine/fade/results.ts';
import { JUPITER_PROGRAM } from '../src/engine/live/jupiterCheck.ts';
import { RENT_SYSVAR } from '../src/engine/live/effects.ts';
import {
  AUTHORITY_FAILED,
  BUSY,
  CATCHING_UP,
  FADE_REFUSED,
  NONCE_MOVED,
  OFFLINE,
  PRICE_MOVED_WHILE_APPROVING,
  QUOTE_FAILED,
  RETRYING,
  RETRY_LATER,
  ROUTE_MOVED,
  SENT_UNKNOWN,
  SHARE_ACCOUNT_MISMATCH,
  SWAPS_UNAVAILABLE,
  SWAP_AGAIN_SOON,
  SWAP_PAUSED,
  VAULT_FULL,
  WALLET_DECLINED,
  WALLET_FAILED,
  WOULD_FAIL,
  SEND_EXPIRED,
} from '../src/engine/states.ts';
import { QUOTE_DELAY_MS } from '../src/refresh.ts';
import { WARM_FOR_MS, WARM_REFRESH_MS } from '../src/engine/warm.ts';
import { expect, test } from './fixtures.ts';
import { BLOCKHASH, PROGRAM, SWAP_API, pageRequests, serveLive, type LiveWorld, type PageRequest } from './live/world.ts';
import { LIGHTHOUSE, REFRESHED_BLOCKHASH, connectTestWallet, installTestWallet, walletCalls, type WalletMode } from './wallet.ts';

test.use({ clock: 'paused' });

/**
 * Moves the paused clock 100 ms at a time until `done` holds: for what waits on the app's timers
 * (its first quote, a quote after a refusal), whose exact times no assertion here reads.
 */
async function runUntil(page: Page, done: () => Promise<boolean>) {
  await expect
    .poll(async () => {
      if (await done()) return true;
      await page.clock.runFor(100);
      return done();
    })
    .toBe(true);
}

const swapButton = (page: Page) => page.getByRole('button', { name: 'Swap', exact: true });
const mainButton = (page: Page) => page.locator('.main-button');
/** The swap offered again: the button back, once the app's fresh quote (on its clock) landed. */
const offeredAgain = (page: Page) => runUntil(page, async () => (await swapButton(page).count()) === 1 && (await swapButton(page).isEnabled()));

/** The live app with the test wallet connected and the default swap (100 USDC to SOL) quoted. */
async function ready(page: Page, mode: WalletMode = 'approve'): Promise<LiveWorld> {
  const { address } = await installTestWallet(page, { mode, versions: ['legacy', 0, 1] });
  const world = await serveLive(page, address);
  await page.goto('/');
  // the page's first price refresh asked, before the wallet connects
  await runUntil(page, async () => world.workerCount('/v1/prices') > 0);
  await connectTestWallet(page);
  // the field starts empty: the default swap typed
  await page.locator('#pay-amount').fill('100');
  await offeredAgain(page);
  return world;
}

/** The amount `requote` asks for, in USDC base units. */
const REQUOTED = '50000000';
/**
 * Refresh quotes of the requoted amount the page asked of the Worker, in order, on its clock (a
 * quote with a taker is the swap's own, apart): the default amount's quotes, taken while the page
 * loads, are not counted. Read in the page: every quote the page has asked is in it.
 */
const quotes = async (page: Page) => (await pageRequests(page)).filter((r) => r.path === '/v1/quote' && !r.params.taker && r.params.amount === REQUOTED);
/**
 * A price refresh that lands (every 60 s) gives the tokens fresh prices, and the app quotes again
 * with them when its last quote left nothing on screen and nothing to ask again: the tests that
 * move the clock past it hold the prices back (the refresh fails quietly), so that only the quote's
 * own timers move.
 */
const PRICES = '/v1/prices';
const signatures = async (page: Page) => (await walletCalls(page)).filter((c) => c.method === 'signTransaction');

/** Nothing was sent: no send reached the RPC, the wallet signed nothing. */
async function nothingSent(page: Page, world: LiveWorld, walletAsked = 0) {
  expect(world.count('sendTransaction')).toBe(0);
  expect(world.sent).toHaveLength(0);
  expect(await signatures(page)).toHaveLength(walletAsked);
}

/** A new quote of another amount, whose answer the test has put a fault on: asked once the app's typing delay ran. */
async function requote(page: Page) {
  await page.locator('#pay-amount').fill(String(Number(REQUOTED) / 1e6));
  // the app waits this long after typing before it quotes (src/refresh.ts QUOTE_DELAY_MS)
  await page.clock.runFor(QUOTE_DELAY_MS);
}

/**
 * The page's `n`-th quote: the clock moved a millisecond at a time until the page asked it (a
 * retry fires the quote from a zero-delay timer of its own, which waits for the clock too), then
 * held until its answer reached the page, so the app's next timer starts at that answer's time.
 * Never more than `n`: one quote too many fails here.
 */
async function quoteAsked(page: Page, n: number): Promise<PageRequest> {
  await expect
    .poll(async () => {
      const asked = (await quotes(page)).length;
      if (asked < n) await page.clock.runFor(1);
      return asked;
    })
    .toBe(n);
  await expect.poll(async () => (await quotes(page))[n - 1]!.settled).not.toBeNull();
  return (await quotes(page))[n - 1]!;
}

/**
 * Between a retry's timer and its request, the app's one zero-delay timer (the quote's effect): set
 * while the clock is still firing the retry's, the paused clock fires it a millisecond later.
 */
const ZERO_DELAY_MS = 1;

/**
 * Nothing sooner than `delay` after `answeredAt` (the clock run to a millisecond before it, the
 * page's quotes read in the page), then the next quote, `delay` after that answer.
 */
async function retriedAfter(page: Page, n: number, answeredAt: number, delay: number): Promise<PageRequest> {
  const now = await page.evaluate(() => Date.now());
  expect(now).toBeLessThanOrEqual(answeredAt + delay - 1);
  await page.clock.runFor(answeredAt + delay - 1 - now);
  expect(await quotes(page)).toHaveLength(n - 1);
  const next = await quoteAsked(page, n);
  expect(next.at - answeredAt).toBeGreaterThanOrEqual(delay);
  expect(next.at - answeredAt).toBeLessThanOrEqual(delay + ZERO_DELAY_MS);
  return next;
}

/**
 * The quote's read of Fade's state is kept a minute (src/engine/live/engine.ts QUOTE_STATE_TTL_MS):
 * past it, the buyer's typing reads the chain again as he types, and the quote after the typing
 * delay takes that read, whatever it answered.
 */
const QUOTE_STATE_TTL_MS = 60_000;
/**
 * A second past that minute: the swap's reads sent ahead (every 20 s from when the quote showed,
 * src/engine/warm.ts) are then not sent at the instant he types, where a count would take them for
 * the quote's.
 */
const PAST_QUOTE_STATE_MS = QUOTE_STATE_TTL_MS + 1_000;

test.describe('the Worker refusing a quote', () => {
  test('unreachable (503): offline, retried at 3, 6, 12, 24 and 48 s, then the buyer asks again', async ({ page }) => {
    const world = await ready(page);
    // the whole Worker down; the n-th failing quote: odd ones 503, even ones 429, so each retry shows
    const failing = () => world.workerCalls.filter((u) => u.pathname === '/v1/quote' && u.searchParams.get('amount') === REQUOTED).length;
    world.worker = (u) => (u.pathname !== '/v1/quote' || failing() % 2 === 1 ? { status: 503, body: { error: 'upstream' } } : { status: 429, body: { error: 'busy' } });
    await requote(page);
    let last = await quoteAsked(page, 1);
    await expect(page.getByText(OFFLINE)).toBeVisible();
    await expect(page.getByText(RETRYING)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Trying again…' })).toBeDisabled();
    for (const [i, delay] of [3_000, 6_000, 12_000, 24_000, 48_000].entries()) {
      // one quote at a time, exactly the backoff after the answer before it
      last = await retriedAfter(page, i + 2, last.settled!, delay);
      await expect(page.getByText((i + 2) % 2 === 1 ? OFFLINE : BUSY)).toBeVisible();
    }
    // the retries are spent: no more on their own, the buyer's "Try again"
    await expect(page.getByText(RETRY_LATER)).toBeVisible();
    await page.clock.runFor(120_000);
    expect(await quotes(page)).toHaveLength(6);
    await nothingSent(page, world);
    world.worker = null;
    await page.getByRole('button', { name: 'Try again', exact: true }).click();
    await quoteAsked(page, 7);
    await offeredAgain(page);
  });

  test("busy (429): retried no sooner than the Worker's Retry-After", async ({ page }) => {
    const world = await ready(page);
    world.worker = () => ({ status: 429, body: { error: 'busy' }, headers: { 'retry-after': '20' } });
    await requote(page);
    const busy = await quoteAsked(page, 1);
    await expect(page.getByText(BUSY)).toBeVisible();
    await expect(page.getByText(RETRYING)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Trying again…' })).toBeDisabled();
    world.worker = null;
    await retriedAfter(page, 2, busy.settled!, 20_000);
    await offeredAgain(page);
    expect(await quotes(page)).toHaveLength(2);
    await nothingSent(page, world);
  });

  test('the kill switch: paused, no swap button, the quote asked again after 60 s', async ({ page }) => {
    const world = await ready(page);
    world.worker = (u) => (u.pathname === '/v1/quote' ? { status: 200, body: { paused: true } } : u.pathname === PRICES ? { status: 503 } : undefined);
    await requote(page);
    const paused = await quoteAsked(page, 1);
    await expect(page.getByText(SWAP_PAUSED)).toBeVisible();
    await expect(mainButton(page)).toHaveCount(0);
    for (const shape of await page.getByRole('group', { name: 'Share of your swap that can come back' }).getByRole('button').all()) await expect(shape).toBeDisabled();
    // switched back on: the next recheck, a minute after, brings the screen back by itself
    world.worker = (u) => (u.pathname === PRICES ? { status: 503 } : undefined);
    await retriedAfter(page, 2, paused.settled!, 60_000);
    await offeredAgain(page);
    await nothingSent(page, world);
  });

  test('the kill switch on a hidden page: no recheck while hidden, one when it is seen again', async ({ page }) => {
    const world = await ready(page);
    world.worker = (u) => (u.pathname === '/v1/quote' ? { status: 200, body: { paused: true } } : u.pathname === PRICES ? { status: 503 } : undefined);
    await requote(page);
    await quoteAsked(page, 1);
    await expect(page.getByText(SWAP_PAUSED)).toBeVisible();
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    // ten minutes hidden: no recheck (it was one a minute)
    await page.clock.runFor(600_000);
    expect(await quotes(page)).toHaveLength(1);
    world.worker = (u) => (u.pathname === PRICES ? { status: 503 } : undefined);
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    // seen again: the overdue recheck once, and the screen back
    await quoteAsked(page, 2);
    await offeredAgain(page);
    await page.clock.runFor(10_000);
    expect(await quotes(page)).toHaveLength(2);
    await nothingSent(page, world);
  });

  test('a malformed answer: prices not available, not retried, no swap', async ({ page }) => {
    const world = await ready(page);
    world.worker = (u) => (u.pathname === '/v1/quote' ? { status: 200, body: { paused: false, quote: null } } : u.pathname === PRICES ? { status: 503 } : undefined);
    await requote(page);
    await quoteAsked(page, 1);
    await expect(page.getByText(QUOTE_FAILED)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Swap unavailable' })).toBeDisabled();
    await page.clock.runFor(120_000);
    expect(await quotes(page)).toHaveLength(1);
    await nothingSent(page, world);
  });
});

test.describe('the RPC proxy refusing the quote’s read', () => {
  test('switched off (503): swaps not available, no swap button', async ({ page }) => {
    const world = await ready(page);
    world.rpc = (m) => (m === 'getMultipleAccounts' ? { status: 503, body: { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Fade Swap is paused' } } } : undefined);
    await page.clock.runFor(PAST_QUOTE_STATE_MS);
    await requote(page);
    await expect(page.getByText(SWAPS_UNAVAILABLE)).toBeVisible();
    await expect(mainButton(page)).toHaveCount(0);
    await nothingSent(page, world);
  });

  test('its caps (429): busy, retried', async ({ page }) => {
    const world = await ready(page);
    world.rpc = (m) => (m === 'getMultipleAccounts' ? { status: 429, body: { jsonrpc: '2.0', id: null, error: { code: -32005, message: 'Fade Swap is busy' } }, headers: { 'retry-after': '5' } } : undefined);
    await page.clock.runFor(PAST_QUOTE_STATE_MS);
    const typed = await page.evaluate(() => Date.now());
    await requote(page);
    const first = await quoteAsked(page, 1);
    await expect(page.getByText(BUSY)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Trying again…' })).toBeDisabled();
    // one read, sent as he typed (the quote's read ahead), whose refusal the quote after the typing
    // delay takes: the quote fails once both its answers are in, the Worker's and the RPC's refusal
    const read = (await pageRequests(page)).filter((r) => r.method === 'getMultipleAccounts' && r.at >= typed);
    expect(read).toHaveLength(1);
    expect(read[0]!.at).toBeLessThan(first.at);
    expect(read[0]!.settled).not.toBeNull();
    world.rpc = null;
    await retriedAfter(page, 2, Math.max(first.settled!, read[0]!.settled!), 5_000);
    await offeredAgain(page);
    await nothingSent(page, world);
  });
});

test.describe('the quote on screen, on the clock', () => {
  /** Every quote the page asked of the Worker but the swap's own (with a taker). */
  const asked = async (page: Page) => (await pageRequests(page)).filter((r) => r.path === '/v1/quote' && !r.params.taker);
  const pricesAsked = async (page: Page) => (await pageRequests(page)).filter((r) => r.path === PRICES).length;
  /** The page hidden (another tab, the phone in its wallet app) or seen again, as the browser says it. */
  const setVisibility = (page: Page, state: 'hidden' | 'visible') =>
    page.evaluate((v) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v });
      document.dispatchEvent(new Event('visibilitychange'));
    }, state);
  /** The clock moved a millisecond at a time until the page asked its `n`-th quote, then its answer in. */
  async function nthQuote(page: Page, n: number): Promise<PageRequest> {
    await expect
      .poll(async () => {
        const k = (await asked(page)).length;
        if (k < n) await page.clock.runFor(1);
        return k;
      })
      .toBe(n);
    await expect.poll(async () => (await asked(page))[n - 1]!.settled).not.toBeNull();
    return (await asked(page))[n - 1]!;
  }
  /** Two minutes after a quote landed, the page asks it again (src/refresh.ts QUOTE_REFRESH_MS). */
  const QUOTE_REFRESH_MS = 120_000;

  test('a price refresh asks no quote; the quote is asked again every two minutes, and not at all while the page is hidden', async ({ page }) => {
    await ready(page);
    const quotes0 = await asked(page);
    const last = quotes0.at(-1)!;
    const prices0 = await pricesAsked(page);
    // a millisecond short of the quote's refresh: the minute's price refresh asked, no quote with it
    await page.clock.runFor(last.settled! + QUOTE_REFRESH_MS - 1 - (await page.evaluate(() => Date.now())));
    expect(await pricesAsked(page)).toBeGreaterThan(prices0);
    expect(await asked(page)).toHaveLength(quotes0.length);
    // its refresh: one quote, two minutes after the last landed
    const refreshed = await nthQuote(page, quotes0.length + 1);
    expect(refreshed.at - last.settled!).toBeGreaterThanOrEqual(QUOTE_REFRESH_MS);
    expect(refreshed.at - last.settled!).toBeLessThanOrEqual(QUOTE_REFRESH_MS + ZERO_DELAY_MS);
    await offeredAgain(page);

    // hidden for ten minutes: no price, no quote
    await setVisibility(page, 'hidden');
    const prices1 = await pricesAsked(page);
    await page.clock.runFor(600_000);
    expect(await pricesAsked(page)).toBe(prices1);
    expect(await asked(page)).toHaveLength(quotes0.length + 1);
    // seen again: the prices once, the overdue quote once
    await setVisibility(page, 'visible');
    await expect.poll(() => pricesAsked(page)).toBe(prices1 + 1);
    await nthQuote(page, quotes0.length + 2);
    await page.clock.runFor(10_000);
    expect(await asked(page)).toHaveLength(quotes0.length + 2);
    expect(await pricesAsked(page)).toBe(prices1 + 1);
  });

  test("the swap's reads sent ahead: every 20 s for two minutes from when the quote showed, and none after, its refresh included", async ({ page }) => {
    await ready(page);
    /** When the page asked a blockhash: before a swap, only the reads sent ahead ask one (src/engine/warm.ts). */
    const blockhashes = async () => (await pageRequests(page)).filter((r) => r.method === 'getLatestBlockhash').map((r) => r.at);
    // the first as the quote showed to the connected wallet
    await expect.poll(async () => (await blockhashes()).length).toBe(1);
    const [first] = await blockhashes();
    const quotes0 = await asked(page);
    const last = quotes0.at(-1)!;
    // the quote asked again two minutes after it landed (src/refresh.ts), then two minutes more
    await page.clock.runFor(last.settled! + QUOTE_REFRESH_MS - 1 - (await page.evaluate(() => Date.now())));
    await nthQuote(page, quotes0.length + 1);
    await page.clock.runFor(QUOTE_REFRESH_MS);
    const since = (await blockhashes()).map((at) => at - first!);
    // every 20 s within the two minutes from when the quote showed
    expect(since.filter((t) => t < WARM_FOR_MS)).toEqual([0, 1, 2, 3, 4, 5].map((k) => k * WARM_REFRESH_MS));
    // none past them: the quote's refresh keeps it shown and starts no new two minutes
    expect(since.filter((t) => t > WARM_FOR_MS)).toEqual([]);
  });
});

test.describe('the swap screen without waits (10 December 2026)', () => {
  /** Every quote the page asked of the Worker but the swap's own (with a taker). */
  const asked = async (page: Page) => (await pageRequests(page)).filter((r) => r.path === '/v1/quote' && !r.params.taker);
  /** Holds the page's account reads at the proxy until `release`: those whose first address is `first`, or all. */
  async function holdReads(page: Page, first: string | null = null) {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    // registered after the world's routes, so it runs first: the hold, then the world answers
    await page.route(`${SWAP_API}/rpc`, async (route) => {
      const call = route.request().postDataJSON() as { method?: string; params?: unknown[][] } | null;
      if (call?.method === 'getMultipleAccounts' && (first === null || call.params?.[0]?.[0] === first)) await held;
      await route.fallback();
    });
    return () => release();
  }

  test('a tap is quoted at once, the typing after the typing delay', async ({ page }) => {
    await ready(page);
    const before = (await asked(page)).length;
    const tappedAt = await page.evaluate(() => Date.now());
    await page.getByRole('button', { name: 'Switch the two tokens' }).click();
    await expect
      .poll(async () => {
        const n = (await asked(page)).length;
        if (n === before) await page.clock.runFor(1);
        return n;
      })
      .toBe(before + 1);
    expect((await asked(page)).at(-1)!.at - tappedAt).toBeLessThanOrEqual(ZERO_DELAY_MS);
    await offeredAgain(page);
    // typed: 500 ms after the keystroke, not sooner
    await page.locator('#pay-amount').fill('2');
    const typedAt = await page.evaluate(() => Date.now());
    await page.clock.runFor(QUOTE_DELAY_MS - 1);
    expect(await asked(page)).toHaveLength(before + 1);
    await expect.poll(async () => {
      const n = (await asked(page)).length;
      if (n === before + 1) await page.clock.runFor(1);
      return n;
    }).toBe(before + 2);
    expect((await asked(page)).at(-1)!.at - typedAt).toBeGreaterThanOrEqual(QUOTE_DELAY_MS);
  });

  test('connecting keeps the quote on screen, with no swap on it until the wallet’s own quote lands', async ({ page }) => {
    const { address } = await installTestWallet(page, { mode: 'approve', versions: ['legacy', 0, 1] });
    await serveLive(page, address);
    await page.goto('/');
    await page.locator('#pay-amount').fill('100');
    await runUntil(page, async () => (await page.locator('.amount-out').textContent()) === '1.4103');
    const release = await holdReads(page);
    await connectTestWallet(page);
    await page.clock.runFor(1);
    // his own quote waits on his record's read: the quote asked before stays, no swap on it
    await expect(page.locator('.amount-out')).toHaveText('1.4103');
    await expect(page.locator('.reward-amount.skeleton')).toHaveCount(0);
    await expect(swapButton(page)).toBeDisabled();
    release();
    await offeredAgain(page);
  });

  test('a returning wallet: its balance as last read here at once, marked as updating, MAX once read again', async ({ page }) => {
    const { address } = await installTestWallet(page, { mode: 'approve', versions: ['legacy', 0, 1] });
    await page.addInitScript((owner) => localStorage.setItem('swapback.balances.mainnet', JSON.stringify({ owner, balances: { EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 777 } })), address);
    await serveLive(page, address);
    const release = await holdReads(page, address);
    await page.goto('/');
    await connectTestWallet(page);
    const line = page.locator('.balance');
    await expect(line).toHaveText('Balance 777.00 USDCMAX');
    await expect(line).toHaveAttribute('aria-busy', 'true');
    await expect(page.getByRole('button', { name: 'MAX' })).toBeDisabled();
    release();
    await expect(line).toHaveText('Balance 1,000.00 USDCMAX');
    await expect(line).not.toHaveAttribute('aria-busy');
    await expect(page.getByRole('button', { name: 'MAX' })).toBeEnabled();
    // read again: kept for his next visit
    expect(JSON.parse((await page.evaluate(() => localStorage.getItem('swapback.balances.mainnet')))!)).toMatchObject({ owner: address, balances: { EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 1000 } });
  });

  /**
   * A returning wallet that holds no USDC now (spent elsewhere since his last visit), with 777 USDC
   * kept on this device from that visit; connected, the page loaded and its first prices asked.
   * `balanceRead` is what the page's read of his balances meets: the test's own route on it, put
   * before the wallet connects.
   */
  async function returningWithoutUsdc(page: Page, balanceRead: (page: Page, owner: string) => Promise<unknown>): Promise<LiveWorld> {
    const { address } = await installTestWallet(page, { mode: 'decline', versions: ['legacy', 0, 1] });
    await page.addInitScript((owner) => localStorage.setItem('swapback.balances.mainnet', JSON.stringify({ owner, balances: { EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 777 } })), address);
    const world = await serveLive(page, address, { usdc: 0n });
    await balanceRead(page, address);
    await page.goto('/');
    await runUntil(page, async () => world.workerCount(PRICES) > 0);
    await connectTestWallet(page);
    return world;
  }
  /** The page's balance reads (their first address is the buyer's own) failing as the network does. */
  const failBalanceReads = (page: Page, owner: string) =>
    page.route(`${SWAP_API}/rpc`, async (route) => {
      const call = route.request().postDataJSON() as { method?: string; params?: unknown[][] } | null;
      if (call?.method === 'getMultipleAccounts' && call.params?.[0]?.[0] === owner) return route.abort('failed');
      await route.fallback();
    });
  /** SOL to BONK, a pair without USDC (D-4), the receive token sheet on the way: its USDC row, then the swap's reward fee row. */
  async function solToBonk(page: Page) {
    await page.getByRole('button', { name: 'Switch the two tokens' }).click();
    await page.getByRole('button', { name: 'Receive USDC, change token' }).click();
    const sheet = page.getByRole('dialog');
    await expect(sheet.getByRole('button', { name: /^Bonk/ })).toBeVisible();
    const usdcRow = sheet.locator('.row', { has: page.locator('.row-title', { hasText: /^USDC$/ }) });
    await expect(usdcRow).toBeVisible();
    return {
      usdcRow,
      pick: async () => {
        await sheet.getByRole('button', { name: /^Bonk/ }).click();
        await page.locator('#pay-amount').fill('0.813');
        await offeredAgain(page);
        await page.locator('.tx-details summary').click();
        return page.locator('.tx-rows div', { hasText: /^Reward fee paid with/ });
      },
    };
  }

  test('a returning wallet whose balance read fails: the balances kept from his last visit decide nothing, the reward fee paid by a conversion', async ({ page }) => {
    const world = await returningWithoutUsdc(page, failBalanceReads);
    const line = page.locator('.balance');
    await expect(line).toHaveText('Balance unavailableRetry');
    const { usdcRow, pick } = await solToBonk(page);
    // the token sheet lists none of it: the 777 USDC kept are not his balance
    await expect(usdcRow).not.toContainText('777');
    await expect(usdcRow.locator('.row-held')).toHaveCount(0);
    const paidWith = await pick();
    await expect(line).toHaveText('Balance unavailableRetry');
    // as the swap asks for it (App `entryPaidBy`): by a conversion, not from the USDC kept
    await expect(paidWith).toContainText('SOL swapped to USDC');
    await expect(paidWith.locator('[aria-busy]')).toHaveCount(0);
    await nothingSent(page, world);
  });

  test('a returning wallet whose balance read is under way: the balances kept from his last visit marked as updating, in the token sheet and in how the reward fee is paid', async ({ page }) => {
    let release = () => {};
    const world = await returningWithoutUsdc(page, async (p, owner) => (release = await holdReads(p, owner)));
    await expect(page.locator('.balance')).toHaveAttribute('aria-busy', 'true');
    const { usdcRow, pick } = await solToBonk(page);
    // on the right, the amount kept over its value, the column dimmed and marked as updating
    const held = usdcRow.locator('.row-held');
    await expect(held.locator('.held')).toHaveText('777');
    await expect(held.locator('.row-value')).toHaveText('$777.00');
    await expect(held).toHaveAttribute('aria-busy', 'true');
    const paidWith = await pick();
    await expect(paidWith).toContainText('USDC in your wallet');
    await expect(paidWith.locator('[aria-busy="true"]')).toHaveCount(1);
    // read: no USDC now, so a conversion pays it, nothing marked
    release();
    await expect(paidWith).toContainText('SOL swapped to USDC');
    await expect(paidWith.locator('[aria-busy]')).toHaveCount(0);
    await expect(page.locator('.balance')).not.toHaveAttribute('aria-busy');
    await nothingSent(page, world);
  });

  test('a busy Worker: its retries take the Fade state kept, and read it again only once it is over a minute old', async ({ page }) => {
    const world = await ready(page, 'decline');
    world.worker = (u) => (u.pathname === '/v1/quote' ? { status: 429, body: { error: 'busy' } } : u.pathname === PRICES ? { status: 503 } : undefined);
    // the reads of the Fade state a quote reads (engine.ts `loadQuoteState`): before a swap, the one
    // account read that asks the Rent sysvar (the swap's reads sent ahead and his balances' do not)
    const stateReads = () => world.rpcCalls.filter((c) => c.method === 'getMultipleAccounts' && (c.params[0] as string[]).includes(RENT_SYSVAR)).length;
    const before = stateReads();
    await requote(page);
    let last = await quoteAsked(page, 1);
    await expect(page.getByText(BUSY)).toBeVisible();
    // retried 3, 6, 12 and 24 s after each answer: the state read for the quote before is under a minute old
    for (const [i, delay] of [3_000, 6_000, 12_000, 24_000].entries()) last = await retriedAfter(page, i + 2, last.settled!, delay);
    expect(stateReads()).toBe(before);
    // the fifth, 48 s on: the state is over a minute old, read once
    await retriedAfter(page, 6, last.settled!, 48_000);
    await expect.poll(stateReads).toBe(before + 1);
    await nothingSent(page, world);
  });

  test('a busy Worker, then Jupiter answering the retry: the quote shows on the Fade state kept, with every account read held', async ({ page }) => {
    const world = await ready(page, 'decline');
    world.worker = (u) => (u.pathname === '/v1/quote' ? { status: 429, body: { error: 'busy' } } : u.pathname === PRICES ? { status: 503 } : undefined);
    await requote(page);
    const busy = await quoteAsked(page, 1);
    await expect(page.getByText(BUSY)).toBeVisible();
    // from now on no account read answers: the retry 3 s on waits for none
    const release = await holdReads(page);
    world.worker = (u) => (u.pathname === PRICES ? { status: 503 } : undefined);
    await retriedAfter(page, 2, busy.settled!, 3_000);
    await offeredAgain(page);
    expect(await quotes(page)).toHaveLength(2);
    release();
    await nothingSent(page, world);
  });
});

test('a pair without USDC: quoted with the conversion that would pay its entry, paid from held USDC when he has it', async ({ page }) => {
  const world = await ready(page);
  await page.getByRole('button', { name: 'Switch the two tokens' }).click();
  await page.getByRole('button', { name: 'Receive USDC, change token' }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^JUP/ }).click();
  await page.locator('#pay-amount').fill('1');
  await offeredAgain(page);
  // read in the page: the swap's quote and its conversion's, 1.005 % of the input to USDC at maxAccounts 16
  const SOL = 'So11111111111111111111111111111111111111112';
  const JUP = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
  const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const asked = (await pageRequests(page)).filter((r) => r.path === '/v1/quote' && r.params.inputMint === SOL);
  expect(asked.some((r) => r.params.outputMint === JUP && r.params.amount === '1000000000')).toBe(true);
  expect(asked.some((r) => r.params.outputMint === USDC && r.params.amount === '10050000' && r.params.maxAccounts === '16')).toBe(true);
  await expect(page.getByText(/isn’t supported on Fade Swap/)).toHaveCount(0);
  // the buyer holds 1,000 USDC: the entry is paid from it, today's one-route shape
  const details = page.locator('.tx-rows');
  await expect(details.locator('div', { hasText: 'Reward fee paid with' })).toContainText('USDC in your wallet');
  await expect(details.locator('div', { hasText: 'Conversion price impact' })).toHaveCount(0);
  await nothingSent(page, world);
});

/** `{ InstructionError: [i, { Custom: code }] }` at the first instruction of `program`. */
const failingAt = (program: string, code: number) => (ixs: readonly Instruction[]) => ({ InstructionError: [ixs.findIndex((i) => i.programAddress === program), { Custom: code }] });

test.describe('the pre-sign simulation failing: nothing signed, nothing sent, the swap offered again', () => {
  for (const [name, code, copy] of [
    ['the utilisation breaker', FADE_ERROR__UTILISATION_BREAKER, VAULT_FULL],
    ['the reveal backlog', FADE_ERROR__REVEAL_BACKLOG, CATCHING_UP],
    ['a share account set up for another app', FADE_ERROR__SHARE_ACCOUNT_MISMATCH, SHARE_ACCOUNT_MISMATCH],
    ['an exhausted hash chain', FADE_ERROR__CHAIN_EXHAUSTED, ROUTE_MOVED],
    ['another swap of the wallet first', FADE_ERROR__WRONG_NONCE, NONCE_MOVED],
    ['Fade paused', FADE_ERROR__PAUSED, PAUSED],
    ['the cost bounds moved', FADE_ERROR__COST_BOUNDS, LIMITS_MOVED],
    ['a Fade code without its own copy', FADE_ERROR__MATH_OVERFLOW, FADE_REFUSED],
  ] as const) {
    test(`Fade's ${name} (${code})`, async ({ page }) => {
      const world = await ready(page);
      world.simulationError = failingAt(PROGRAM, code);
      await swapButton(page).click();
      await expect(page.getByRole('alert')).toHaveText(copy);
      expect(world.count('simulateTransaction')).toBe(1);
      await nothingSent(page, world);
      await offeredAgain(page);
    });
  }

  test("Jupiter's own failure (slippage) is not Fade's: the swap would fail", async ({ page }) => {
    const world = await ready(page);
    world.simulationError = failingAt(JUPITER_PROGRAM, 6001);
    await swapButton(page).click();
    await expect(page.getByRole('alert')).toHaveText(WOULD_FAIL);
    await nothingSent(page, world);
    await offeredAgain(page);
  });
});

test('a wallet with the USDC but too little SOL: the SOL it needs, never Fade refusing; nothing simulated, nothing sent', async ({ page }) => {
  const world = await ready(page);
  // the founder's swap of 9 December 2026: 0.0057 SOL, refused as "Fade refused this reward chance"
  world.setLamports(5_700_000n);
  await swapButton(page).click();
  await expect(page.getByRole('alert')).toHaveText(/^This swap needs about 0\.0\d\d SOL in your wallet for the accounts it opens and its network fee, so nothing was sent\./);
  await expect(page.getByRole('alert')).not.toHaveText(FADE_REFUSED);
  expect(world.count('simulateTransaction')).toBe(0);
  await nothingSent(page, world);
  await offeredAgain(page);
});

test('MAX paying SOL, tapped before any quote paying SOL: filled again once the quote says the SOL needed, and offered', async ({ page }) => {
  const { address } = await installTestWallet(page, { mode: 'decline', versions: ['legacy', 0, 1] });
  const world = await serveLive(page, address);
  // 0.5 SOL held: a swap the vault covers whole
  world.setLamports(500_000_000n);
  await page.goto('/');
  await runUntil(page, async () => world.workerCount(PRICES) > 0);
  await connectTestWallet(page);
  await page.locator('#pay-amount').fill('10');
  await offeredAgain(page);
  // SOL to USDC, MAX at once: no quote has paid SOL yet, so MAX keeps the 0.01 SOL reserve
  await page.getByRole('button', { name: 'Switch the two tokens' }).click();
  await expect(page.locator('.balance-text')).toHaveText('Balance 0.5000 SOL');
  await page.getByRole('button', { name: 'MAX' }).click();
  const input = page.locator('#pay-amount');
  await expect(input).toHaveValue('0.49');
  // the quote of 0.49 says what the swap needs (a first entry: the Fade record too), over the
  // reserve: MAX filled again from it, the SOL needed and the wallet fee bound left, and offered
  await runUntil(page, async () => (await input.inputValue()) !== '0.49');
  await offeredAgain(page);
  await page.locator('.tx-details summary').click();
  const row = (label: RegExp) => page.locator('.tx-rows > div', { hasText: label }).locator(':scope > span').last();
  const needed = Number((await row(/^SOL needed/).textContent())!.match(/≈ ([\d.]+) SOL/)![1]);
  expect(needed).toBeGreaterThan(0.01 - 0.0028);
  await expect(row(/^Wallet fee, at most/)).toHaveText('0.0028 SOL');
  expect(Number(await input.inputValue())).toBe(Math.floor((0.5 - needed - 0.0028) * 1e4 + 1e-7) / 1e4);
  await expect(swapButton(page)).toBeEnabled();
  await nothingSent(page, world);
});

test('the kill switch flipped between the quote and the build: paused, nothing signed, the swap offered again', async ({ page }) => {
  const world = await ready(page);
  world.worker = (u) => (u.pathname === '/v1/build' ? { status: 503, body: { error: 'paused' } } : undefined);
  await swapButton(page).click();
  await expect(page.getByRole('alert')).toHaveText(SWAP_PAUSED);
  expect(world.count('simulateTransaction')).toBe(0);
  await nothingSent(page, world);
  // only the build refused: the next quote is not paused, so the screen offers the swap again
  await offeredAgain(page);
  await expect(page.getByRole('alert')).toHaveText(SWAP_PAUSED);
});

test.describe('the wallet', () => {
  test('declines: nothing sent, the swap offered again', async ({ page }) => {
    const world = await ready(page, 'decline');
    await swapButton(page).click();
    await expect(page.getByRole('alert')).toHaveText(WALLET_DECLINED);
    const [asked] = await signatures(page);
    expect(asked!.error).toMatch(/rejected/);
    await nothingSent(page, world, 1);
    await offeredAgain(page);
  });

  test('refuses a transaction the swap authority signs too, in words of its own: nothing sent', async ({ page }) => {
    const world = await ready(page, 'single-signer');
    await swapButton(page).click();
    await expect(page.getByRole('alert')).toHaveText(WALLET_FAILED);
    await nothingSent(page, world, 1);
    await offeredAgain(page);
  });

  test('changes the message it was handed: refused as changed, nothing sent, the check’s code only behind "Details"', async ({ page }) => {
    const world = await ready(page, 'change-message');
    await swapButton(page).click();
    await expect(page.getByRole('alert')).toHaveText(WALLET_CHANGED);
    await nothingSent(page, world, 1);
    // the code is not read at first level: in a closed <details> under the error line
    const details = page.locator('details.error-details');
    await expect(details).toHaveCount(1);
    await expect(details).not.toHaveAttribute('open');
    await expect(details.locator('.error-code')).toBeHidden();
    await expect(page.getByRole('alert')).not.toContainText('message-changed');
    await details.locator('summary').click();
    await expect(details.locator('.error-code')).toHaveText('Code: message-changed');
    await offeredAgain(page);
  });

  /** Refused as the wallet's change, nothing signed by T or sent; `code` only behind "Details". */
  async function refusedAsChanged(page: Page, world: LiveWorld, code: string) {
    await expect(page.getByRole('alert')).toHaveText(WALLET_CHANGED);
    await nothingSent(page, world, 1);
    await expect(page.getByRole('alert')).not.toContainText(code);
    const details = page.locator('details.error-details');
    await details.locator('summary').click();
    await expect(details.locator('.error-code')).toHaveText(`Code: ${code}`);
    await offeredAgain(page);
  }

  test('adds an instruction of a program never built, naming the swap authority: refused, nothing sent', async ({ page }) => {
    const world = await ready(page, 'add-program');
    await swapButton(page).click();
    await refusedAsChanged(page, world, 'instruction-added');
  });

  test('changes an instruction built: refused, nothing sent', async ({ page }) => {
    const world = await ready(page, 'change-instruction');
    await swapButton(page).click();
    await refusedAsChanged(page, world, 'instruction-changed');
  });

  test('writes in the swap authority’s slot: refused, nothing sent', async ({ page }) => {
    const world = await ready(page, 'fill-others');
    await swapButton(page).click();
    await refusedAsChanged(page, world, 'authority-slot-filled');
  });

  test('returns the swap authority’s slot empty, as handed: T signs after, the swap sent', async ({ page }) => {
    const world = await ready(page, 'empty-others');
    await swapButton(page).click();
    await expect.poll(() => world.sent.length).toBe(1);
    const [asked] = await signatures(page);
    const handed = getTransactionDecoder().decode(new Uint8Array(asked!.transaction));
    const returned = getTransactionDecoder().decode(new Uint8Array(asked!.signed!));
    const sent = getTransactionDecoder().decode(world.sent[0]!);
    const [buyer, authority] = Object.keys(handed.signatures) as Address[];
    // handed without T's signature, returned without it, sent with it: the same message throughout
    expect(handed.signatures[authority!]).toBeNull();
    expect(returned.signatures[authority!]).toBeNull();
    expect(sent.signatures[authority!]).not.toBeNull();
    expect(Buffer.from(sent.messageBytes).equals(Buffer.from(handed.messageBytes))).toBe(true);
    expect(Buffer.from(sent.signatures[buyer!]!).equals(Buffer.from(returned.signatures[buyer!]!))).toBe(true);
    expect(world.count('sendTransaction')).toBe(1);
  });
});

test.describe('the send', () => {
  test('without an answer: the swap may have landed, so the buyer checks his wallet first', async ({ page }) => {
    const world = await ready(page);
    world.rpc = (m) => (m === 'sendTransaction' ? 'abort' : undefined);
    await swapButton(page).click();
    await expect(page.getByRole('alert')).toHaveText(SENT_UNKNOWN);
    // sent once, signed once: never "nothing was sent"
    expect(world.count('sendTransaction')).toBe(1);
    expect(await signatures(page)).toHaveLength(1);
    await expect(page.getByRole('alert')).not.toContainText(/nothing (was|has been) sent/i);
    // what comes next: the swap screen, its button back, the warning to check the wallet kept beside it
    await offeredAgain(page);
    await expect(page.getByRole('alert')).toHaveText(SENT_UNKNOWN);
  });

  test('refused by the RPC’s preflight at Jupiter’s slippage check: nothing forwarded, the price moved while the swap was approved, its code behind "Details"', async ({ page }) => {
    const world = await ready(page);
    // the bytes signed no longer run when sent (the price moved between the simulation and the send)
    world.preflightError = (instructions) => ({ InstructionError: [instructions.findIndex((i) => i.programAddress === JUPITER_PROGRAM), { Custom: 6001 }] });
    // Jupiter's own failure, first in the logs: no program it calls failed before it
    world.preflightLogs = [`Program ${JUPITER_PROGRAM} invoke [1]`, `Program ${JUPITER_PROGRAM} failed: custom program error: 0x1771`];
    await swapButton(page).click();
    await expect(page.getByRole('alert')).toHaveText(PRICE_MOVED_WHILE_APPROVING);
    expect(world.count('sendTransaction')).toBe(1);
    expect(world.sent).toHaveLength(0);
    expect(await signatures(page)).toHaveLength(1);
    await page.locator('details.error-details summary').click();
    await expect(page.locator('details.error-details .error-code')).toHaveText('Code: send-would-fail (jupiter 6001)');
    await offeredAgain(page);
  });

  test('a Phantom-like wallet’s bytes refused by the preflight at Fade’s entry: Fade’s own refusal, read at its place in the bytes sent, not in those built', async ({ page }) => {
    const world = await ready(page, 'phantom-like');
    // Fade's wrong-nonce failure at Fade's instruction in the bytes sent: the wallet's Lighthouse
    // assertion first moves it one place on from where it was built
    let at: { sent: number; programs: string[] } | null = null;
    world.preflightError = (instructions) => {
      at = { sent: instructions.findIndex((i) => i.programAddress === PROGRAM), programs: instructions.map((i) => i.programAddress) };
      return failingAt(PROGRAM, FADE_ERROR__WRONG_NONCE)(instructions);
    };
    await swapButton(page).click();
    await expect(page.getByRole('alert')).toHaveText(NONCE_MOVED);
    expect(at!.programs[0]).toBe(LIGHTHOUSE);
    const [asked] = await signatures(page);
    const handed = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(new Uint8Array(asked!.transaction)).messageBytes);
    const builtAt = (decompileTransactionMessage(handed).instructions as readonly Instruction[]).findIndex((i) => i.programAddress === PROGRAM);
    expect(builtAt).toBeGreaterThanOrEqual(0);
    expect(at!.sent).toBe(builtAt + 1);
    expect(world.count('sendTransaction')).toBe(1);
    expect(world.sent).toHaveLength(0);
    await page.locator('details.error-details summary').click();
    await expect(page.locator('details.error-details .error-code')).toHaveText(`Code: send-would-fail (fade ${FADE_ERROR__WRONG_NONCE})`);
    await offeredAgain(page);
  });

  test('a Phantom-like wallet’s bytes refused by the preflight at one of its own Lighthouse assertions: the price moved while the swap was approved, nothing forwarded', async ({ page }) => {
    const world = await ready(page, 'phantom-like');
    // Lighthouse's AssertionFailed (6001), its own failure line in the logs
    world.preflightError = (instructions) => ({ InstructionError: [instructions.findIndex((i) => i.programAddress === LIGHTHOUSE), { Custom: 6001 }] });
    world.preflightLogs = [`Program ${LIGHTHOUSE} invoke [1]`, `Program ${LIGHTHOUSE} failed: custom program error: 0x1771`];
    await swapButton(page).click();
    await expect(page.getByRole('alert')).toHaveText(PRICE_MOVED_WHILE_APPROVING);
    expect(world.count('sendTransaction')).toBe(1);
    expect(world.sent).toHaveLength(0);
    await page.locator('details.error-details summary').click();
    await expect(page.locator('details.error-details .error-code')).toHaveText('Code: send-would-fail (lighthouse 6001)');
    await offeredAgain(page);
    expect(world.count('sendTransaction')).toBe(1);
  });

  test('a Phantom-like wallet’s bytes refused by the preflight out of compute at one of its Lighthouse instructions: the swap would fail, not the price', async ({ page }) => {
    const world = await ready(page, 'phantom-like');
    world.preflightError = (instructions) => ({ InstructionError: [instructions.findIndex((i) => i.programAddress === LIGHTHOUSE), 'ComputationalBudgetExceeded'] });
    await swapButton(page).click();
    await expect(page.getByRole('alert')).toHaveText(WOULD_FAIL);
    expect(world.sent).toHaveLength(0);
    await page.locator('details.error-details summary').click();
    await expect(page.locator('details.error-details .error-code')).toHaveText('Code: send-would-fail (lighthouse ComputationalBudgetExceeded)');
    await offeredAgain(page);
  });

  test('a Phantom-like wallet’s bytes refused by the preflight with Fade’s code at the place Fade was built, now another program’s: the swap would fail, never Fade’s refusal', async ({ page }) => {
    const world = await ready(page, 'phantom-like');
    world.preflightError = (instructions) => ({ InstructionError: [instructions.findIndex((i) => i.programAddress === PROGRAM) - 1, { Custom: FADE_ERROR__WRONG_NONCE }] });
    await swapButton(page).click();
    await expect(page.getByRole('alert')).toHaveText(WOULD_FAIL);
    expect(world.sent).toHaveLength(0);
    await offeredAgain(page);
  });

  test('a blockhash the RPC does not know: asked again once a second later, then nothing forwarded, its code behind "Details"', async ({ page }) => {
    const world = await ready(page);
    world.blockhashes.delete(BLOCKHASH);
    await swapButton(page).click();
    await expect.poll(() => world.count('sendTransaction')).toBe(1);
    // the second ask waits a second on the page's clock, never sooner
    await page.clock.runFor(900);
    expect(world.count('sendTransaction')).toBe(1);
    await page.clock.runFor(100);
    await expect.poll(() => world.count('sendTransaction')).toBe(2);
    await expect(page.getByRole('alert')).toHaveText(SEND_EXPIRED);
    expect(world.sent).toHaveLength(0);
    const [first, second] = world.rpcCalls.filter((c) => c.method === 'sendTransaction');
    expect(second!.params).toEqual(first!.params);
    await page.locator('details.error-details summary').click();
    await expect(page.locator('details.error-details .error-code')).toHaveText('Code: send-blockhash-not-found');
    await offeredAgain(page);
    expect(world.count('sendTransaction')).toBe(2);
  });

  test('an unhealthy node at the first send (-32005, its health check: nothing forwarded): asked again a second later, then the buyer swaps again', async ({ page }) => {
    const world = await ready(page);
    world.rpc = (m) => (m === 'sendTransaction' ? { status: 200, body: { jsonrpc: '2.0', id: null, error: { code: -32005, message: 'Node is behind by 42 slots', data: { numSlotsBehind: 42 } } } } : undefined);
    await swapButton(page).click();
    await expect.poll(() => world.count('sendTransaction')).toBe(1);
    await page.clock.runFor(1_000);
    await expect.poll(() => world.count('sendTransaction')).toBe(2);
    await expect(page.getByRole('alert')).toHaveText(OFFLINE);
    expect(world.sent).toHaveLength(0);
    await page.locator('details.error-details summary').click();
    await expect(page.locator('details.error-details .error-code')).toHaveText('Code: send-node-unhealthy');
    await offeredAgain(page);
    expect(world.count('sendTransaction')).toBe(2);
  });

  for (const [name, error, copy, code] of [
    [
      'a signature the preflight’s simulation finds failing (Agave 3.1 and later, -32002 SignatureFailure)',
      { code: -32002, message: 'Transaction simulation failed: Transaction did not pass signature verification', data: { accounts: null, err: 'SignatureFailure', innerInstructions: null, logs: [], replacementBlockhash: null, returnData: null, unitsConsumed: 0 } },
      AUTHORITY_FAILED,
      'send-signature-invalid',
    ],
    ['bytes the RPC does not take as a transaction (-32602)', { code: -32602, message: 'invalid transaction: failed to deserialize' }, WOULD_FAIL, 'send-invalid-transaction (invalid transaction: failed to deserialize)'],
  ] as const) {
    test(`${name} at the first send: nothing forwarded, nothing sent, its code behind "Details"`, async ({ page }) => {
      const world = await ready(page);
      world.rpc = (m) => (m === 'sendTransaction' ? { status: 200, body: { jsonrpc: '2.0', id: null, error } } : undefined);
      // -32602 is sent once more a second later (nothing was forwarded); the other, once
      const sends = error.code === -32602 ? 2 : 1;
      await swapButton(page).click();
      await expect.poll(() => world.count('sendTransaction')).toBe(1);
      if (sends === 2) {
        await page.clock.runFor(1_000);
        await expect.poll(() => world.count('sendTransaction')).toBe(2);
      }
      await expect(page.getByRole('alert')).toHaveText(copy);
      expect(world.count('sendTransaction')).toBe(sends);
      expect(world.sent).toHaveLength(0);
      await page.locator('details.error-details summary').click();
      await expect(page.locator('details.error-details .error-code')).toHaveText(`Code: ${code}`);
      await offeredAgain(page);
      expect(world.count('sendTransaction')).toBe(sends);
    });
  }

  test('a swap never seen landed: once its follow ends, the buyer checks his wallet, and no success screen ever shows', async ({ page }) => {
    test.setTimeout(180_000);
    const world = await ready(page);
    // no confirmed status and no history row, ever
    world.unseenReads = 1_000_000;
    await swapButton(page).click();
    await expect.poll(() => world.sent.length).toBe(1);
    const alert = page.getByRole('alert');
    for (let i = 0; i < 2_000 && (await alert.count()) === 0; i++) {
      expect(await page.locator('.result-title').count()).toBe(0);
      await page.clock.runFor(100);
    }
    await expect(alert).toHaveText(SENT_UNKNOWN);
    await expect(page.locator('.result-title')).toHaveCount(0);
    await expect(page.locator('.receipt')).toHaveCount(0);
    await page.locator('details.error-details summary').click();
    await expect(page.locator('details.error-details .error-code')).toHaveText('Code: not-seen');
    // the first send and its three resends, every status read spent
    expect(world.count('sendTransaction')).toBe(4);
    expect(world.count('getSignatureStatuses')).toBe(30);
  });

  test('a blockhash the RPC learns a second later (the wallet’s, ahead of it): sent on the second ask', async ({ page }) => {
    const world = await ready(page);
    world.blockhashes.delete(BLOCKHASH);
    await swapButton(page).click();
    await expect.poll(() => world.count('sendTransaction')).toBe(1);
    world.blockhashes.add(BLOCKHASH);
    await page.clock.runFor(1_000);
    await expect.poll(() => world.sent.length).toBe(1);
    const sent = getTransactionDecoder().decode(world.sent[0]!);
    expect(getCompiledTransactionMessageDecoder().decode(sent.messageBytes).lifetimeToken).toBe(BLOCKHASH);
  });

  test('a Phantom-like wallet’s bytes not seen at first: sent again as they are, its blockhash in them, never failed on the blockhash built', async ({ page }) => {
    const world = await ready(page, 'phantom-like');
    // the blockhash built is gone by the send: only the wallet's is known
    world.blockhashes.delete(BLOCKHASH);
    // not seen at the first six status reads (0.4 to 2.4 s), nor in the history until then
    world.unseenReads = 6;
    await swapButton(page).click();
    await expect.poll(() => world.sent.length).toBe(1);
    // each status read's timer is set once the read before it is answered: the clock moved 100 ms
    // at a time, the page's answers read in between, until the result shows
    const shown = async () => (await page.locator('.receipt').count()) > 0;
    await expect
      .poll(
        async () => {
          if (await shown()) return true;
          await page.clock.runFor(100);
          return shown();
        },
        { intervals: [20] },
      )
      .toBe(true);
    expect(world.count('getSignatureStatuses')).toBeGreaterThanOrEqual(6);
    // the first send with the preflight on, each resend (every 2 s while not seen) without it: the
    // same bytes, the wallet's message and blockhash, its signature and T's
    const sends = world.rpcCalls.filter((c) => c.method === 'sendTransaction');
    expect(sends.length).toBeGreaterThanOrEqual(2);
    expect(sends.map((c) => (c.params[1] as { skipPreflight: boolean }).skipPreflight)).toEqual([false, ...sends.slice(1).map(() => true)]);
    for (const resend of sends.slice(1)) expect(resend.params[0]).toBe(sends[0]!.params[0]);
    expect(world.sent).toHaveLength(sends.length);
    const [asked] = await signatures(page);
    const returned = getTransactionDecoder().decode(new Uint8Array(asked!.signed!));
    for (const wire of world.sent) {
      const tx = getTransactionDecoder().decode(wire);
      expect(Buffer.from(tx.messageBytes).equals(Buffer.from(returned.messageBytes))).toBe(true);
      expect(getCompiledTransactionMessageDecoder().decode(tx.messageBytes).lifetimeToken).toBe(REFRESHED_BLOCKHASH);
      expect(Object.values(tx.signatures).every((sig) => sig !== null)).toBe(true);
    }
    // landed: its result, never "failed"
    await expect(page.locator('.receipt > div', { hasText: 'Reward' }).last()).toContainText('No reward');
    await expect(page.getByRole('alert')).toHaveCount(0);
  });

  test('refused by the proxy’s caps (429): it forwarded nothing, the buyer swaps again', async ({ page }) => {
    const world = await ready(page);
    world.rpc = (m) => (m === 'sendTransaction' ? { status: 429, body: { jsonrpc: '2.0', id: null, error: { code: -32005, message: 'Fade Swap is busy' } } } : undefined);
    await swapButton(page).click();
    await expect(page.getByRole('alert')).toHaveText(`${BUSY} ${SWAP_AGAIN_SOON}`);
    // the one "nothing has been sent" with a signature: the wallet signed once, the page asked the
    // proxy to send once, and the proxy's caps answered before forwarding it anywhere
    expect(await signatures(page)).toHaveLength(1);
    expect(world.count('sendTransaction')).toBe(1);
    expect(world.sent).toHaveLength(0);
    await offeredAgain(page);
  });
});
