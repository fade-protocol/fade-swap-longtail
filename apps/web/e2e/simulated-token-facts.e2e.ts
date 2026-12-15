// A token's own features on the swap screen (founders, 15 December 2026; docs/product-definition.md
// D17): a transfer fee above 5 % no longer refuses the swap; an amber line says the fee is the
// token's own, set by its issuer, not Fade's, and opens a sheet with its numbers; selling such a
// token, "You pay" says what leaves the wallet with its fee; a permanent delegate shows as a quiet
// "Issuer control" tag in the receive card with its own sheet; the picker tags both. The simulation
// gives tokens these features (engine/simulated.ts `SIM_TOKEN2022_KEY`). On a phone the swap button
// stays on the first screen with them shown, connected, on a short screen too.
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { serveJupiter } from './jupiter.ts';
import { copyFindings, sideScroll } from './screen.ts';
import { TEST_WALLET_NAME, installTestWallet } from './wallet.ts';

const SIM_TOKEN2022_KEY = 'swapback.sim.token2022';
const JUP = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';

async function connect(page: Page) {
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByRole('dialog', { name: 'Connect a wallet' }).getByRole('button', { name: new RegExp(TEST_WALLET_NAME) }).click();
  await expect(page.getByRole('dialog', { name: 'Connect a wallet' })).toBeHidden();
}

/**
 * Picks `name` on the side `side` (its picker's row); a token with a fee above 5 % opens its risks
 * first (D18): `goOn` names its symbol, and the buyer continues with it.
 */
async function pick(page: Page, side: 'Pay with' | 'Receive', dialog: string, name: string, goOn?: string) {
  await page.getByRole('button', { name: new RegExp(`^${side} \\S+, change token$`) }).click();
  await page.getByRole('dialog', { name: dialog }).locator('.token-list .row').filter({ hasText: name }).first().click();
  if (goOn) await continueWith(page, goOn);
}

/** The risk sheet a picked token opens (ui/RiskSheet.tsx): the buyer continues with it. */
async function continueWith(page: Page, symbol: string) {
  const risk = page.getByRole('dialog', { name: `Before you swap ${symbol}` });
  await risk.getByRole('button', { name: `Continue with ${symbol}` }).click();
  await expect(risk).toBeHidden();
}

async function receiveJup(page: Page, features: Record<string, unknown>) {
  await serveJupiter(page);
  await page.addInitScript(([k, mint, f]) => localStorage.setItem(k as string, JSON.stringify({ [mint as string]: f })), [SIM_TOKEN2022_KEY, JUP, features] as const);
  await page.goto('/');
  await page.getByRole('button', { name: /^Receive \S+, change token$/ }).click();
  const row = page.getByRole('dialog', { name: 'You receive' }).locator('.token-list .row').filter({ hasText: 'Jupiter' });
  return row;
}

test('a fee above 5 %: the picker tags it, the swap stays offered, the amber line opens the fee’s sheet; the issuer’s control is said quietly', async ({ page }) => {
  const row = await receiveJup(page, { transferFeeBps: 800, permanentDelegate: true });
  await expect(row).toContainText('High fee 8%');
  await expect(row).toContainText('Issuer control');
  await expect(row).not.toContainText('Not supported');
  await row.click();
  // a fee above 5 %: its risks first, the fee and the issuer's control, then the buyer goes on (D18)
  const risk = page.getByRole('dialog', { name: 'Before you swap JUP' });
  await expect(risk).toContainText('High transfer fee: 8%. JUP charges a fee on every transfer, set by its issuer, not by Fade.');
  await expect(risk).toContainText('Issuer control. JUP’s issuer can move or burn JUP in any wallet.');
  await continueWith(page, 'JUP');
  await page.locator('#pay-amount').fill('100');

  const warning = page.locator('.fact-row.high');
  await expect(warning).toHaveText(/JUP charges an 8% fee on every transfer, set by its issuer, not by Fade\.\s*Details/);
  // the issuer's control: a quiet tag in the receive card, its sentence its name
  const issuer = page.getByRole('button', { name: 'Issuer control: JUP’s issuer can move or burn JUP in any wallet. Details' });
  await expect(issuer).toHaveText('Issuer control');
  // not refused: the main button asks for a wallet, as for any swap
  await expect(page.locator('.main-button')).toHaveText('Connect wallet');
  await expect(page.locator('.main-button')).toBeEnabled();
  expect(await copyFindings(page)).toEqual([]);
  expect(await sideScroll(page)).toBe(0);

  // the swap button on the first screen, the lines shown (founder's rule: main actions without scrolling)
  const button = await page.locator('.main-button').boundingBox();
  expect(button!.y + button!.height).toBeLessThanOrEqual(page.viewportSize()!.height);

  await warning.click();
  const sheet = page.getByRole('dialog', { name: 'Token transfer fee' });
  await expect(sheet).toContainText('Some tokens charge a fee on every transfer. The token’s issuer sets the fee and collects it');
  await expect(sheet).toContainText('Fee in force8%');
  await expect(sheet).toContainText('When you receive JUP, the amount shown is already what arrives after its fee.');
  await expect(sheet).toContainText('Fade takes no part of it.');
  expect(await copyFindings(page)).toEqual([]);
  await sheet.getByRole('button', { name: 'Close' }).click();
  await expect(sheet).toBeHidden();

  await issuer.click();
  const control = page.getByRole('dialog', { name: 'Issuer control' });
  await expect(control).toContainText('JUP has a permanent delegate: its issuer can move or burn JUP in any wallet');
  await expect(control).toContainText('It does not affect this swap');
});

