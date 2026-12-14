// The page as the Android shell (the Android shell repository) shows it, on the phone: its native
// wallet listed first as the wallet on this phone and reconnected silently on reload, the same
// wallet name listed as any other outside the shell (src/shell/shell.ts, src/wallet/walletRows.ts),
// and the back key closing an open sheet before it leaves the screen (src/ui/Sheet.tsx).
import type { Page } from '@playwright/test';
import { NATIVE_WALLET_NAME, SHELL_UA_MARKER } from '../src/shell/shell.ts';
import { expect, test } from './fixtures.ts';
import { serveJupiter } from './jupiter.ts';
import { TEST_WALLET_NAME, installTestWallet, walletCallsOf } from './wallet.ts';

/** An Android Chrome user agent, as the phone project's (Pixel 7) reads, with the shell's marker appended in the shell. */
const PHONE_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const rows = (page: Page) => page.getByRole('dialog', { name: 'Connect a wallet' }).locator('.row');

test.describe('in the shell', () => {
  test.use({ userAgent: `${PHONE_UA} ${SHELL_UA_MARKER}` });

  test('the native wallet comes first as the wallet on this phone, and is asked for a silent reconnect on reload', async ({ page }) => {
    await serveJupiter(page);
    // registered after the test wallet: its place in the list is the page's choice, not the registration order
    await installTestWallet(page);
    const { address } = await installTestWallet(page, { name: NATIVE_WALLET_NAME, seed: Array.from({ length: 32 }, (_, i) => 100 + i) });
    await page.goto('/');
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    const first = rows(page).first();
    await expect(first.locator('.row-title')).toHaveText('Wallet on this phone');
    await expect(first.locator('.row-sub')).toHaveText('Seed Vault, Phantom, Solflare');
    await expect(first.locator('.row-tag')).toHaveText('Detected');
    const titles = await rows(page).locator('.row-title').allTextContents();
    // the web Mobile Wallet Adapter, when it registers here, comes under it as the other way to connect
    expect(titles.filter((t) => t !== 'Other way to connect')).toEqual(['Wallet on this phone', TEST_WALLET_NAME]);
    if (titles.includes('Other way to connect')) expect(titles.indexOf('Other way to connect')).toBe(1);
    await expect(page.getByRole('dialog', { name: 'Connect a wallet' }).getByText(NATIVE_WALLET_NAME)).toHaveCount(0);

    await first.click();
    const connected = page.getByRole('button', { name: `Wallet ${address.slice(0, 4)}…${address.slice(-4)}` });
    await expect(connected).toBeVisible();
    await page.reload();
    // the stored choice is the native wallet: the page asks it, silently, and no other wallet
    // (asked once per time the effect runs: the dev server's StrictMode runs it twice)
    await expect.poll(async () => (await walletCallsOf(page, NATIVE_WALLET_NAME)).length).toBeGreaterThan(0);
    for (const c of await walletCallsOf(page, NATIVE_WALLET_NAME)) expect(c).toEqual({ method: 'connect', silent: true });
    expect(await walletCallsOf(page, TEST_WALLET_NAME)).toEqual([]);
    await expect(page.getByRole('dialog', { name: 'Connect a wallet' })).toHaveCount(0);
  });
});

test('outside the shell, a wallet by the native wallet name is listed under its own name', async ({ page }) => {
  await serveJupiter(page);
  await installTestWallet(page, { name: NATIVE_WALLET_NAME });
  await page.goto('/');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  const row = rows(page).filter({ hasText: NATIVE_WALLET_NAME });
  await expect(row.locator('.row-sub')).toHaveText('Browser extension');
  await expect(row.locator('.row-tag')).toHaveCount(0);
});

test('the back key closes an open sheet and stays on the screen; a sheet closed by the page takes its entry back out', async ({ page }) => {
  await serveJupiter(page);
  await page.goto('/');
  const entries = () => page.evaluate(() => window.history.length);
  const before = await entries();
  const how = page.getByRole('dialog', { name: 'How rewards work' });

  await page.getByRole('button', { name: 'How rewards work' }).click();
  await expect(how).toBeVisible();
  await page.goBack();
  await expect(how).toBeHidden();
  await expect(page.getByRole('heading', { level: 1, name: 'Win your swap back.' })).toBeVisible();

  // closed by its Close button: no entry is left behind for the back key to land on
  await page.getByRole('button', { name: 'How rewards work' }).click();
  await expect(how).toBeVisible();
  await how.getByRole('button', { name: 'Close' }).click();
  await expect(how).toBeHidden();
  await expect.poll(() => page.evaluate(() => (window.history.state as Record<string, unknown> | null)?.swapbackSheet ?? 0)).toBe(0);

  // opened again, then the back key: closed, and the page is still the swap screen
  await page.getByRole('button', { name: 'How rewards work' }).click();
  await expect(how).toBeVisible();
  await page.goBack();
  await expect(how).toBeHidden();
  await expect(page).toHaveURL(/\/$/);
  expect(await entries()).toBeGreaterThanOrEqual(before);
});

test('the back key closes the open wallet menu and stays on the screen; History from the menu goes back to the swap screen at once', async ({ page }) => {
  await serveJupiter(page);
  await installTestWallet(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByRole('dialog', { name: 'Connect a wallet' }).getByRole('button', { name: new RegExp(TEST_WALLET_NAME) }).click();
  const wallet = page.getByRole('button', { name: /^Wallet / });
  const menu = page.getByRole('menu');
  const heading = page.getByRole('heading', { level: 1, name: 'Win your swap back.' });
  const depth = () => page.evaluate(() => (window.history.state as Record<string, unknown> | null)?.swapbackSheet ?? 0);

  await wallet.click();
  await expect(menu).toBeVisible();
  await page.goBack();
  await expect(menu).toBeHidden();
  await expect(heading).toBeVisible();
  await expect(page).toHaveURL(/\/$/);

  // closed by the page (Escape): its entry is taken back out
  await wallet.click();
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect.poll(depth).toBe(0);

  // History from the menu, then back: the swap screen, the menu closed, no entry left in between
  await wallet.click();
  await page.getByRole('menuitem', { name: 'History' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'History' })).toBeVisible();
  await page.goBack();
  await expect(heading).toBeVisible();
  await expect(menu).toBeHidden();
  expect(await depth()).toBe(0);
});
