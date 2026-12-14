// The swap screen at a phone's widths (the Saga's WebView is 393 to 412 CSS px, the narrowest phones
// 320): the balance of the token paid with and its MAX show and work as on desktop, a balance read
// that fails is said and read again (the retry, the page coming back from the wallet app), and
// nothing the desktop shows is cut, hidden or out of a finger's reach. Measured from the page, not
// pictures. Founder's report, 9 December 2026.
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { SOL_MINT, TOKENS, USDC_MINT, serveJupiter, type FixtureToken } from './jupiter.ts';
import { sideScroll } from './screen.ts';
import { TEST_WALLET_NAME, installTestWallet } from './wallet.ts';

const BALANCES_FAIL_KEY = 'swapback.sim.balancesFail';
const balancesKey = (owner: string) => `swapback.sim.balances.v2.${owner}`;
const LONG: FixtureToken = { id: 'LoNGxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', symbol: 'SUPERLONGSYM', name: 'A token with a long symbol', decimals: 6, usdPrice: 0.01, liquidity: 90_000_000, isVerified: true, tags: [] };

const PHONES = [
  { width: 320, height: 640 },
  { width: 360, height: 800 },
  { width: 412, height: 915 },
] as const;

const phone = (viewport: { width: number; height: number }) => ({ viewport, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

const balanceLine = (page: Page) => page.locator('.card').first().locator('.card-top');
const maxButton = (page: Page) => page.getByRole('button', { name: 'MAX' });
const input = (page: Page) => page.locator('#pay-amount');

async function connect(page: Page) {
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByRole('dialog', { name: 'Connect a wallet' }).getByRole('button', { name: new RegExp(TEST_WALLET_NAME) }).click();
  await expect(page.getByRole('dialog', { name: 'Connect a wallet' })).toBeHidden();
}

/** The element's box, asserted inside the viewport's width. */
async function boxInView(page: Page, selector: ReturnType<Page['locator']>) {
  const box = await selector.boundingBox();
  expect(box).not.toBeNull();
  const width = page.viewportSize()!.width;
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(width);
  return box!;
}

/** Whether an element's text overflows its own box (cut by an ellipsis or a scroll). */
const overflows = (selector: ReturnType<Page['locator']>) => selector.evaluate((el) => el.scrollWidth > el.clientWidth + 1);

for (const viewport of PHONES) {
  test.describe(`a phone ${viewport.width} px wide`, () => {
    test.use(phone(viewport));

    test('the balance and MAX show, MAX is a finger-sized target and fills the amount', async ({ page }) => {
      await serveJupiter(page);
      await installTestWallet(page);
      await page.goto('/');
      // no wallet: the place of the balance says how to see it
      await expect(balanceLine(page).getByRole('button', { name: 'Connect to see balance' })).toBeVisible();
      await connect(page);

      const line = balanceLine(page);
      await expect(line).toContainText('Balance 250.00 USDC');
      await expect(line.locator('.balance-text')).toBeVisible();
      expect(await overflows(line.locator('.balance-text'))).toBe(false);
      await expect(maxButton(page)).toBeVisible();
      const max = await boxInView(page, maxButton(page));
      expect(max.height).toBeGreaterThanOrEqual(44);
      expect(max.width).toBeGreaterThanOrEqual(44);
      // "You pay" and the balance never touch
      const label = (await line.locator('label').boundingBox())!;
      const balance = (await line.locator('.balance-text').boundingBox())!;
      expect(balance.x - (label.x + label.width)).toBeGreaterThanOrEqual(8);

      await input(page).fill('1');
      await maxButton(page).tap();
      // 250 USDC held, the 1 % entry on top
      await expect(input(page)).toHaveValue('247.52');
      await expect(page.locator('.main-button')).toHaveText('Swap');
      expect(await sideScroll(page)).toBe(0);
    });

    test('the field starts empty; under the minimum, one tap fills it; the default share gives way silently', async ({ page }) => {
      await serveJupiter(page);
      await page.goto('/');
      await expect(input(page)).toHaveValue('');
      await expect(input(page)).toHaveAttribute('placeholder', '0.0');
      await expect(page.locator('.shape-odds')).toHaveCount(0);
      await expect(page.locator('.shape')).toHaveCount(4);
      await expect(page.getByText(/Reward fee/)).toHaveCount(0);
      expect(await sideScroll(page)).toBe(0);

      await input(page).fill('0.5');
      await expect(page.locator('.reward-note')).toHaveText('Swaps start at 1.00 USD.');
      const fill = page.getByRole('button', { name: 'Use 1.00 USD' });
      await boxInView(page, fill);
      await fill.tap();
      await expect(input(page)).toHaveValue('1');
      await expect(page.locator('.shape-odds')).toHaveCount(4);
      await expect(page.locator('.tx-fee')).toHaveText('Reward fee 0.01 USDC');

      // 600 USD is over 100% back's cap: 50% back is used and highlighted, nothing said
      await input(page).fill('600');
      await expect(page.getByRole('group', { name: 'Share of your swap that can come back' }).getByRole('button', { name: /^50% back/ })).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator('.reward-usdc')).toHaveText('+300.00 USDC');
      await expect(page.locator('.reward-note')).toHaveCount(0);
      expect(await sideScroll(page)).toBe(0);
    });

    test('paying with SOL, MAX leaves SOL for the swap, as on desktop', async ({ page }) => {
      await serveJupiter(page);
      await installTestWallet(page);
      await page.goto('/');
      await connect(page);
      await page.getByRole('button', { name: 'Switch the two tokens' }).tap();
      await expect(page.getByRole('button', { name: 'Pay with SOL, change token' })).toBeVisible();
      await expect(balanceLine(page)).toContainText('Balance 1.8200 SOL');
      await maxButton(page).tap();
      // 1.82 SOL held, at least 0.01 SOL kept for the fee and the accounts the swap opens
      await expect(input(page)).toHaveValue('1.81');
    });

    test('the touch targets of the swap screen are 44 px', async ({ page }) => {
      await serveJupiter(page);
      await installTestWallet(page);
      await page.goto('/');
      for (const target of [page.getByRole('button', { name: 'Connect', exact: true }), page.getByRole('button', { name: /^Pay with / }), page.getByRole('button', { name: /^Receive / }), page.locator('.tx-details summary')]) {
        const box = await boxInView(page, target);
        expect(box.height).toBeGreaterThanOrEqual(44);
      }
      // the network chip: 28 px to the eye, a tap 8 px above or below it still lands on it
      const chip = page.locator('.sim-chip');
      const chipBox = await boxInView(page, chip);
      for (const y of [chipBox.y - 7, chipBox.y + chipBox.height + 7]) {
        expect(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('.sim-chip') != null, [chipBox.x + chipBox.width / 2, y] as const)).toBe(true);
      }
      await connect(page);
      const wallet = await boxInView(page, page.getByRole('button', { name: /^Wallet / }));
      // the address on one line: one line of the pill's own height
      expect(wallet.height).toBeGreaterThanOrEqual(44);
      expect(wallet.height).toBeLessThan(50);
      await input(page).fill('100');
      await expect(page.locator('.tx-fee')).toHaveText('Reward fee 1.00 USDC');
      // the summary on one line, its fee whole
      const summary = (await page.locator('.tx-details summary').boundingBox())!;
      expect(summary.height).toBeLessThan(50);
      // the short label at the narrowest widths still names the details for a screen reader
      await expect(page.locator('.tx-details summary')).toContainText(/Details/);
      expect(await page.locator('.tx-details summary').evaluate((el) => [...el.querySelectorAll('.tx-title > span')].some((s) => getComputedStyle(s).display !== 'none' && s.getAttribute('aria-hidden') !== 'true'))).toBe(true);
      expect(await sideScroll(page)).toBe(0);
    });
  });
}

