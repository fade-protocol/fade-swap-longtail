// The dev server's simulation, screen by screen, on desktop and phone (page and layout specs): the
// token sheet, the amount, the quote that refreshes on the clock, the reward shape kept across
// reloads, the history, and on each of them copy that follows wording.md and a page that never
// scrolls sideways. Prices come from e2e/jupiter.ts's table; the page's clock starts at T0.
import type { Page } from '@playwright/test';
import { T0, expect, test } from './fixtures.ts';
import { SOL_MINT, TOKENS, USDC_MINT, serveJupiter, type FixtureToken } from './jupiter.ts';
import { copyFindings, sideScroll } from './screen.ts';
import { TEST_WALLET_NAME, installTestWallet } from './wallet.ts';

// "Today" and "Yesterday" are read in the browser's own time zone: one zone, the same days every run
test.use({ timezoneId: 'UTC' });

const amountOut = (page: Page) => page.locator('.amount-out');
const payButton = (page: Page) => page.getByRole('button', { name: /^Pay with \S+, change token$/ });
const receiveButton = (page: Page) => page.getByRole('button', { name: /^Receive \S+, change token$/ });
const shapeButton = (page: Page, share: string) => page.getByRole('group', { name: 'Share of your swap that can come back' }).getByRole('button', { name: new RegExp(`^${share} back`) });
const rewardNote = (page: Page) => page.locator('.reward [aria-live]');
/** The amount typed: the field starts empty (founders, 9 December 2026). */
const typeAmount = (page: Page, amount = '100') => page.locator('#pay-amount').fill(amount);

/** The screen as the buyer sees it now: no rule broken, nothing wider than the viewport. */
async function screenHolds(page: Page) {
  expect(await copyFindings(page)).toEqual([]);
  expect(await sideScroll(page)).toBe(0);
}

async function connect(page: Page) {
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByRole('dialog', { name: 'Connect a wallet' }).getByRole('button', { name: new RegExp(TEST_WALLET_NAME) }).click();
  await expect(page.getByRole('dialog', { name: 'Connect a wallet' })).toBeHidden();
}

test('the swap screen on the fixed clock: empty until an amount is typed, then priced; the footer on T0, clean copy', async ({ page }) => {
  await serveJupiter(page);
  await page.goto('/');
  // nothing typed: an empty field under "0.0", no quote, no odds, no reward fee; the shares still there, 100% by default
  const input = page.locator('#pay-amount');
  await expect(input).toHaveValue('');
  await expect(input).toHaveAttribute('placeholder', '0.0');
  await expect(rewardNote(page)).toHaveText('Enter an amount to see your reward.');
  await expect(amountOut(page)).toHaveText('0');
  await expect(page.locator('.shape-odds')).toHaveCount(0);
  await expect(page.locator('.tx-fee')).toHaveText('');
  await expect(page.getByText(/Reward fee/)).toHaveCount(0);
  await expect(shapeButton(page, '100%')).toHaveAttribute('aria-pressed', 'true');
  await expect(shapeButton(page, '100%')).toHaveAccessibleName('100% back');
  await expect(page.locator('.main-button')).toHaveText('Connect wallet');
  await screenHolds(page);
  // a share can be picked before any amount
  await shapeButton(page, '50%').click();
  await expect(shapeButton(page, '50%')).toHaveAttribute('aria-pressed', 'true');

  await typeAmount(page);
  await expect(amountOut(page)).toHaveText('0.5000');
  await expect(page.locator('.shape-odds')).toHaveCount(4);
  await expect(shapeButton(page, '50%')).toHaveAccessibleName(/^50% back, 1 in [\d.]+$/);
  await expect(page.locator('.tx-fee')).toHaveText('Reward fee 1.00 USDC');
  await expect(page.locator('.reward-usdc')).toHaveText('+50.00 USDC');
  // paying USDC, the line under the amount says the fee on top and the total
  await expect(page.locator('.card-sub').first()).toHaveText('+ 1.00 USDC reward fee · 101.00 USDC in total');
  await expect(page.locator('.site-footer')).toContainText(`© ${new Date(T0).getUTCFullYear()} Fade`);
  await screenHolds(page);
  await page.getByRole('button', { name: 'How rewards work' }).click();
  const how = page.getByRole('dialog', { name: 'How rewards work' });
  await expect(how).toBeVisible();
  // the entry's cost as the terms of use word it (public/terms.html, src/legal.test.ts)
  await expect(how).toContainText('That cost is paid in USDC from your wallet in the same transaction, and it is shown on its own line before you sign.');
  await screenHolds(page);
});

