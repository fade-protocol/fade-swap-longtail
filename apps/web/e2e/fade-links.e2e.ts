// The ways back to Fade (ui/Header.tsx, ui/Footer.tsx, src/fadeLinks.ts) on the two bundles a visitor
// meets, mainnet (the stub, dist-stub) and devnet (dist), on desktop and phone: the header's chip and
// the footer's links open Fade's sites in a new tab, with no opener and no referrer, the Fade app
// always the one on the bundle's own network, each link named with the host it opens; the chip shows
// Fade's name, never its mark (D15: mark and wordmark never side by side); the wordmark links home
// and, clicked or pressed, shows the swap screen in place, from the history too with the wallet menu
// open; the header stays one row inside the screen at every width from 320 px, with Connect or a
// wallet's address, its chip showing what the row has room for, every target a finger meets 44 px on
// a phone; and on the history, which holds to the screen's height, the footer ends the list rather
// than taking its room. Measured from the page, not pictures. Founder's request, 10 December 2026.
import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import { copyFindings, sideScroll } from './screen.ts';
import { connectTestWallet, installTestWallet } from './wallet.ts';

type Network = 'mainnet' | 'devnet';

/** The bundle under test, from the project's name (playwright.config.ts). */
const network = (): Network => {
  const name = test.info().project.name;
  if (name.startsWith('mainnet-stub')) return 'mainnet';
  if (name.startsWith('devnet')) return 'devnet';
  throw new Error(`fade-links.e2e.ts runs on the mainnet-stub and devnet projects, not on ${name}`);
};

/** The Fade app each bundle links to: the one on its own network, never the other. */
const APP: Record<Network, string> = { mainnet: 'https://app.fade.finance', devnet: 'https://devnet.app.fade.finance' };

/**
 * What the devnet bundle asks off its origin (its settings from the devnet API Worker, a wallet's
 * balances from Solana's public devnet RPC, its history from Fade's API and its points from Fade's
 * index), answered unavailable: the page then shows what it shows offline, and anything else it
 * asked would still fail the test (e2e/fixtures.ts). The mainnet stub asks nothing off its origin.
 */
const DEVNET_HOSTS = ['swap-api-devnet.fade.finance', 'api.devnet.solana.com', 'api.fade.finance', 'index.fade.finance'];

async function open(page: Page) {
  if (network() === 'devnet')
    await page.context().route(
      (url) => DEVNET_HOSTS.includes(url.hostname),
      (route) => route.fulfill({ status: 503, headers: { 'access-control-allow-origin': '*' }, body: '' }),
    );
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: 'Win your swap back.' })).toBeVisible();
}

/** A phone as wide as the larger ones (430 px), where the chip has room for all of itself on both bundles. */
async function roomForTheChip(page: Page) {
  const { width, height } = page.viewportSize()!;
  if (width < 430) await page.setViewportSize({ width: 430, height });
}

const header = (page: Page) => page.locator('header.header');
const footer = (page: Page) => page.locator('.site-footer');
const home = (page: Page) => header(page).getByRole('link', { name: 'Fade Swap, home', exact: true });
/** The header's chip, by the name a screen reader reads, whatever it shows. */
const chip = (page: Page) => header(page).getByRole('link', { name: `Fade (opens ${new URL(APP[network()]).host} in a new tab)`, exact: true });

