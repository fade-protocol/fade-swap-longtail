// A swap in the dev server's simulation to its end, desktop only (a transaction spec): the result
// screen with and without a reward, the result that arrives on the clock, the balances it leaves,
// the share card and its post on X, and the swap in the history. The simulation's SIM settings pick
// the outcome, so every run reads the same.
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { serveJupiter } from './jupiter.ts';
import { copyFindings } from './screen.ts';
import { TEST_WALLET_NAME, installTestWallet, walletCalls } from './wallet.ts';

type Sim = { outcome: 'comesBack' | 'noReturn'; delay: 'instant' | 'seconds' };

/** Moves the paused clock 100 ms at a time until `done` holds: the quote waits on a timer of its own. */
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
 * Lets the page finish what a timer the clock just fired set off: a few rounds of tasks, none of
 * them on the clock, so that a state the timer caused is on screen before the test reads it.
 */
async function settle(page: Page) {
  await page.evaluate(async () => {
    for (let i = 0; i < 5; i++) {
      await new Promise<void>((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => resolve();
        channel.port2.postMessage(null);
      });
    }
  });
}

async function ready(page: Page, sim: Sim, clock: 'running' | 'paused' = 'running') {
  await serveJupiter(page);
  await installTestWallet(page);
  await page.addInitScript((s) => localStorage.setItem('swapback.sim', JSON.stringify(s)), sim);
  await page.goto('/');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByRole('dialog', { name: 'Connect a wallet' }).getByRole('button', { name: new RegExp(TEST_WALLET_NAME) }).click();
  await page.locator('#pay-amount').fill('100');
  const swap = page.getByRole('button', { name: 'Swap', exact: true });
  // the quote waits on its timer: until it lands the main button reads otherwise (no Swap button to wait on)
  if (clock === 'paused') await runUntil(page, async () => (await swap.count()) === 1 && (await swap.isEnabled()));
  await expect(swap).toBeEnabled();
  // the buyer's pick: half of the swap can come back
  const half = page.getByRole('group', { name: 'Share of your swap that can come back' }).getByRole('button', { name: /^50% back/ });
  await half.click();
  await expect(half).toHaveAttribute('aria-pressed', 'true');
  const odds = (await half.getAttribute('aria-label'))!.match(/1 in ([\d.]+)$/)![1];
  return { odds: Number(odds) };
}

const receiptRow = (page: Page, label: string) => page.locator('.receipt > div').filter({ has: page.getByText(label, { exact: true }) });
const balance = (page: Page) => page.locator('.balance');

test('a reward: the result screen, the share card, the post on X, the balance and the history', async ({ page, context }) => {
  const { odds } = await ready(page, { outcome: 'comesBack', delay: 'instant' });
  await page.getByRole('button', { name: 'Swap', exact: true }).click();

  await expect(page.getByRole('heading', { level: 1, name: 'Swap rewarded' })).toBeVisible();
  await expect(page.locator('.result-amount')).toHaveText('+0.5000 SOL');
  await expect(page.locator('.result-reward')).toHaveText('+50.00 USDC');
  // the entry's protocol share as points, as Fade's index counts them (1 per 0.01 USDC): 2 % of the
  // 1.00 USDC fee is 2.00, counted up to; a simulated result is counted at once, so not pending
  await expect(page.locator('.result-points')).toHaveText('+2.00 points');
  await expect(receiptRow(page, 'Points').getByRole('link', { name: 'Your points on Fade' })).toHaveAttribute('href', /^https:\/\/devnet\.app\.fade\.finance\/points\/\w+$/);
  await expect(receiptRow(page, 'Swap')).toContainText('100.00 USDC → 0.5000 SOL');
  await expect(receiptRow(page, 'Reward fee')).toContainText('1.00 USDC');
  await expect(receiptRow(page, 'Reward chance')).toContainText(`50% back, 1 in ${odds}`);
  await expect(receiptRow(page, 'Reward')).toContainText('+50.00 USDC');
  expect(await copyFindings(page)).toEqual([]);
  expect((await walletCalls(page)).map((c) => c.method)).toEqual(['connect', 'signMessage']);

  // the card: an image of the result, to share or save
  await page.getByRole('button', { name: 'Share card' }).click();
  const sheet = page.getByRole('dialog', { name: 'Share card' });
  const card = sheet.getByRole('img', { name: /^Your share card: your swap was rewarded/ });
  await expect(card).toBeVisible();
  expect(await card.evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight])).toEqual([1200, 675]);
  await expect(sheet.getByRole('link', { name: 'Save card' })).toHaveAttribute('download', /^fade-swap-[0-9a-f]{8}\.png$/);

  // the post on X opens X's intent page, answered here: nothing leaves the machine
  await context.route('https://x.com/**', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>X</title>' }));
  const [post] = await Promise.all([context.waitForEvent('page'), sheet.getByRole('button', { name: 'Share on X' }).click()]);
  await post.waitForLoadState();
  const intent = new URL(post.url());
  expect(`${intent.origin}${intent.pathname}`).toBe('https://x.com/intent/post');
  expect(intent.searchParams.get('text')).toBe(`My swap was rewarded: 50.00 USDC on Fade Swap.\n${new URL(page.url()).origin}/`);
  await post.close();
  await sheet.getByRole('button', { name: 'Close' }).click();
  await expect(sheet).toBeHidden();

  // 250 USDC, less the 100 swapped and the 1 USDC reward chance, and the 50 USDC sent back
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(balance(page)).toContainText('Balance 199.00');

  await page.getByRole('button', { name: /^Wallet / }).click();
  await page.getByRole('menuitem', { name: 'History' }).click();
  const rows = page.locator('.history-row');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('100.00 USDC → 0.5000 SOL');
  await expect(rows).toContainText(`50% back, 1 in ${odds} · just now`);
  await expect(rows).toContainText('+50.00 USDC');
  await expect(page.locator('.history-day-title')).toHaveText(['Today']);
});