test('the token sheet lists the popular tokens, searches, picks, and swaps the sides when both would match', async ({ page }) => {
  const calls: string[] = [];
  await serveJupiter(page, { calls });
  await page.goto('/');
  await typeAmount(page);
  await expect(amountOut(page)).toHaveText('0.5000');

  await payButton(page).click();
  const sheet = page.getByRole('dialog', { name: 'You pay' });
  const rows = sheet.locator('.token-list .row');
  await expect(rows).toHaveCount(TOKENS.length);
  await expect(rows.first()).toContainText('USDC');
  await expect(rows.first()).toContainText('Selected');
  await screenHolds(page);

  await sheet.getByLabel('Search tokens').fill('zzz');
  await expect(sheet.getByText('No token found.')).toBeVisible();
  await expect(rows).toHaveCount(0);

  await sheet.getByLabel('Search tokens').fill('ju');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('Jupiter');
  expect(calls).toContain('/tokens/v2/search?query=ju');
  await rows.click();
  await expect(sheet).toBeHidden();

  // 100 JUP at 0.5 USD for SOL at 200 USD
  await expect(payButton(page)).toHaveAccessibleName('Pay with JUP, change token');
  await expect(amountOut(page)).toHaveText('0.2500');
  await expect(page.locator('.card-sub').first()).toHaveText('≈ $50.00');

  // picking for one side the token of the other swaps the two
  await receiveButton(page).click();
  await page.getByRole('dialog', { name: 'You receive' }).locator('.token-list .row').filter({ hasText: 'Jupiter' }).click();
  await expect(payButton(page)).toHaveAccessibleName('Pay with SOL, change token');
  await expect(receiveButton(page)).toHaveAccessibleName('Receive JUP, change token');
  // 100 SOL is 20,000 USD: 40,000 JUP
  await expect(amountOut(page)).toHaveText('40,000.00');
  await screenHolds(page);
});

test('the amount: what can be typed, the smallest swap, an empty field, the balance and MAX', async ({ page }) => {
  await serveJupiter(page);
  await installTestWallet(page);
  await page.goto('/');
  const input = page.locator('#pay-amount');

  await input.fill('250');
  await expect(amountOut(page)).toHaveText('1.2500');
  await expect(page.locator('.card-sub').first()).toHaveText('+ 2.50 USDC reward fee · 252.50 USDC in total');

  // the simulated minimum cost is mainnet's 0.01 USDC (Fade: Spec 10 D18), so swaps from 1 USD
  await input.fill('0.5abc');
  await expect(input).toHaveValue('0.5');
  // not an error: the smallest swap, and one tap to it
  await expect(rewardNote(page)).toHaveText('Swaps start at 1.00 USD.Use 1.00 USD');
  await expect(page.locator('.reward .warn')).toHaveCount(0);
  await page.getByRole('button', { name: 'Use 1.00 USD' }).click();
  await expect(input).toHaveValue('1');
  await expect(page.locator('.reward-usdc')).toBeVisible();
  await expect(page.locator('.tx-fee')).toHaveText('Reward fee 0.01 USDC');

  // paying SOL: the same tap fills the amount of SOL the minimum is
  await payButton(page).click();
  await page.getByRole('dialog', { name: 'You pay' }).locator('.token-list .row').filter({ hasText: 'Wrapped SOL' }).click();
  await input.fill('0.001');
  await expect(rewardNote(page)).toContainText('Swaps start at 1.00 USD.');
  await page.getByRole('button', { name: 'Use 1.00 USD' }).click();
  await expect(input).toHaveValue('0.005');
  await expect(page.locator('.reward-usdc')).toBeVisible();
  await page.getByRole('button', { name: 'Switch the two tokens' }).click();
  await expect(payButton(page)).toHaveAccessibleName('Pay with USDC, change token');

  await input.fill('');
  await expect(rewardNote(page)).toHaveText('Enter an amount to see your reward.');
  await expect(amountOut(page)).toHaveText('0');

  // the simulated wallet holds 250 USDC, and the reward chance's 1 % comes on top
  await connect(page);
  const main = page.locator('.main-button');
  await input.fill('300');
  await expect(main).toHaveText('Not enough USDC');
  await expect(main).toBeDisabled();
  await input.fill('248');
  await expect(main).toHaveText('Not enough USDC (incl. 1% reward fee)');
  await page.getByRole('button', { name: 'MAX' }).click();
  await expect(input).toHaveValue('247.52');
  await expect(main).toHaveText('Swap');
  await expect(main).toBeEnabled();
  await screenHolds(page);
});

