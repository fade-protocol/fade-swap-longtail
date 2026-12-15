// Where a sheet sits on the screen (src/ui/Sheet.tsx, styles.css): on a phone a bottom sheet, the
// width of the screen, against its bottom edge; from 640 px a dialog in the middle of the window,
// whole inside it. Founder's report, 15 December 2026: on a desktop window the token picker opened a
// third of the way down, its bottom against the window's. Measured from the page, not pictures.
import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { serveJupiter } from './jupiter.ts';
import { TEST_WALLET_NAME, installTestWallet } from './wallet.ts';

const DESKTOPS = [
  { width: 1440, height: 900 },
  { width: 1700, height: 950 },
] as const;

/** The sheet once its entry motion (and its backdrop's) has ended. */
async function settled(sheet: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
  await expect(sheet).toBeVisible();
  await sheet.evaluate((el) => Promise.all([...el.getAnimations(), ...(el.parentElement?.getAnimations() ?? [])].map((a) => a.finished)));
  return (await sheet.boundingBox())!;
}

/** Whole inside the window, at least 16 px from each edge, centred both ways (to 2 px). */
async function centred(page: Page, sheet: Locator) {
  const { width, height } = page.viewportSize()!;
  const box = await settled(sheet);
  expect(box.y).toBeGreaterThanOrEqual(16);
  expect(box.y + box.height).toBeLessThanOrEqual(height - 16);
  expect(Math.abs(box.y + box.height / 2 - height / 2)).toBeLessThanOrEqual(2);
  expect(Math.abs(box.x + box.width / 2 - width / 2)).toBeLessThanOrEqual(2);
  // nothing in it cut by its own edge: the content fits, or scrolls inside it
  expect(await sheet.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(0);
}

/** Against the screen's bottom edge, the screen's width. */
async function bottomSheet(page: Page, sheet: Locator) {
  const { width, height } = page.viewportSize()!;
  const box = await settled(sheet);
  expect(Math.abs(box.y + box.height - height)).toBeLessThanOrEqual(1);
  expect(box.x).toBe(0);
  expect(box.width).toBe(width);
}

async function connect(page: Page) {
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Connect a wallet' });
  await sheet.getByRole('button', { name: new RegExp(TEST_WALLET_NAME) }).click();
  await expect(sheet).toBeHidden();
}

/** Each kind of sheet: the wallet's, the token picker (tall, its list scrolling inside), an explanation, a detail's, a token's own features (its fee's, its issuer's control). */
async function eachSheet(page: Page, check: (sheet: Locator) => Promise<void>) {
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  const wallet = page.getByRole('dialog', { name: 'Connect a wallet' });
  await check(wallet);
  await wallet.getByRole('button', { name: 'Close' }).click();
  await expect(wallet).toBeHidden();

  await connect(page);
  await page.getByRole('button', { name: /^Pay with \S+, change token$/ }).click();
  const picker = page.getByRole('dialog', { name: 'You pay' });
  await expect(picker.locator('.token-list .row').first()).toBeVisible();
  await check(picker);
  const sheetBox = (await picker.boundingBox())!;
  const listBox = (await picker.locator('.token-list').boundingBox())!;
  expect(listBox.y + listBox.height).toBeLessThanOrEqual(sheetBox.y + sheetBox.height);
  await picker.getByRole('button', { name: 'Close' }).click();
  await expect(picker).toBeHidden();

  await page.locator('#pay-amount').fill('100');
  await page.getByRole('button', { name: 'How rewards work' }).click();
  const how = page.getByRole('dialog', { name: 'How rewards work' });
  await check(how);
  await how.getByRole('button', { name: 'Close' }).click();
  await expect(how).toBeHidden();

  await page.locator('.tx-details summary').click();
  await page.getByRole('button', { name: 'About the reward fee' }).click();
  const fee = page.getByRole('dialog', { name: 'Reward fee' });
  await check(fee);
  await fee.getByRole('button', { name: 'Close' }).click();
  await expect(fee).toBeHidden();

  // JUP given an 8 % fee and a permanent delegate (beforeEach): its fee's sheet and its issuer's
  await page.getByRole('button', { name: /^Receive \S+, change token$/ }).click();
  await page.getByRole('dialog', { name: 'You receive' }).locator('.token-list .row').filter({ hasText: 'Jupiter' }).first().click();
  // a fee above 5 %: the token's risk sheet first (D18), placed like every sheet
  const risk = page.getByRole('dialog', { name: 'Before you swap JUP' });
  await check(risk);
  await risk.getByRole('button', { name: 'Continue with JUP' }).click();
  await expect(risk).toBeHidden();
  await page.locator('.fact-row.high').click();
  const tokenFee = page.getByRole('dialog', { name: 'Token transfer fee' });
  await check(tokenFee);
  await tokenFee.getByRole('button', { name: 'Close' }).click();
  await expect(tokenFee).toBeHidden();

  await page.getByRole('button', { name: /^Issuer control: JUP/ }).click();
  const issuer = page.getByRole('dialog', { name: 'Issuer control' });
  await check(issuer);
  await issuer.getByRole('button', { name: 'Close' }).click();
  await expect(issuer).toBeHidden();
}

// the simulation's Token-2022 features (engine/simulated.ts SIM_TOKEN2022_KEY), for the token's sheets
const SIM_TOKEN2022_KEY = 'swapback.sim.token2022';
const JUP = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';

test.beforeEach(async ({ page }) => {
  await serveJupiter(page);
  await installTestWallet(page);
  await page.addInitScript(([k, mint]) => localStorage.setItem(k, JSON.stringify({ [mint]: { transferFeeBps: 800, permanentDelegate: true } })), [SIM_TOKEN2022_KEY, JUP] as const);
});

// one page per window size: a second page.goto on the same page could meet the history step back
// that the last sheet closed still has on its way (Sheet.tsx) and be aborted
for (const viewport of DESKTOPS) {
  test.describe(`${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });
    test('on a desktop window every sheet is a dialog in the middle, whole inside the window', async ({ page, isMobile }) => {
      test.skip(isMobile, 'a desktop window');
      await page.goto('/');
      await eachSheet(page, (sheet) => centred(page, sheet));
    });
  });
}

test('on a phone every sheet is a bottom sheet, the width of the screen', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a phone');
  await page.goto('/');
  await eachSheet(page, (sheet) => bottomSheet(page, sheet));
});
