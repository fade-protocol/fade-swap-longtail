// The privacy policy and the terms of use (public/privacy.html, public/terms.html), which the Solana
// Mobile dApp Store listing links to (/privacy, /terms), on the mainnet bundle, desktop and phone:
// each answers at its path without the app, asks nothing off its origin (the guard fails the test
// otherwise), fits the screen, links back to the app and to the other page, and the app's footer
// links to both.
import { expect, test } from './fixtures.ts';

const PAGES = [
  {
    path: '/privacy',
    title: 'Privacy Policy',
    other: 'Terms of Use',
    lines: ['Fade Swap has no sign-up', 'Fade Swap uses no analytics, no advertising and no tracking pixels, and sets no cookies.', 'Jupiter', 'CoinGecko'],
  },
  {
    path: '/terms',
    title: 'Terms of Use',
    other: 'Privacy Policy',
    lines: ['That cost is paid in USDC from your wallet in the same transaction, and it is shown on its own line before you sign.', 'Neither Fade Swap nor Fade guarantees a reward', 'Fade Swap is permissionless.'],
  },
];

for (const p of PAGES) {
  test(`${p.path} answers on its own, asks nothing off its origin and fits the screen`, async ({ page }) => {
    const res = await page.goto(p.path);
    expect(res?.status()).toBe(200);
    await expect(page).toHaveTitle(`${p.title} · Fade Swap`);
    await expect(page.getByRole('heading', { level: 1, name: p.title })).toBeVisible();
    for (const line of p.lines) await expect(page.getByText(line).first()).toBeVisible();
    await expect(page.locator('main > footer').getByRole('link', { name: p.other })).toHaveAttribute('href', p.path === '/privacy' ? '/terms' : '/privacy');
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    // no em dash, no word the app cannot back, no casino word; "won" is allowed (founders, 9 December 2026)
    const text = (await page.locator('body').innerText()).toLowerCase();
    expect(text).not.toContain('—');
    expect(text).not.toMatch(/\b(audited|free|refund(ed)?|jackpot|prize|bets?|gambl\w*|lottery|casino|points)\b/);
    await page.getByRole('link', { name: 'Back to Fade Swap' }).click();
    await expect(page).toHaveURL(/\/$/);
  });
}

test('the app footer links to the privacy policy and the terms of use', async ({ page }) => {
  await page.goto('/');
  const footer = page.locator('.site-footer');
  await footer.getByRole('link', { name: 'Privacy' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Privacy Policy' })).toBeVisible();
  await page.goBack();
  await page.locator('.site-footer').getByRole('link', { name: 'Terms' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Terms of Use' })).toBeVisible();
});

test('the "Connect a wallet" sheet says that connecting accepts the terms, the swap screen asks nothing first', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText(/you accept|you agree/)).toHaveCount(0);
  await page.locator('.main-button', { hasText: 'Connect wallet' }).click();
  const line = page.getByRole('dialog', { name: 'Connect a wallet' }).locator('.sheet-terms');
  await expect(line).toHaveText('By connecting a wallet, you agree to the Terms of Use and the Privacy Policy.');
  await expect(line.getByRole('link', { name: 'Terms of Use' })).toHaveAttribute('href', '/terms');
  await expect(line.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute('href', '/privacy');
  expect(await page.evaluate(() => localStorage.getItem('swapback.terms.v1'))).toBeNull();
});