test("MAX with the founder's balance: the field reads to the cent, the line under it adds the fee up to the balance", async ({ page }) => {
  // 11 December 2026: 239.757056 USDC held read "Balance 239.76", and MAX filled 237.383223 with nothing saying why
  await serveJupiter(page);
  const { address } = await installTestWallet(page);
  await page.addInitScript(([k, usdc]) => localStorage.setItem(k, JSON.stringify({ [usdc]: 239.757056 })), [`swapback.sim.balances.v2.${address}`, USDC_MINT]);
  await page.goto('/');
  await connect(page);
  const input = page.locator('#pay-amount');
  const main = page.locator('.main-button');

  // the balance rounded down, never more than held
  await expect(page.locator('.balance-text')).toHaveText('Balance 239.75 USDC');
  await page.getByRole('button', { name: 'MAX' }).click();
  await expect(input).toHaveValue('237.38');
  // the swap, its reward fee on top to the unit (never rounded up), and the total within the balance
  await expect(page.locator('.card-sub').first()).toHaveText('+ 2.3738 USDC reward fee · 239.7538 USDC in total');
  await expect(page.locator('.tx-fee')).toHaveText('Reward fee 2.3738 USDC');
  await expect(main).toHaveText('Swap');
  await expect(main).toBeEnabled();

  // the balance as shown, typed by hand: short by the fee, said so
  await input.fill('239.75');
  await expect(main).toHaveText('Not enough USDC (incl. 1% reward fee)');
  await screenHolds(page);
});

