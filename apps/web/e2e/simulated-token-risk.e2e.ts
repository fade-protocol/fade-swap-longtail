// A token's risks before it is used (founders, 15 December 2026; docs/product-definition.md D18):
// Fade Swap forbids no token it can move. Picking one Jupiter flags, does not verify, or with little
// liquidity opens a small sheet once per token per session: the risks in plain words with the data
// behind them, the token's full address with a copy button, "Continue with {SYMBOL}" and "Pick
// another token". Close, Escape or a tap outside leave the pair as it was; the focus stays in the
// sheet. The picker tags the token instead of "Not supported"; the swap screen keeps a small tag that
// opens the sheet again. The simulation has no market Worker here: the sheet works on Jupiter's data
// alone (market data is display only and never needed). On a 390 px phone the sheet fits, and once
// it is closed the swap button is on the first screen.
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { TOKENS, serveJupiter, type FixtureToken } from './jupiter.ts';
import { copyFindings, sideScroll } from './screen.ts';
import { TEST_WALLET_NAME, installTestWallet } from './wallet.ts';

const NEW: FixtureToken = { id: 'NEWtokenxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', symbol: 'NEW', name: 'New Token', decimals: 6, usdPrice: 0.5, liquidity: 4_000_000, isVerified: false, tags: [], holderCount: 420, audit: { topHoldersPercentage: 63.2 } };
const SUS: FixtureToken = { id: 'SUStokenxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', symbol: 'SUS', name: 'Suspicious Token', decimals: 6, usdPrice: 1, liquidity: 12_000, isVerified: false, tags: [], audit: { isSus: true, mintAuthorityDisabled: true } };

const receiveButton = (page: Page) => page.getByRole('button', { name: /^Receive \S+, change token$/ });
const payButton = (page: Page) => page.getByRole('button', { name: /^Pay with \S+, change token$/ });
const riskSheet = (page: Page, symbol: string) => page.getByRole('dialog', { name: `Before you swap ${symbol}` });

async function open(page: Page) {
  await serveJupiter(page, { tokens: () => [...TOKENS, NEW, SUS] });
  await page.goto('/');
}

async function pickRow(page: Page, side: 'pay' | 'receive', name: string) {
  await (side === 'pay' ? payButton(page) : receiveButton(page)).click();
  await page.getByRole('dialog', { name: side === 'pay' ? 'You pay' : 'You receive' }).locator('.token-list .row').filter({ hasText: name }).first().click();
}