// A touch screen wider than a phone (a tablet, the Saga held sideways at 915 px) gets the same
// 44 px targets: they follow the finger (pointer: coarse), not only the width.
test.describe('a touch screen wider than a phone', () => {
  test.use({ viewport: { width: 915, height: 412 }, hasTouch: true, isMobile: false, deviceScaleFactor: 2 });

  test('its targets are 44 px as on a phone', async ({ page }) => {
    await serveJupiter(page);
    await installTestWallet(page);
    await page.goto('/');
    await connect(page);
    for (const target of [page.getByRole('button', { name: /^Wallet / }), page.getByRole('button', { name: /^Pay with / }), page.getByRole('button', { name: /^Receive / }), maxButton(page), page.locator('.tx-details summary')]) {
      const box = await boxInView(page, target);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
    expect(await sideScroll(page)).toBe(0);
  });
});

test.describe('a balance read that fails, on a phone', () => {
  test.use(phone({ width: 393, height: 873 }));

  test('said with a retry, and read again when the buyer retries', async ({ page }) => {
    await serveJupiter(page);
    await installTestWallet(page);
    // every read fails until the test lets one through
    await page.addInitScript(([k]) => localStorage.setItem(k, '1000'), [BALANCES_FAIL_KEY]);
    await page.goto('/');
    await connect(page);
    const line = balanceLine(page);
    await expect(line).toContainText('Balance unavailable');
    await input(page).fill('100');
    // no balance read: no "Not enough" made up from it
    await expect(page.locator('.main-button')).toHaveText('Swap');
    const retry = line.getByRole('button', { name: 'Retry' });
    expect((await boxInView(page, retry)).height).toBeGreaterThanOrEqual(44);
    await page.evaluate(([k]) => localStorage.setItem(k, '0'), [BALANCES_FAIL_KEY]);
    await retry.tap();
    await expect(line).toContainText('Balance 250.00 USDC');
    await expect(maxButton(page)).toBeVisible();
  });

  test('read again when the page comes back from the wallet app', async ({ page }) => {
    await serveJupiter(page);
    await installTestWallet(page);
    await page.addInitScript(([k]) => localStorage.setItem(k, '1000'), [BALANCES_FAIL_KEY]);
    await page.goto('/');
    await connect(page);
    await expect(balanceLine(page)).toContainText('Balance unavailable');
    await page.evaluate(([k]) => {
      localStorage.setItem(k, '0');
      document.dispatchEvent(new Event('visibilitychange'));
    }, [BALANCES_FAIL_KEY]);
    await expect(balanceLine(page)).toContainText('Balance 250.00 USDC');
    await expect(maxButton(page)).toBeVisible();
  });

  test('one failed read is retried by itself', async ({ page }) => {
    await serveJupiter(page);
    await installTestWallet(page);
    await page.addInitScript(([k]) => {
      // once per page load: a reload keeps what the test left
      if (sessionStorage.getItem('seeded')) return;
      sessionStorage.setItem('seeded', '1');
      localStorage.setItem(k, '1');
    }, [BALANCES_FAIL_KEY]);
    await page.goto('/');
    await connect(page);
    // the backoff's first retry (engine/states.ts retryDelayMs), well inside the expect's deadline
    await expect(balanceLine(page)).toContainText('Balance 250.00 USDC');
    await expect(maxButton(page)).toBeVisible();
  });
});

test.describe('long numbers and symbols on the narrowest phone', () => {
  test.use(phone({ width: 320, height: 640 }));

  test('the amounts stay whole, a long symbol is cut instead, a long balance is put in short', async ({ page }) => {
    await serveJupiter(page, { tokens: () => [...TOKENS, LONG] });
    const { address } = await installTestWallet(page);
    await page.addInitScript(([k, usdc, sol, long]) => localStorage.setItem(k, JSON.stringify({ [usdc]: 1_234_567.12, [sol]: 98_765.4321, [long]: 1_234_567_890.12 })), [balancesKey(address), USDC_MINT, SOL_MINT, LONG.id]);
    await page.goto('/');
    await connect(page);

    await page.getByRole('button', { name: /^Pay with / }).tap();
    const sheet = page.getByRole('dialog', { name: 'You pay' });
    await sheet.getByLabel('Search tokens').fill('SUPER');
    await sheet.locator('.token-list .row').filter({ hasText: 'SUPERLONGSYM' }).tap();
    await expect(sheet).toBeHidden();
    const line = balanceLine(page);
    await expect(line).toContainText('Balance 1.2B SUPERLONGSYM');
    await expect(maxButton(page)).toBeVisible();
    await boxInView(page, maxButton(page));

    await input(page).fill('1234567.12');
    expect(await overflows(input(page))).toBe(false);
    await expect(page.locator('.amount-out')).not.toHaveText('0');
    expect(await overflows(page.locator('.amount-out'))).toBe(false);
    expect(await sideScroll(page)).toBe(0);
  });

  test('a capped share keeps its mark beside its figure, never over it', async ({ page }) => {
    await serveJupiter(page);
    const { address } = await installTestWallet(page);
    await page.addInitScript(([k, usdc]) => localStorage.setItem(k, JSON.stringify({ [usdc]: 100_000 })), [balancesKey(address), USDC_MINT]);
    await page.goto('/');
    await connect(page);
    // above every cap but the smallest share's (the simulation caps a reward at 500 USDC)
    await input(page).fill('3000');
    const capped = page.locator('.shape.capped');
    await expect(capped.first()).toBeVisible();
    for (const shape of await capped.all()) {
      const share = (await shape.locator('.shape-share').boundingBox())!;
      const mark = (await shape.locator('.shape-info').boundingBox())!;
      const button = (await shape.boundingBox())!;
      expect(mark.x).toBeGreaterThanOrEqual(share.x + share.width);
      expect(mark.x + mark.width).toBeLessThanOrEqual(button.x + button.width);
    }
  });
});
