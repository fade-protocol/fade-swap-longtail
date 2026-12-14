// Smoke of the dev server's simulation (VITE_FADE_NETWORK=simulated), on desktop and phone: the
// page loads with its SIM chip, prices the default swap from e2e/jupiter.ts's quote, the test
// wallet connects, and the page never scrolls sideways.
import { expect, test } from './fixtures.ts';
import { SOL_MINT, TOKENS, USDC_MINT, fixtureQuote, serveJupiter } from './jupiter.ts';
import { TEST_WALLET_NAME, installTestWallet } from './wallet.ts';

const shortAddress = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

const token = (mint: string) => TOKENS.find((t) => t.id === mint)!;
/** The default swap (100 USDC for SOL, 0.5 % slippage), as the fixture quotes it: SOL shown to 4 decimals. */
const DEFAULT_QUOTE = fixtureQuote(token(USDC_MINT), token(SOL_MINT), 100_000_000n, 50n);
const sol = (lamports: string) => (Number(lamports) / 1e9).toFixed(4);

test('loads the simulation, prices the default swap, and connects the test wallet', async ({ page }) => {
  await serveJupiter(page);
  const { address } = await installTestWallet(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: 'Win your swap back.' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Simulation settings' })).toHaveText('SIM');
  // the field starts empty: the default swap is typed
  await expect(page.locator('#pay-amount')).toHaveValue('');
  await page.locator('#pay-amount').fill('100');
  // 100 USDC at the fixture's 200 USD a SOL: the priced reward line (shown only once there is a plan),
  // the amount out, and the quote's own route and minimum, which only the fixture's quote supplies
  await expect(page.locator('.reward-odds')).toHaveText(/^1 in [\d.]+ chance$/);
  await expect(page.getByText('Fetching prices…')).toHaveCount(0);
  await expect(page.locator('.amount-out')).toHaveText(sol(DEFAULT_QUOTE.outAmount));
  await page.getByText('Transaction details').click();
  const row = (label: string) => page.locator('.tx-rows > div').filter({ has: page.getByText(label, { exact: true }) });
  await expect(row('Route')).toContainText('Whirlpool');
  await expect(row('Minimum received')).toContainText(`${sol(DEFAULT_QUOTE.otherAmountThreshold)} SOL`);
  await expect(page.getByRole('button', { name: 'Connect wallet' })).toBeEnabled();

  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Connect a wallet' });
  await sheet.getByRole('button', { name: new RegExp(TEST_WALLET_NAME) }).click();
  await expect(sheet).toBeHidden();
  await expect(page.getByRole('button', { name: `Wallet ${shortAddress(address)}` })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Swap', exact: true })).toBeEnabled();

  // a layout invariant, not a picture: nothing wider than the viewport
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
});