/** Clicks `link`, which must open `url` in a new tab that knows neither its opener nor where it was opened from. */
async function opensInNewTab(page: Page, link: Locator, url: string) {
  await expect(link).toHaveAttribute('href', url);
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  // Fade's site, answered here: the tab opens on it, offline
  const origin = new URL(url).origin;
  await page.context().route(
    (u) => u.origin === origin,
    (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Fade</title>' }),
  );
  const [tab] = await Promise.all([page.waitForEvent('popup'), link.click()]);
  await tab.waitForLoadState('domcontentloaded');
  expect(tab.url()).toBe(`${url}/`);
  expect(await tab.evaluate(() => ({ opener: window.opener as unknown, referrer: document.referrer }))).toEqual({ opener: null, referrer: '' });
  await tab.close();
  await expect(page).toHaveURL(/\/$/);
}

test("the header's chip and the footer's links open Fade's sites in a new tab, the Fade app on this bundle's network", async ({ page }) => {
  await open(page);
  await roomForTheChip(page);
  const app = APP[network()];
  const host = new URL(app).host;

  await expect(chip(page)).toBeVisible();
  // Fade's name beside the wordmark, never its mark (D15); the mark stays in the "Build with Fade" strip
  await expect(chip(page).locator('.fade-chip-name')).toHaveText('FADE');
  await expect(header(page).locator('img[src*="fade-mark"], .fade-link img')).toHaveCount(0);
  await expect(page.locator('.fade-strip img[src="/fade-mark.svg"]')).toHaveCount(1);
  await opensInNewTab(page, chip(page), app);

  const links = footer(page).getByRole('navigation', { name: 'Fade' });
  await opensInNewTab(page, links.getByRole('link', { name: `Fade app (opens ${host} in a new tab)`, exact: true }), app);
  await opensInNewTab(page, links.getByRole('link', { name: 'What is Fade? (opens fade.finance in a new tab)', exact: true }), 'https://fade.finance');
  await opensInNewTab(page, links.getByRole('link', { name: 'Docs (opens docs.fade.finance in a new tab)', exact: true }), 'https://docs.fade.finance');
  await expect(links.getByRole('link')).toHaveCount(3);

  // the rest of the footer as it was: the legal pages, X, the copyright line of this bundle
  await expect(footer(page).getByRole('link', { name: 'Privacy', exact: true })).toHaveAttribute('href', '/privacy');
  await expect(footer(page).getByRole('link', { name: 'Terms', exact: true })).toHaveAttribute('href', '/terms');
  await expect(footer(page).getByRole('link', { name: 'Fade on X', exact: true })).toHaveAttribute('href', 'https://x.com/fade_labs');
  await expect(footer(page)).toContainText(`© 2026 Fade · ${network() === 'devnet' ? 'Devnet pool' : 'Routed by Jupiter'} · Rewards by Fade`);

  // no link to the other network's app, and the copy holds the app's rules (no em dash, no claim it cannot back)
  const other = APP[network() === 'devnet' ? 'mainnet' : 'devnet'];
  await expect(page.locator(`a[href^="${other}"]`)).toHaveCount(0);
  expect(await copyFindings(page)).toEqual([]);
});

test('the wordmark links home, and a click on it shows the swap screen in place', async ({ page }) => {
  await open(page);
  await expect(home(page)).toHaveAttribute('href', '/');
  await page.locator('#pay-amount').fill('100');
  // the page handles the click: the browser loads nothing, so the amount typed stays
  await page.evaluate(() => {
    window.addEventListener('click', (e) => {
      (window as unknown as { homeClickHandled?: boolean }).homeClickHandled = e.defaultPrevented;
    });
  });
  await home(page).click();
  expect(await page.evaluate(() => (window as unknown as { homeClickHandled?: boolean }).homeClickHandled)).toBe(true);
  await expect(page.locator('#pay-amount')).toHaveValue('100');
  await expect(page).toHaveURL(/\/$/);
});

test('from the history with the wallet menu open, the wordmark (pressed or clicked) and Back show the swap screen at once', async ({ page }) => {
  await installTestWallet(page);
  await open(page);
  await connectTestWallet(page);
  const swapScreen = page.getByRole('heading', { level: 1, name: 'Win your swap back.' });
  const history = page.getByRole('heading', { level: 1, name: 'History' });
  const wallet = page.getByRole('button', { name: /^Wallet / });
  const menu = page.getByRole('menu');
  const historyWithMenuOpen = async () => {
    await wallet.click();
    await page.getByRole('menuitem', { name: 'History' }).click();
    await expect(history).toBeVisible();
    await wallet.click();
    await expect(menu).toBeVisible();
  };
  const atHome = async (how: string) => {
    await expect(swapScreen, how).toBeVisible();
    await expect(history, how).toBeHidden();
    await expect(menu, how).toBeHidden();
    // on the swap screen's own entry: neither the history's nor the menu's is left to land on
    await expect.poll(() => page.evaluate(() => JSON.stringify(window.history.state ?? null)), how).not.toMatch(/history|swapbackSheet/);
  };

  // pressed from the keyboard: nothing closes the menu first, its entry is still above the history's
  await historyWithMenuOpen();
  await home(page).focus();
  await page.keyboard.press('Enter');
  await atHome('the wordmark, pressed');

  // clicked: the press closes the menu, and the click comes before the menu's entry is taken out
  await historyWithMenuOpen();
  await home(page).click();
  await atHome('the wordmark, clicked');

  await historyWithMenuOpen();
  await page.getByRole('button', { name: 'Back to swap' }).click();
  await atHome('Back');
});

test('the chip shows its focus to the keyboard', async ({ page }) => {
  await open(page);
  await roomForTheChip(page);
  await home(page).focus();
  await page.keyboard.press('Tab');
  await expect(chip(page)).toBeFocused();
  const ring = await chip(page).evaluate((a) => {
    const s = getComputedStyle(a.querySelector('.fade-chip')!);
    return { focusVisible: a.matches(':focus-visible'), outline: `${s.outlineStyle} ${s.outlineWidth}` };
  });
  expect(ring).toEqual({ focusVisible: true, outline: 'solid 2px' });
});

/** What the chip shows: Fade's name and the new-tab sign, its name alone, or nothing (the row has no room; the footer's link stays). */
type Shows = 'name+sign' | 'name' | 'nothing';
type RightSide = 'Connect' | 'a wallet';

/**
 * What the chip shows at widths 6 px or more from where it changes form, in the suite's fonts
 * (e2e/fixtures.ts answers the web fonts empty), with Connect or a wallet's address on the right. On
 * devnet the DEVNET chip shares the row: the Fade chip shows from about 390 px with Connect, 430 px
 * with a wallet.
 */
const SHOWS: Record<Network, Record<RightSide, Record<number, Shows>>> = {
  mainnet: {
    Connect: { 1440: 'name+sign', 1024: 'name+sign', 390: 'name+sign', 360: 'name+sign', 320: 'name' },
    'a wallet': { 1440: 'name+sign', 1024: 'name+sign', 390: 'name+sign', 360: 'name', 330: 'name' },
  },
  devnet: {
    Connect: { 1440: 'name+sign', 1024: 'name+sign', 414: 'name+sign', 400: 'name', 375: 'nothing', 320: 'nothing' },
    'a wallet': { 1440: 'name+sign', 1024: 'name+sign', 460: 'name+sign', 440: 'name', 412: 'nothing', 320: 'nothing' },
  },
};

/**
 * The header as the page lays it out: what the chip shows, and each rule it breaks (none when the
 * row holds): no side scroll; the wordmark, the chip and the right side inside the row, in that order,
 * none over the next; the chip in one of its forms; on a phone or a touch screen, the wordmark, the
 * chip and the footer's links 44 px to a finger. Run in the page.
 */
function readHeader() {
  const box = (el: Element | null) => {
    if (!el || !el.checkVisibility({ checkVisibilityCSS: true })) return null;
    const b = el.getBoundingClientRect();
    return b.width > 0 ? b : null;
  };
  const px = (n: number) => Math.round(n * 100) / 100;
  const q = (s: string) => document.querySelector(s);
  const row = q('header.header')!.getBoundingClientRect();
  const parts = [
    ['the wordmark', box(q('header .brand'))],
    ['the chip', box(q('.fade-link'))],
    ['the right side', box(q('.header-right'))],
  ] as const;
  const [name, sign] = [box(q('.fade-chip-name')), box(q('.fade-chip-out'))];
  const form = !parts[1][1] ? 'nothing' : name && sign ? 'name+sign' : name ? 'name' : sign ? 'the sign alone' : 'an empty chip';
  const problems: string[] = [];
  if (form !== 'nothing' && form !== 'name+sign' && form !== 'name') problems.push(`the chip shows ${form}`);
  const side = document.documentElement.scrollWidth - window.innerWidth;
  if (side > 0) problems.push(`the page scrolls ${side} px sideways`);
  let before: { what: string; right: number } | null = null;
  for (const [what, b] of parts) {
    if (!b) continue;
    if (b.left < row.left - 0.01 || b.right > row.right + 0.01 || b.top < row.top - 0.01 || b.bottom > row.bottom + 0.01)
      problems.push(`${what} [${px(b.left)}, ${px(b.right)}] x [${px(b.top)}, ${px(b.bottom)}] is outside the row [${px(row.left)}, ${px(row.right)}] x [${px(row.top)}, ${px(row.bottom)}]`);
    if (before && b.left < before.right - 0.01) problems.push(`${what} starts ${px(before.right - b.left)} px over ${before.what}`);
    before = { what, right: b.right };
  }
  if (matchMedia('(max-width: 639px), (pointer: coarse)').matches) {
    const targets: [string, DOMRect | null][] = [
      [parts[0][0], parts[0][1]],
      [parts[1][0], parts[1][1]],
      ...[...document.querySelectorAll('.site-footer nav a')].map((a) => [`the footer's ${a.textContent}`, box(a)] as [string, DOMRect | null]),
    ];
    for (const [what, b] of targets) if (b && Math.min(b.width, b.height) < 44) problems.push(`${what} is ${px(b.width)} x ${px(b.height)} px, under 44 px`);
  }
  return { width: window.innerWidth, form, problems };
}

/** The header with `right` on its right side, at every width from 320 to 640 px, then at the widths of SHOWS. */
async function checkHeader(page: Page, right: RightSide) {
  const { height } = page.viewportSize()!;
  for (let width = 320; width <= 640; width++) {
    await page.setViewportSize({ width, height });
    const row = await page.evaluate(readHeader);
    expect(row.width).toBe(width);
    expect(row.problems, `${right}, ${width} px`).toEqual([]);
  }
  for (const [w, shows] of Object.entries(SHOWS[network()][right])) {
    const width = Number(w);
    await page.setViewportSize({ width, height });
    const row = await page.evaluate(readHeader);
    expect(row.problems, `${right}, ${width} px`).toEqual([]);
    expect(row.form, `${right}, ${width} px`).toBe(shows);
    if (shows === 'nothing') await expect(footer(page).getByRole('link', { name: /^Fade app / }), `${width} px`).toBeVisible();
    // its name, read by a screen reader, in this form too
    else await expect(chip(page), `${width} px`).toBeVisible();
  }
}

test('the header is one row inside the screen at every width from 320 px, its chip showing what fits, its targets 44 px on a phone', async ({ page }) => {
  const viewport = page.viewportSize()!;
  await installTestWallet(page);
  await open(page);
  await checkHeader(page, 'Connect');
  await page.setViewportSize(viewport);
  // a wallet's address is wider than Connect (on devnet the page reads its balances: answered unavailable)
  await connectTestWallet(page);
  await checkHeader(page, 'a wallet');
});

test('on the history, which holds to the screen, the footer ends the list: the list keeps its height, Fade\'s links stay', async ({ page }) => {
  await installTestWallet(page);
  await open(page);
  // on the swap screen, the footer under the page, as before
  await expect(page.locator('main > footer.site-footer')).toHaveCount(1);
  await connectTestWallet(page);
  await page.getByRole('button', { name: /^Wallet / }).click();
  await page.getByRole('menuitem', { name: 'History' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'History' })).toBeVisible();

  const list = page.locator('.history-scroll');
  await expect(list.locator('> footer.site-footer')).toHaveCount(1);
  await expect(page.locator('main > footer.site-footer')).toHaveCount(0);
  // the smallest phones, and a phone with its browser's bars (390 x 664)
  for (const size of [
    { width: 320, height: 568 },
    { width: 390, height: 664 },
    { width: 1024, height: 700 },
  ]) {
    await page.setViewportSize(size);
    const room = await list.evaluate((el) => {
      const app = el.closest('main')!;
      return { listBottom: el.getBoundingClientRect().bottom, screenBottom: app.getBoundingClientRect().bottom - parseFloat(getComputedStyle(app).paddingBottom) };
    });
    // the list runs to the bottom of the screen: no footer under it takes its room
    expect(Math.abs(room.listBottom - room.screenBottom), `${size.width} x ${size.height}`).toBeLessThan(1);
    expect(await sideScroll(page), `${size.width} x ${size.height}`).toBe(0);
  }
  // scrolled to its end, the list shows the footer and Fade's links
  const fadeApp = list.locator('footer').getByRole('link', { name: `Fade app (opens ${new URL(APP[network()]).host} in a new tab)`, exact: true });
  await fadeApp.scrollIntoViewIfNeeded();
  await expect(fadeApp).toBeInViewport();
});
