// Smoke of the mainnet stub (`pnpm build:mainnet-stub`, served from dist-stub), on desktop and
// phone: the bundle without its configuration shows that swaps are not available, has no network
// chip, asks nothing off its origin (the guard fails the test otherwise, with no route answering
// anything here), and offers no swap even with a wallet connected.
import { expect, test } from './fixtures.ts';
import { TEST_WALLET_NAME, installTestWallet, walletCalls } from './wallet.ts';

test('refuses every swap, with no chip and no request off its origin', async ({ page }) => {
  await installTestWallet(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: 'Win your swap back.' })).toBeVisible();
  await page.locator('#pay-amount').fill('100');
  await expect(page.getByText('Swaps are not available yet.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Simulation settings' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Devnet' })).toHaveCount(0);

  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByRole('dialog', { name: 'Connect a wallet' }).getByRole('button', { name: new RegExp(TEST_WALLET_NAME) }).click();
  await expect(page.getByRole('button', { name: /^Wallet / })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Swap unavailable' })).toBeDisabled();
  expect((await walletCalls(page)).map((c) => c.method)).toEqual(['connect']);

  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
});