test('an unverified token: tagged in the picker, its sheet once per session, the pick taking effect on “Continue”, the swap offered', async ({ page }) => {
  await open(page);
  await receiveButton(page).click();
  const picker = page.getByRole('dialog', { name: 'You receive' });
  const row = picker.locator('.token-list .row').filter({ hasText: 'New Token' });
  await expect(row.locator('.risk-tag')).toHaveText('Not verified');
  await expect(picker).not.toContainText('Not supported');
  await expect(picker.locator('.token-list .row').filter({ hasText: 'Suspicious Token' }).locator('.risk-tag.high')).toHaveText('Flagged');
  await row.click();

  const sheet = riskSheet(page, 'NEW');
  await expect(sheet).toBeVisible();
  await expect(sheet).toHaveAttribute('aria-modal', 'true');
  await expect(sheet).toContainText('Not verified on Jupiter. Anyone can create a token with any name and logo. Check that the address below is the one NEW’s project publishes.');
  await expect(sheet.locator('.risk-address')).toHaveText(NEW.id);
  await expect(sheet.getByRole('button', { name: 'Copy NEW’s address' })).toBeVisible();
  // Jupiter's data behind it, no market data in this build
  await expect(sheet.locator('.risk-data')).toContainText('Holders420');
  await expect(sheet.locator('.risk-data')).toContainText('Top 10 holders hold63.2%');
  await expect(sheet.locator('.market-attribution')).toHaveCount(0);
  expect(await copyFindings(page)).toEqual([]);

  // the focus stays in the sheet: Tab from its last control comes back to its first
  await sheet.getByRole('button', { name: 'Pick another token' }).focus();
  await page.keyboard.press('Tab');
  await expect(sheet.getByRole('button', { name: 'Close' })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(sheet.getByRole('button', { name: 'Pick another token' })).toBeFocused();

  // Escape: nothing picked, the pair as it was
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
  await expect(receiveButton(page)).toHaveAccessibleName('Receive SOL, change token');

  // "Pick another token": the picker again, on the same side
  await pickRow(page, 'receive', 'New Token');
  await sheet.getByRole('button', { name: 'Pick another token' }).click();
  await expect(page.getByRole('dialog', { name: 'You receive' })).toBeVisible();
  await expect(receiveButton(page)).toHaveAccessibleName('Receive SOL, change token');
  await page.getByRole('dialog', { name: 'You receive' }).locator('.token-list .row').filter({ hasText: 'New Token' }).click();

  // "Continue": picked, quoted, the swap offered as for any token
  await sheet.getByRole('button', { name: 'Continue with NEW' }).click();
  await expect(sheet).toBeHidden();
  await expect(receiveButton(page)).toHaveAccessibleName('Receive NEW, change token');
  await page.locator('#pay-amount').fill('10');
  await expect(page.locator('.reward-usdc')).toBeVisible();
  await expect(page.locator('.notice-row')).toHaveCount(0);
  await expect(page.locator('.main-button')).toHaveText('Connect wallet');
  await expect(page.locator('.main-button')).toBeEnabled();

  // the screen's tag opens the sheet again, with this swap's price impact
  const tag = page.getByRole('button', { name: 'NEW: Not verified. See its risks' });
  // a token not verified keeps its short address beside the tag, on every visit
  await expect(tag).toHaveText('Not verified · NEWt…xxxx');
  await tag.click();
  await expect(sheet).toBeVisible();
  await sheet.getByRole('button', { name: 'Close' }).click();
  await expect(sheet).toBeHidden();
  await expect(receiveButton(page)).toHaveAccessibleName('Receive NEW, change token');

  // once per token per session: picked again, no sheet
  await pickRow(page, 'receive', 'Wrapped SOL');
  await expect(receiveButton(page)).toHaveAccessibleName('Receive SOL, change token');
  await pickRow(page, 'receive', 'New Token');
  await expect(receiveButton(page)).toHaveAccessibleName('Receive NEW, change token');
  await expect(sheet).toHaveCount(0);
  // a reload keeps the session: still no sheet for it
  await page.reload();
  await pickRow(page, 'receive', 'New Token');
  await expect(receiveButton(page)).toHaveAccessibleName('Receive NEW, change token');
  await expect(sheet).toHaveCount(0);
});

test('a flagged token with little liquidity, paid with: red, its liquidity, then swapped; a new session asks again', async ({ page, context }) => {
  await installTestWallet(page);
  await open(page);
  await pickRow(page, 'pay', 'Suspicious Token');
  const sheet = riskSheet(page, 'SUS');
  await expect(sheet).toHaveClass(/risk-sheet high/);
  await expect(sheet.locator('.risk-line').first()).toHaveClass(/high/);
  await expect(sheet.locator('.risk-line')).toHaveText([
    'Flagged by Jupiter. Jupiter’s token checks mark SUS as suspicious. Compare its address below with the one its project publishes.',
    'Not verified on Jupiter. Anyone can create a token with any name and logo. Check that the address below is the one SUS’s project publishes.',
    'Low liquidity. Under $250k of liquidity, a small swap can move SUS’s price. Check the price impact before you swap.',
  ]);
  await expect(sheet.locator('.risk-data')).toContainText('More can be mintedNo');
  await expect(sheet.locator('.risk-data')).toContainText('Accounts can be frozenYes, by its issuer');
  // on a token not verified, an issuer who can freeze accounts is said in amber
  await expect(sheet.locator('.risk-data .warn', { hasText: 'Yes, by its issuer' })).toHaveCount(1);
  await sheet.getByRole('button', { name: 'Continue with SUS' }).click();
  await expect(payButton(page)).toHaveAccessibleName('Pay with SUS, change token');
  await expect(page.getByRole('button', { name: 'SUS: Flagged. See its risks' })).toBeVisible();
  await page.locator('#pay-amount').fill('20');
  await expect(page.locator('.reward-usdc')).toBeVisible();
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByRole('dialog', { name: 'Connect a wallet' }).getByRole('button', { name: new RegExp(TEST_WALLET_NAME) }).click();
  await expect(page.locator('.main-button')).not.toHaveText(/Choose another token|unavailable/);

  // another tab is another session: its sheet opens again there
  const other = await context.newPage();
  await serveJupiter(other, { tokens: () => [...TOKENS, NEW, SUS] });
  await other.goto('/');
  await pickRow(other, 'pay', 'Suspicious Token');
  await expect(riskSheet(other, 'SUS')).toBeVisible();
});

test('a verified, liquid token opens nothing; a technical refusal still reads “Not supported”', async ({ page }) => {
  await page.addInitScript((mint) => localStorage.setItem('swapback.sim.token2022', JSON.stringify({ [mint]: { refusal: 'paused' } })), TOKENS[3]!.id);
  await open(page);
  await pickRow(page, 'receive', 'USDT');
  await expect(receiveButton(page)).toHaveAccessibleName('Receive USDT, change token');
  await expect(page.locator('.risk-sheet')).toHaveCount(0);
  await receiveButton(page).click();
  const row = page.getByRole('dialog', { name: 'You receive' }).locator('.token-list .row').filter({ hasText: 'Jupiter' });
  await expect(row).toContainText('Not supported');
  await expect(row).toContainText('Paused by its issuer');
});

test.describe('on a 390 px phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('the sheet fits the screen, its actions in reach; closed, the swap button is on the first screen with the tag shown', async ({ page }) => {
    await installTestWallet(page);
    await open(page);
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    await page.getByRole('dialog', { name: 'Connect a wallet' }).getByRole('button', { name: new RegExp(TEST_WALLET_NAME) }).click();
    await pickRow(page, 'receive', 'Suspicious Token');
    const sheet = riskSheet(page, 'SUS');
    await expect(sheet).toBeVisible();
    // measured once it has risen in (its sheet-up motion)
    await sheet.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
    const box = (await sheet.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(844);
    for (const name of ['Continue with SUS', 'Pick another token']) {
      const b = (await sheet.getByRole('button', { name }).boundingBox())!;
      expect(b.y + b.height, name).toBeLessThanOrEqual(844);
      expect(b.height, name).toBeGreaterThanOrEqual(44);
    }
    expect(await sideScroll(page)).toBe(0);
    await sheet.getByRole('button', { name: 'Continue with SUS' }).click();
    await expect(sheet).toBeHidden();
    await page.locator('#pay-amount').fill('10');
    await expect(page.locator('.reward-usdc')).toBeVisible();
    await expect(page.getByRole('button', { name: 'SUS: Flagged. See its risks' })).toBeVisible();
    const button = (await page.locator('.main-button').boundingBox())!;
    expect(button.y + button.height).toBeLessThanOrEqual(844);
    expect(await sideScroll(page)).toBe(0);
    expect(await copyFindings(page)).toEqual([]);
  });
});