test.describe('on the paused clock', () => {
  // the simulation's waits are the app's own timers: only the test moves the clock, so each step
  // lands exactly when src/engine/simulated.ts says (CONFIRM_MS, then RESULT_MS)
  test.use({ clock: 'paused' });

  test('no reward: the result arrives on the clock, reads "Points only", and the cost stays spent', async ({ page }) => {
    const { odds } = await ready(page, { outcome: 'noReturn', delay: 'seconds' }, 'paused');
    await page.getByRole('button', { name: 'Swap', exact: true }).click();

    // signed, the swap confirms on the clock (CONFIRM_MS)
    await expect(page.locator('.main-button')).toHaveText('Confirming swap…');
    await page.clock.runFor(1_200);

    // the swap is done, its result still being checked, and stays so until RESULT_MS has passed
    // with what the wait is, calmly, and the share and odds the swap carries (never one not known)
    await expect(page.getByRole('status')).toHaveText('Checking your reward chance…Your swap is done. The result usually shows in a few seconds.');
    await expect(receiptRow(page, 'Reward')).toContainText('Checking…');
    await expect(receiptRow(page, 'Reward chance')).toContainText(/^Reward chance\d+% back, 1 in [\d.]+$/);
    await expect(page.getByRole('button', { name: 'Done' })).toBeDisabled();
    await page.clock.runFor(2_999);
    await settle(page);
    await expect(receiptRow(page, 'Reward')).toHaveText('RewardChecking…');
    await expect(page.getByRole('button', { name: 'Done' })).toBeDisabled();
    await page.clock.runFor(1);

    // the result: the reward row reads it and Done is offered (the title reads "Swap successful"
    // from the start, so it tells nothing of the result)
    await expect(receiptRow(page, 'Reward')).toContainText('Points only');
    await expect(page.getByRole('button', { name: 'Done' })).toBeEnabled();
    await expect(page.getByRole('heading', { level: 1, name: 'Swap successful' })).toBeVisible();
    await expect(receiptRow(page, 'Reward chance')).toContainText(`50% back, 1 in ${odds}`);
    await expect(page.locator('.result-reward')).toHaveCount(0);
    // the entry's protocol share as points (1 per 0.01 USDC), counted up to on the clock (src/ui/ResultScreen.tsx)
    await runUntil(page, async () => (await page.locator('.result-points').textContent()) === '+2.00 points');
    await expect(page.locator('.result-points')).toHaveText('+2.00 points');
    expect(await copyFindings(page)).toEqual([]);

    await page.getByRole('button', { name: 'Done' }).click();
    await expect(balance(page)).toContainText('Balance 149.00');

    await page.getByRole('button', { name: /^Wallet / }).click();
    await page.getByRole('menuitem', { name: 'History' }).click();
    await expect(page.locator('.history-row')).toHaveCount(1);
    await page.getByRole('group', { name: 'Show' }).getByRole('button', { name: 'Rewarded' }).click();
    await expect(page.getByText('No rewarded swaps yet.')).toBeVisible();
  });
});