test.describe('on the paused clock', () => {
  // the refresh is the app's own timer: only the test moves the clock, so it fires exactly a minute
  // after the page mounted, whatever the machine's pace (e2e/fixtures.ts)
  test.use({ clock: 'paused' });

  /** The page's clock, in milliseconds since T0. */
  const elapsed = (page: Page) => page.evaluate((t0) => Date.now() - t0, T0);

  /** Moves the paused clock to `at` milliseconds after T0. */
  async function runTo(page: Page, at: number) {
    await page.clock.runFor(at - (await elapsed(page)));
  }

  /** Moves the paused clock 100 ms at a time until `done` holds (the quote waits on a timer of its own). */
  async function runUntil(page: Page, done: () => Promise<boolean>) {
    await expect
      .poll(async () => {
        if (await done()) return true;
        await page.clock.runFor(100);
        return done();
      })
      .toBe(true);
  }

  /**
   * The simulation with SOL's price the test moves, the default swap typed and quoted at T0, and
   * the page's price asks counted: the baseline is the first load's own (the dev server's
   * StrictMode runs an effect twice).
   */
  async function priced(page: Page) {
    const world = { solPrice: 200 };
    const table = (): readonly FixtureToken[] => TOKENS.map((t) => (t.id === SOL_MINT ? { ...t, usdPrice: world.solPrice } : t));
    const calls: string[] = [];
    await serveJupiter(page, { tokens: table, calls });
    // the two tokens on screen, asked again by their mints (src/refresh.ts PRICE_REFRESH_MS)
    const pair = `/tokens/v2/search?query=${encodeURIComponent(`${USDC_MINT},${SOL_MINT}`)}`;
    // every ask, counted in the page as fetch is called: the refresh calls it in the timer's own task,
    // so once the clock has moved the count is final, with no request still on its way to a route
    await page.addInitScript((path) => {
      const w = window as unknown as { __pairAsks: number };
      w.__pairAsks = 0;
      const fetch = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input), location.href);
        if (`${url.pathname}${url.search}` === path) w.__pairAsks += 1;
        return fetch(input, init);
      };
    }, pair);
    const asks = () => page.evaluate(() => (window as unknown as { __pairAsks: number }).__pairAsks);
    const answered = () => calls.filter((c) => c === pair).length;

    await page.goto('/');
    await typeAmount(page);
    await runUntil(page, async () => (await amountOut(page).textContent()) === '0.5000');
    // the quote landed this long after T0: its own refresh is two minutes after that
    const quotedAt = await elapsed(page);
    const before = await asks();
    expect(before).toBeGreaterThan(0);
    await expect.poll(answered).toBe(before);
    return { world, asks, answered, before, quotedAt };
  }

  /** The page hidden (another tab, the phone in its wallet app) or seen again, as the browser says it. */
  const setVisibility = (page: Page, state: 'hidden' | 'visible') =>
    page.evaluate((s) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s });
      document.dispatchEvent(new Event('visibilitychange'));
    }, state);

  test('prices refresh once a minute on the clock without a new quote; the quote refreshes every two minutes', async ({ page }) => {
    const { world, asks, answered, before, quotedAt } = await priced(page);
    // the typing delay: no quote sooner than 500 ms after the keystroke (src/refresh.ts QUOTE_DELAY_MS)
    expect(quotedAt).toBeGreaterThanOrEqual(500);

    world.solPrice = 250;
    await runTo(page, 59_999);
    expect(await asks()).toBe(before);
    await expect(amountOut(page)).toHaveText('0.5000');

    await runTo(page, 60_000);
    expect(await asks()).toBe(before + 1);
    await expect.poll(answered).toBe(before + 1);
    // the new price alone asks no quote: the quote on screen stays until its own refresh
    await runTo(page, quotedAt + 119_000);
    await expect(amountOut(page)).toHaveText('0.5000');
    expect(await asks()).toBe(before + 1);

    // and the next price a minute later, not sooner
    await runTo(page, 119_999);
    expect(await asks()).toBe(before + 1);
    await runTo(page, 120_000);
    expect(await asks()).toBe(before + 2);
    await expect.poll(answered).toBe(before + 2);

    // the quote's own refresh, two minutes after it landed, at the new price
    await runTo(page, quotedAt + 120_000);
    await runUntil(page, async () => (await amountOut(page).textContent()) === '0.4000');
    expect(await elapsed(page)).toBeGreaterThanOrEqual(quotedAt + 120_000);
    await expect(page.locator('.card-sub').nth(1)).toHaveText('≈ $100.00');
    // the renders the new quote caused asked nothing more
    expect(await asks()).toBe(before + 2);
  });

  test('a hidden page asks nothing: no price, no quote, then one of each when it is seen again', async ({ page }) => {
    const { world, asks, answered, before, quotedAt } = await priced(page);
    await setVisibility(page, 'hidden');
    world.solPrice = 250;
    // ten minutes hidden: no price asked, the quote on screen as it was
    await runTo(page, 600_000);
    expect(await asks()).toBe(before);
    await expect(amountOut(page)).toHaveText('0.5000');

    // seen again: the prices asked once at once, the overdue quote asked again
    await setVisibility(page, 'visible');
    await expect.poll(asks).toBe(before + 1);
    await expect.poll(answered).toBe(before + 1);
    const back = await elapsed(page);
    // then on their own periods from there: the next price a minute later, not sooner
    await runTo(page, back + 59_999);
    expect(await asks()).toBe(before + 1);
    await runTo(page, back + 60_000);
    expect(await asks()).toBe(before + 2);
    // the quote, asked on return or at its next refresh, follows the new price
    await runTo(page, back + 120_000 + 1_000);
    await expect(amountOut(page)).toHaveText('0.4000');
    expect(quotedAt).toBeLessThan(back);
  });
});