test('a fee of 1 % to 5 %: the light line as before, no warning; one scheduled above 5 % warns', async ({ page }) => {
  const row = await receiveJup(page, { transferFeeBps: 300, transferFeeNextBps: null });
  await expect(row).toContainText('3% fee');
  await row.click();
  await page.locator('#pay-amount').fill('100');
  await expect(page.locator('.reward [aria-live]')).toContainText('JUP charges a 3% fee on each transfer, taken by the token itself, not by Fade.');
  await expect(page.locator('.fact-row')).toHaveCount(0);
  await expect(page.locator('.issuer-tag')).toHaveCount(0);

  await page.evaluate(([k, mint]) => localStorage.setItem(k, JSON.stringify({ [mint]: { transferFeeBps: 100, transferFeeNextBps: 1_200 } })), [SIM_TOKEN2022_KEY, JUP]);
  await page.locator('#pay-amount').fill('101');
  await expect(page.locator('.fact-row.high')).toContainText('JUP’s fee on every transfer goes up to 12% soon, set by its issuer, not by Fade.');
  await page.locator('.fact-row.high').click();
  await expect(page.getByRole('dialog', { name: 'Token transfer fee' })).toContainText('Scheduled by its issuer12%');
});

test('selling a token with a fee above 5 %: “You pay” says what leaves the wallet with its fee, the sheet the fee in all, in tokens (review of PR #82)', async ({ page }) => {
  await serveJupiter(page);
  await page.addInitScript(([k, mint]) => localStorage.setItem(k as string, JSON.stringify({ [mint as string]: { transferFeeBps: 800 } })), [SIM_TOKEN2022_KEY, JUP] as const);
  await page.goto('/');
  await pick(page, 'Pay with', 'You pay', 'Jupiter', 'JUP');
  await page.locator('#pay-amount').fill('100');
  const warning = page.locator('.fact-row.high');
  await expect(warning).toHaveText(/JUP charges an 8% fee on every transfer, set by its issuer, not by Fade\.\s*Details/);
  // what leaves the wallet, under "You pay": 100 JUP and 8.70 JUP of its fee (8 % of the 108.70)
  await expect(page.locator('.pay-debit')).toHaveText(/^108\.\d+ JUP leaves with its fee$/);
  await warning.click();
  const sheet = page.getByRole('dialog', { name: 'Token transfer fee' });
  await expect(sheet).toContainText(/Leaves your wallet108\.\d+ JUP/);
  await expect(sheet).toContainText(/In all, moving twiceabout 16\.\d+ JUP/);
  await expect(sheet).toContainText(/The fee applies each time: about 16\.\d+ JUP in all, of the 108\.\d+ JUP that leaves your wallet\./);
  expect(await copyFindings(page)).toEqual([]);
});

// A phone's browser bars take part of its 844 px (review of PR #82): connected, the swap button stays
// on a 700 px first screen with one side's warning and the issuer's tag (the usual case), and on a
// 720 px one with both sides above 5 % (two Token-2022 tokens with such fees, rare)
const SHORT_PHONES = [
  { name: 'one side above 5 % and the issuer’s tag', height: 700, features: { [JUP]: { transferFeeBps: 800, permanentDelegate: true } }, line: 'JUP charges an 8% fee on every transfer, set by its issuer, not by Fade.' },
  {
    name: 'both sides above 5 % and the issuer’s tag',
    height: 720,
    features: { [USDT]: { transferFeeBps: 900 }, [JUP]: { transferFeeBps: 800, transferFeeNextBps: 1_200, permanentDelegate: true } },
    line: 'USDT and JUP charge a fee on every transfer (USDT 9%; JUP 8%), set by their issuers, not by Fade.',
  },
] as const;

for (const c of SHORT_PHONES) {
  test.describe(`a ${c.height} px phone screen, connected, ${c.name}`, () => {
    test.use({ viewport: { width: 390, height: c.height }, isMobile: true, hasTouch: true });

    test('the swap button stays on the first screen', async ({ page }) => {
      await serveJupiter(page);
      await installTestWallet(page);
      await page.addInitScript(([k, f]) => localStorage.setItem(k as string, JSON.stringify(f)), [SIM_TOKEN2022_KEY, c.features] as const);
      await page.goto('/');
      await connect(page);
      await pick(page, 'Pay with', 'You pay', 'USDT', USDT in c.features ? 'USDT' : undefined);
      await pick(page, 'Receive', 'You receive', 'Jupiter', 'JUP');
      await page.locator('#pay-amount').fill('10');
      await expect(page.locator('.fact-row.high')).toContainText(c.line);
      await expect(page.locator('.issuer-tag')).toBeVisible();
      const button = await page.locator('.main-button').boundingBox();
      expect(button!.y + button!.height).toBeLessThanOrEqual(c.height);
      expect(await sideScroll(page)).toBe(0);
    });
  });
}