test.describe('on a 375 × 667 phone', () => {
  test.use({ viewport: { width: 375, height: 667 }, isMobile: true, hasTouch: true });

  test('a flagged, thin token with its data: the sheet scrolls, its two actions stay in view; the screen’s tag is a 44 px target', async ({ page }) => {
    await open(page);
    await pickRow(page, 'receive', 'Suspicious Token');
    const sheet = riskSheet(page, 'SUS');
    await expect(sheet).toBeVisible();
    await sheet.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
    const box = (await sheet.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(667);
    for (const name of ['Continue with SUS', 'Pick another token']) {
      const b = (await sheet.getByRole('button', { name }).boundingBox())!;
      expect(b.y, name).toBeGreaterThanOrEqual(box.y);
      expect(b.y + b.height, name).toBeLessThanOrEqual(Math.min(667, box.y + box.height));
      expect(b.height, name).toBeGreaterThanOrEqual(44);
    }
    // the first risk still reads above them, nothing hidden behind
    await expect(sheet.getByRole('button', { name: 'Continue with SUS' })).toBeInViewport({ ratio: 1 });
    expect(await sideScroll(page)).toBe(0);
    await sheet.getByRole('button', { name: 'Continue with SUS' }).click();
    await expect(sheet).toBeHidden();
    const tag = page.getByRole('button', { name: 'SUS: Flagged. See its risks' });
    await expect(tag).toHaveText('Flagged · SUSt…xxxx');
    expect((await tag.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await sideScroll(page)).toBe(0);
  });
});