// Since D18 (founders, 15 December 2026) only a token the swap cannot move is refused: here a
// Token-2022 token with an active transfer hook, as the simulation gives it (engine/simulated.ts
// `SIM_TOKEN2022_KEY`). A thin, unverified or flagged token is swapped (simulated-token-risk.e2e.ts).
test('a token Fade Swap cannot move: marked in the token sheet, one line with its "Why?", USDC in one tap, another token from the button', async ({ page }) => {
  const hook: FixtureToken = { id: 'HooKxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', symbol: 'HOOK', name: 'Hook Token', decimals: 6, usdPrice: 1, liquidity: 12_000_000, isVerified: true, tags: [] };
  await installTestWallet(page);
  await serveJupiter(page, { tokens: () => [...TOKENS, hook] });
  await page.addInitScript((mint) => localStorage.setItem('swapback.sim.token2022', JSON.stringify({ [mint]: { refusal: 'transferHook' } })), hook.id);
  await page.goto('/');
  await typeAmount(page);
  await expect(amountOut(page)).toHaveText('0.5000');

  // the token sheet: "Not supported", with the reason in a few words, and still a row the buyer can pick
  await receiveButton(page).click();
  const sheet = page.getByRole('dialog', { name: 'You receive' });
  const row = sheet.locator('.token-list .row').filter({ hasText: 'Hook Token' });
  await expect(row).toContainText('Not supported');
  await expect(row).toContainText('Runs a transfer hook');
  await screenHolds(page);
  await row.click();

  // USDC to HOOK: the line, and no "USDC instead" (the other side is USDC already)
  const notice = page.locator('.notice-row');
  await expect(notice).toHaveText(/HOOK isn’t supported on Fade Swap\.\s*Why\?/);
  await expect(page.getByRole('button', { name: /USDC instead/ })).toHaveCount(0);
  await notice.click();
  const why = page.getByRole('dialog', { name: 'Why can’t I swap this?' });
  await expect(why).toContainText('Fade Swap lets you swap any token it can move.');
  await expect(why).toContainText('HOOK runs its issuer’s own program on every transfer (a transfer hook).');
  await expect(why).toContainText('Nothing left your wallet.');
  await screenHolds(page);
  await why.getByRole('button', { name: 'Close' }).click();
  await expect(why).toBeHidden();

  // SOL to HOOK: USDC on the refused side in one tap
  await payButton(page).click();
  await page.getByRole('dialog', { name: 'You pay' }).locator('.token-list .row').filter({ hasText: 'Wrapped SOL' }).click();
  await expect(notice).toContainText('HOOK isn’t supported on Fade Swap.');
  await page.getByRole('button', { name: 'Receive USDC instead' }).click();
  await expect(receiveButton(page)).toHaveAccessibleName('Receive USDC, change token');
  await expect(notice).toHaveCount(0);
  await expect(page.locator('.reward-usdc')).toBeVisible();

  // connected, the main button opens the token sheet of the refused side
  await receiveButton(page).click();
  await page.getByRole('dialog', { name: 'You receive' }).locator('.token-list .row').filter({ hasText: 'Hook Token' }).click();
  await connect(page);
  await page.locator('.main-button', { hasText: 'Choose another token' }).click();
  await expect(page.getByRole('dialog', { name: 'You receive' })).toBeVisible();
});

