// A swap in the dev server's simulation, desktop only (a transaction spec): the test wallet signs
// the one message the simulation asks for and never a transaction; declined, no result is shown.
import { verify } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { serveJupiter } from './jupiter.ts';
import { TEST_WALLET_NAME, installTestWallet, testWalletKeys, walletCalls, type WalletMode } from './wallet.ts';

async function connected(page: Page, mode: WalletMode) {
  await serveJupiter(page);
  await installTestWallet(page, { mode });
  // the simulation's own settings, as its SIM sheet stores them: a reward, without the wait
  await page.addInitScript(() => localStorage.setItem('swapback.sim', JSON.stringify({ outcome: 'comesBack', delay: 'instant' })));
  await page.goto('/');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByRole('dialog', { name: 'Connect a wallet' }).getByRole('button', { name: new RegExp(TEST_WALLET_NAME) }).click();
  await page.locator('#pay-amount').fill('100');
  await expect(page.getByRole('button', { name: 'Swap', exact: true })).toBeEnabled();
}

test('approve: one signed message, no transaction, and the result screen', async ({ page }) => {
  await connected(page, 'approve');
  await page.getByRole('button', { name: 'Swap', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: /Swap\s+(successful|rewarded)/ })).toBeVisible();
  const calls = await walletCalls(page);
  expect(calls.map((c) => c.method)).toEqual(['connect', 'signMessage']);
  const signed = calls[1]!;
  if (signed.method !== 'signMessage') throw new Error('expected a signed message');
  const text = Buffer.from(signed.message).toString('utf8');
  expect(text.split('\n')[0]).toBe('Fade Swap simulation. No transaction is sent.');
  expect(text).toMatch(/^100% back, 1 in [\d.]+, reward fee 1\.00 USDC$/m);
  // the study's record: the share the swap started with, and where that default came from (the simulation asks no settings)
  const study = JSON.parse((await page.evaluate(() => localStorage.getItem('swapback.sim.study')))!) as Record<string, unknown>[];
  expect(study.at(-1)).toMatchObject({ defaultShape: 'full', defaultSource: 'compiled', chosenShape: 'full', shape: 'full' });
  expect(verify(null, Buffer.from(signed.message), testWalletKeys().key, Buffer.from(signed.signature!))).toBe(true);
});

test('decline: the wallet refuses, nothing is shown as done, and the swap can be asked again', async ({ page }) => {
  await connected(page, 'decline');
  await page.getByRole('button', { name: 'Swap', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('nothing was sent');
  await expect(page.getByRole('button', { name: 'Swap', exact: true })).toBeEnabled();
  await expect(page.getByRole('heading', { level: 1, name: /Swap\s+(successful|rewarded)/ })).toHaveCount(0);
  expect((await walletCalls(page)).map((c) => [c.method, 'error' in c ? c.error : null])).toEqual([
    ['connect', null],
    ['signMessage', 'User rejected the request.'],
  ]);
});