test('a default share too small for the swap gives way silently; a picked one says so, and its cap is in a sheet that offers the amount that fits', async ({ page }) => {
  await serveJupiter(page);
  await page.goto('/');
  // the simulation's 100% back covers swaps up to 500 USD, 50% back up to 1,000 USD; 100% is the default
  await typeAmount(page, '600');
  await expect(amountOut(page)).toHaveText('3.0000');
  const full = shapeButton(page, '100%');
  // the default: the largest share that covers the swap is used and highlighted, nothing said, never an error
  await expect(shapeButton(page, '50%')).toHaveAttribute('aria-pressed', 'true');
  await expect(full).toHaveAttribute('aria-pressed', 'false');
  await expect(rewardNote(page)).not.toContainText('limited to');
  await expect(page.locator('.reward .warn')).toHaveCount(0);
  await expect(page.locator('.main-button')).toHaveText('Connect wallet');
  await expect(page.locator('.reward-usdc')).toHaveText('+300.00 USDC');
  await screenHolds(page);

  // picked by the buyer: the swap still goes ahead, at the best share, and a discreet note says which
  await typeAmount(page, '100');
  await full.click();
  await expect(full).toHaveAttribute('aria-pressed', 'true');
  await typeAmount(page, '600');
  await expect(amountOut(page)).toHaveText('3.0000');
  await expect(shapeButton(page, '50%')).toHaveAttribute('aria-pressed', 'true');
  await expect(full).toHaveAttribute('aria-pressed', 'false');
  await expect(full).toHaveAccessibleName(/^100% back, 1 in [\d.]+, limited to swaps up to 500\.00 USD right now$/);
  await expect(full).toContainText(/1 in [\d.]+/);
  await expect(full).not.toContainText('up to');
  await expect(rewardNote(page)).toContainText('100% back is limited to swaps up to 500.00 USD right now, so this one uses 50% back.');
  await screenHolds(page);

  await full.click();
  const sheet = page.getByRole('dialog', { name: '100% back' });
  await expect(sheet).toContainText('100% back covers swaps up to 500.00 USD right now. The limit grows with Fade’s vault.');
  await expect(sheet.getByRole('button', { name: 'Keep 50% back' })).toBeVisible();
  await screenHolds(page);
  // Escape closes it, and the focus goes back to the share that opened it
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
  await expect(full).toBeFocused();
  await full.click();
  await sheet.getByRole('button', { name: 'Swap 500.00 USD instead' }).click();
  await expect(sheet).toBeHidden();
  await expect(page.locator('#pay-amount')).toHaveValue('500');
  await expect(full).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.reward-usdc')).toHaveText('+500.00 USDC');

  // above every share's cap: the swap goes through, covered in part, said in one neutral line
  await typeAmount(page, '6000');
  await expect(rewardNote(page)).toContainText('Fade’s vault covers the first 5,000.00 USD of this swap.');
  await expect(shapeButton(page, '10%')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.reward .warn')).toHaveCount(0);
  await typeAmount(page, '500');

  // the fee's line in the details explains itself
  await page.locator('.tx-details summary').click();
  await expect(page.locator('.tx-fee')).toHaveText('Reward fee 5.00 USDC');
  await expect(page.locator('.tx-rows > div', { hasText: 'Reward fee' }).first()).toContainText('5.00 USDC (1%)');
  await page.getByRole('button', { name: 'About the reward fee' }).click();
  const fee = page.getByRole('dialog', { name: 'Reward fee' });
  await expect(fee).toContainText('1% of your swap, paid in USDC in the same transaction. It is your entry for the reward above. It goes to the Fade protocol, which pays rewards from its vault. Fade Swap keeps none of it.');
  await screenHolds(page);
});

test('the reward share the buyer picks is kept across reloads; 100% until he picks one', async ({ page }) => {
  await serveJupiter(page);
  await page.goto('/');
  await typeAmount(page);
  await expect(amountOut(page)).toHaveText('0.5000');
  await expect(shapeButton(page, '100%')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.reward-usdc')).toHaveText('+100.00 USDC');
  // the default is never stored
  expect(await page.evaluate(() => localStorage.getItem('swapback.share.v2.device'))).toBeNull();

  await shapeButton(page, '50%').click();
  await expect(shapeButton(page, '50%')).toHaveAttribute('aria-pressed', 'true');
  await page.reload();
  await expect(page.locator('#pay-amount')).toHaveValue('');
  await expect(shapeButton(page, '50%')).toHaveAttribute('aria-pressed', 'true');
  await typeAmount(page);
  await expect(page.locator('.reward-usdc')).toHaveText('+50.00 USDC');

  await shapeButton(page, '10%').click();
  await page.reload();
  await typeAmount(page);
  await expect(amountOut(page)).toHaveText('0.5000');
  await expect(shapeButton(page, '10%')).toHaveAttribute('aria-pressed', 'true');
  await expect(shapeButton(page, '100%')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.reward-usdc')).toHaveText('+10.00 USDC');
  expect(JSON.parse((await page.evaluate(() => localStorage.getItem('swapback.share.v2.device')))!)).toMatchObject({ chosen: 'tenth' });
});

test('the earlier random draws (swapback.shape.*) are not read: 100% for a device that only had one', async ({ page }) => {
  await serveJupiter(page);
  await page.addInitScript(() => localStorage.setItem('swapback.shape.device', JSON.stringify({ defaultShape: 'quarter', chosen: 'quarter' })));
  await page.goto('/');
  await expect(shapeButton(page, '100%')).toHaveAttribute('aria-pressed', 'true');
  await expect(shapeButton(page, '25%')).toHaveAttribute('aria-pressed', 'false');
});

test('the history groups swaps by day, totals them, and filters the rewarded ones', async ({ page }) => {
  await serveJupiter(page);
  const { address } = await installTestWallet(page);
  const HOUR = 3_600_000;
  const entry = (id: string, at: number, swapUsd: number, rewardUsdc: number) => ({
    id,
    at,
    legsKnown: true,
    paySymbol: 'USDC',
    payDecimals: 2,
    inAmount: swapUsd,
    receiveSymbol: 'SOL',
    receiveDecimals: 4,
    outAmount: swapUsd / 200,
    swapUsd,
    shape: 'half',
    odds: 52,
    outcome: rewardUsdc > 0 ? 'cameBack' : 'didNotComeBack',
    rewardUsdc,
    proofUrl: null,
    points: 0,
  });
  const history = [
    entry('aaaaaaaa-0000-4000-8000-000000000001', T0 - HOUR, 100, 0),
    entry('aaaaaaaa-0000-4000-8000-000000000002', T0 - 26 * HOUR, 200, 100),
    entry('aaaaaaaa-0000-4000-8000-000000000003', T0 - 120 * HOUR, 60, 0),
  ];
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [`swapback.sim.history.${address}`, JSON.stringify(history)] as const);
  await page.goto('/');
  await connect(page);
  await page.getByRole('button', { name: /^Wallet / }).click();
  await page.getByRole('menuitem', { name: 'History' }).click();

  await expect(page.getByRole('heading', { level: 1, name: 'History' })).toBeVisible();
  const summary = page.locator('.history-summary');
  await expect(summary).toContainText('3swaps');
  await expect(summary).toContainText('360 USDswapped');
  await expect(summary).toContainText('100 USDCrewarded');
  // the entries' protocol share as points (records from before 14 December 2026 carry none of
  // their own): 2 % of 3.60 USDC of fees, 1 point per 0.01 USDC
  await expect(summary).toContainText('7.20points');
  await expect(page.locator('.history-points')).toHaveText(['+2.00 points', '+4.00 points', '+1.20 points']);
  await expect(page.locator('.history-day-title')).toHaveText(['Today', 'Yesterday', 'Nov 26, 2026']);
  const rows = page.locator('.history-row');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText('100.00 USDC → 0.5000 SOL');
  await expect(rows.nth(0)).toContainText('50% back, 1 in 52 · 1 h ago');
  await expect(rows.nth(1)).toContainText('+100.00 USDC');
  await expect(rows.nth(1)).toContainText('1 day ago');
  await expect(rows.nth(2)).toContainText('5 days ago');
  await screenHolds(page);

  await page.getByRole('group', { name: 'Show' }).getByRole('button', { name: 'Rewarded' }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('200.00 USDC → 1.0000 SOL');

  await page.getByRole('button', { name: 'Back to swap' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Win your swap back.' })).toBeVisible();
});

test('a swap, its result and its share card fit the screen', async ({ page }) => {
  await serveJupiter(page);
  await installTestWallet(page);
  await page.addInitScript(() => localStorage.setItem('swapback.sim', JSON.stringify({ outcome: 'comesBack', delay: 'instant' })));
  await page.goto('/');
  await connect(page);
  await typeAmount(page);
  await page.getByRole('button', { name: 'Swap', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Swap rewarded' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Done' })).toBeEnabled();
  await screenHolds(page);
  await page.getByRole('button', { name: 'Share card' }).click();
  await expect(page.getByRole('dialog', { name: 'Share card' }).getByRole('img')).toBeVisible();
  await screenHolds(page);
});

test('the screen checks bite: a planted unbacked claim, em dash and wide element are each found', async ({ page }) => {
  await serveJupiter(page);
  await page.goto('/');
  await typeAmount(page);
  await expect(amountOut(page)).toHaveText('0.5000');
  await screenHolds(page);
  await page.evaluate(() => {
    const p = document.createElement('p');
    p.textContent = 'Audited — win a free swap';
    p.style.width = '4000px';
    document.body.append(p);
  });
  expect(await copyFindings(page)).toEqual([
    'a claim the app cannot back ("Audited"): Audited — win a free swap',
    'an em dash ("—"): Audited — win a free swap',
  ]);
  expect(await sideScroll(page)).toBeGreaterThan(0);
});
