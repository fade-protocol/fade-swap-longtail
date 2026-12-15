// "Know before you swap" (src/market/KnowCard.tsx) on the devnet bundle (dist), desktop and phone:
// dSOL, the devnet token it receives first, reads wrapped SOL's mainnet market data (display only,
// src/market/standIn.ts) from the devnet API Worker, answered here with the Worker's answer to
// recorded CoinGecko data (market-context-wsol.json, checked by apps/api test/coingecko.test.ts).
// The card says so ("Mainnet SOL data") and carries CoinGecko's attribution; off or with its key
// rejected it shows the address only, without attribution; with the Worker down, nothing. Under
// prefers-reduced-motion nothing of it moves. On a phone the swap's controls and its button come
// first, on the first screen at 390x844, 375x667 and 360x740: the card sits under the button,
// open (founder, 15 December 2026, desktop below 1280 px too: 1024x768), and its chevron closes it
// to its price line in place; the buyer's choice holds across a resize. The token's price shows
// once on the screen, and nothing scrolls sideways from 320 to 1279 px.
// From 1280 px (1280x800, 1440x900) the swap column and the open card are one group centred in the
// page, the card's top on the You pay card's, the token's name wrapped rather than cut short; the
// Worker down, the card goes and the column does not move.
import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.ts';
import context from './market-context-wsol.json' with { type: 'json' };

const WORKER = 'swap-api-devnet.fade.finance';
const OTHER_HOSTS = ['api.devnet.solana.com', 'api.fade.finance'];
const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const chart = JSON.parse(readFileSync(new URL('../src/market/fixtures/market-chart-jup.json', import.meta.url), 'utf8')).body;
const point = (usd: number, change: number) => ({ usd, change24hPct: change, marketCapUsd: 1e9, updatedAt: 1796396000 });

type Caps = { features: string[]; state?: string } | 'down';

/** The devnet bundle's world: its Worker's market routes as `caps` says, everything else it asks unavailable. */
async function open(page: Page, caps: Caps, hold?: Promise<void>) {
  const asked: string[] = [];
  const cors = { 'access-control-allow-origin': '*', 'content-type': 'application/json' };
  await page.context().route(
    (url) => url.hostname === WORKER || OTHER_HOSTS.includes(url.hostname),
    async (route) => {
      const url = new URL(route.request().url());
      if (url.hostname !== WORKER || !url.pathname.startsWith('/v1/market/') || caps === 'down') return route.fulfill({ status: 503, headers: cors, body: '' });
      asked.push(`${url.pathname}${url.search}`);
      const json = (body: unknown) => route.fulfill({ status: 200, headers: cors, body: JSON.stringify(body) });
      if (url.pathname === '/v1/market/capabilities') return json(caps);
      if (url.pathname === '/v1/market/context') {
        await hold;
        return json(context.body);
      }
      if (url.pathname === '/v1/market/chart') return json(chart);
      if (url.pathname === '/v1/market/prices') return json({ market: { [WSOL]: point(64.87, -1.96), [USDC]: point(0.9991, -0.01) } });
      return route.fulfill({ status: 404, headers: cors, body: '{"error":"not_found"}' });
    },
  );
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: 'Win your swap back.' })).toBeVisible();
  return asked;
}

test('on: the card for dSOL shows wrapped SOL’s mainnet market, says so, and credits CoinGecko', async ({ page }) => {
  const asked = await open(page, { features: ['prices', 'chart', 'context'], state: 'on' });
  const card = page.getByRole('region', { name: 'Know before you swap' });
  await expect(card).toHaveAttribute('data-state', 'ok');
  await expect(card).toContainText('Mainnet SOL data');
  await expect(card.locator('.kbys-price')).toHaveText('$64.87');
  await expect(card).toContainText('Top 10 holders');
  await expect(card).toContainText('Concentrated supply. Advice only.');
  const credit = card.getByRole('link', { name: 'Data by Coingecko API', exact: true });
  await expect(credit).toHaveAttribute('href', 'https://www.coingecko.com');
  // the stand-in's mint, never the devnet one: the Worker is asked for wrapped SOL
  expect(asked).toContain(`/v1/market/context?mint=${WSOL}`);
  expect(asked.some((a) => a.includes('8H75FNsqWgpT6y6vEqKNbczy1awm7sSsZmhzYn7i6STV'))).toBe(false);
  // inside the screen: nothing scrolls sideways
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('the price once: the card is the screen’s one place for market data, no other market row', async ({ page }) => {
  await open(page, { features: ['prices', 'chart', 'context'], state: 'on' });
  await expect(page.getByRole('region', { name: 'Know before you swap' })).toHaveAttribute('data-state', 'ok');
  await expect(page.getByRole('region', { name: 'Market', exact: true })).toHaveCount(0);
  await expect(page.getByText('$64.87').filter({ visible: true })).toHaveCount(1);
  await expect(page.getByText('Data by Coingecko API').filter({ visible: true })).toHaveCount(1);
});

for (const [width, height] of [
  [390, 844],
  [375, 667],
  [360, 740],
] as const) {
  test(`phone ${width}x${height}: the amounts, the tokens and the swap button on the first screen, the card open under it`, async ({ page }, info) => {
    test.skip(info.project.name !== 'devnet-phone', 'a phone layout: the phone project');
    await page.setViewportSize({ width, height });
    await open(page, { features: ['prices', 'chart', 'context'], state: 'on' });
    await underTheButton(page);
  });
}

/**
 * The card under the swap button: open from the first paint, below the button, CoinGecko credited;
 * its chevron closes it to its price line and opens it again, the button never moving.
 */
async function underTheButton(page: Page) {
  const card = page.getByRole('region', { name: 'Know before you swap' });
  await expect(card).toHaveAttribute('data-state', 'ok');
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  for (const target of [page.locator('#pay-amount'), page.getByRole('button', { name: /^Pay with / }), page.getByRole('button', { name: /^Receive / }), page.locator('.main-button')])
    await expect(target).toBeInViewport({ ratio: 1 });
  // under the button, open: the price in the body, the line giving the summary instead
  const head = card.getByRole('button', { name: /Know before you swap/ });
  await expect(head).toHaveAttribute('aria-expanded', 'true');
  await expect(card.locator('.kbys-price')).toBeVisible();
  await expect(card.locator('.kbys-price')).toHaveText('$64.87');
  await expect(card).toContainText('Top 10 holders');
  await expect(page.getByText('$64.87').filter({ visible: true })).toHaveCount(1);
  const below = await page.evaluate(() => document.querySelector('.kbys')!.getBoundingClientRect().top >= document.querySelector('.main-button')!.getBoundingClientRect().bottom);
  expect(below).toBe(true);
  await expect(card.getByRole('link', { name: 'Data by Coingecko API', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  // closes in place to one line: the price and its 24 h change, the stand-in named; the button where it was
  const buttonTop = () => page.evaluate(() => document.querySelector('.main-button')!.getBoundingClientRect().top + window.scrollY);
  const before = await buttonTop();
  await head.click();
  await expect(head).toHaveAttribute('aria-expanded', 'false');
  await expect(head).toContainText('Mainnet SOL · $64.87');
  await expect(head).toContainText('-1.96% 24 h');
  await expect(card.locator('.kbys-price')).toBeHidden();
  await expect(page.getByText('$64.87').filter({ visible: true })).toHaveCount(1);
  await expect(card.getByRole('link', { name: 'Data by Coingecko API', exact: true })).toBeVisible();
  expect(await buttonTop()).toBe(before);
  // and opens again
  await head.click();
  await expect(head).toHaveAttribute('aria-expanded', 'true');
  await expect(card.locator('.kbys-price')).toBeVisible();
  expect(await buttonTop()).toBe(before);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

test('desktop 1024x768: the card under the swap button, open, its chevron closing it', async ({ page }, info) => {
  test.skip(info.project.name !== 'devnet', 'a desktop layout: the desktop project');
  await page.setViewportSize({ width: 1024, height: 768 });
  await open(page, { features: ['prices', 'chart', 'context'], state: 'on' });
  await underTheButton(page);
});

test('desktop 1024x768, the buyer closes the card: it stays closed across the 1280 px aside and back, until a reload', async ({ page }, info) => {
  test.skip(info.project.name !== 'devnet', 'a desktop layout: the desktop project');
  await page.setViewportSize({ width: 1024, height: 768 });
  await open(page, { features: ['prices', 'chart', 'context'], state: 'on' });
  const card = page.getByRole('region', { name: 'Know before you swap' });
  await expect(card).toHaveAttribute('data-state', 'ok');
  const head = card.getByRole('button', { name: /Know before you swap/ });
  await expect(head).toHaveAttribute('aria-expanded', 'true');
  await head.click();
  await expect(head).toHaveAttribute('aria-expanded', 'false');
  // the aside, always open, with nothing to toggle
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(card).toHaveClass(/kbys-aside/);
  await expect(card.locator('.kbys-price')).toBeVisible();
  await expect(card.getByRole('button', { name: /Know before you swap/ })).toHaveCount(0);
  // back under the button: the buyer's choice, not the default
  await page.setViewportSize({ width: 1100, height: 768 });
  await expect(card).toHaveClass(/kbys-inline/);
  await expect(head).toHaveAttribute('aria-expanded', 'false');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(head).toHaveAttribute('aria-expanded', 'false');
  // a reload: open again
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.reload();
  await expect(card).toHaveAttribute('data-state', 'ok');
  await expect(card.getByRole('button', { name: /Know before you swap/ })).toHaveAttribute('aria-expanded', 'true');
});

test('the card open under the swap button: nothing scrolls sideways from 320 to 1279 px', async ({ page }, info) => {
  test.skip(info.project.name !== 'devnet', 'a width sweep: the desktop project');
  await page.setViewportSize({ width: 1024, height: 768 });
  await open(page, { features: ['prices', 'chart', 'context'], state: 'on' });
  const card = page.getByRole('region', { name: 'Know before you swap' });
  await expect(card).toHaveAttribute('data-state', 'ok');
  for (const width of [320, 340, 360, 375, 390, 414, 480, 600, 768, 900, 1024, 1180, 1279]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(card).toHaveClass(/kbys-inline/);
    await expect(card.getByRole('button', { name: /Know before you swap/ })).toHaveAttribute('aria-expanded', 'true');
    await expect(card.getByRole('link', { name: 'Data by Coingecko API', exact: true })).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `${width} px`).toBeLessThanOrEqual(0);
    const box = (await card.boundingBox())!;
    expect(box.x + box.width, `${width} px`).toBeLessThanOrEqual(width);
  }
});

test('phone 375x667, while the card loads: open, its skeleton holds its place under the button, which does not move', async ({ page }, info) => {
  test.skip(info.project.name !== 'devnet-phone', 'a phone layout: the phone project');
  await page.setViewportSize({ width: 375, height: 667 });
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  await open(page, { features: ['prices', 'chart', 'context'], state: 'on' }, held);
  const card = page.locator('.kbys');
  await expect(card).toHaveAttribute('data-state', 'loading');
  await expect(card.getByRole('button', { name: /Know before you swap/ })).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('.main-button')).toBeInViewport({ ratio: 1 });
  const button = await page.locator('.main-button').boundingBox();
  release();
  await expect(card).toHaveAttribute('data-state', 'ok');
  expect(await page.locator('.main-button').boundingBox()).toEqual(button);
});

test('key rejected: the address and Jupiter’s check only, no market data, no attribution', async ({ page }) => {
  const asked = await open(page, { features: [], state: 'key_rejected' });
  const card = page.getByRole('region', { name: 'About dSOL' });
  await expect(card).toHaveAttribute('data-state', 'key_rejected');
  await expect(card).toContainText('Check the address before you swap.');
  await expect(card).toContainText('Market data back at 00:00 UTC.');
  await expect(page.getByText('Data by Coingecko API')).toHaveCount(0);
  expect(asked.filter((a) => a.startsWith('/v1/market/context'))).toEqual([]);
});

test('off: the address only', async ({ page }) => {
  await open(page, { features: [], state: 'off' });
  await expect(page.getByRole('region', { name: 'About dSOL' })).toHaveAttribute('data-state', 'off');
  await expect(page.getByText('Data by Coingecko API')).toHaveCount(0);
});

test('the Worker down: no card at all, the swap screen as before', async ({ page }) => {
  await open(page, 'down');
  await expect(page.getByRole('button', { name: /Receive dSOL/ })).toBeVisible();
  await expect(page.locator('.kbys')).toHaveCount(0);
});

/** The boxes of the desktop board, once the card's rise-in (a translate) has ended. */
async function board(page: Page) {
  await page.locator('.kbys').evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
  return page.evaluate(() => {
    const box = (selector: string) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const { left, right, top, bottom } = el.getBoundingClientRect();
      return { left, right, top, bottom };
    };
    const name = document.querySelector('.kbys .kbys-token .kbys-name') as HTMLElement | null;
    return {
      page: document.documentElement.clientWidth,
      header: box('.header')!,
      hero: box('.hero')!,
      pay: box('.card')!,
      button: box('.main-button')!,
      card: box('.kbys'),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      name: name && { ellipsis: getComputedStyle(name).textOverflow === 'ellipsis' && getComputedStyle(name).whiteSpace === 'nowrap', clipped: name.scrollWidth > name.clientWidth },
    };
  });
}

for (const [width, height] of [
  [1280, 800],
  [1440, 900],
] as const) {
  test(`desktop ${width}x${height}: the swap column and the card are one centred group, the card's top on the You pay card's`, async ({ page }, info) => {
    test.skip(info.project.name !== 'devnet', 'a desktop layout: the desktop project');
    await page.setViewportSize({ width, height });
    await open(page, { features: ['prices', 'chart', 'context'], state: 'on' });
    await expect(page.getByRole('region', { name: 'Know before you swap' })).toHaveAttribute('data-state', 'ok');
    const b = await board(page);
    const card = b.card!;
    // beside the column, not over it, the same gap whatever the width
    expect(card.left).toBeGreaterThan(b.pay.right);
    expect(Math.abs(card.top - b.pay.top)).toBeLessThanOrEqual(2);
    // the hero title on the column's edge, and the whole group centred in the page and inside the header's width
    expect(Math.abs(b.hero.left - b.pay.left)).toBeLessThanOrEqual(1);
    expect(Math.abs((b.pay.left + card.right) / 2 - b.page / 2)).toBeLessThanOrEqual(4);
    expect(b.pay.left).toBeGreaterThanOrEqual(b.header.left);
    expect(card.right).toBeLessThanOrEqual(b.header.right);
    expect(b.overflow).toBe(0);
    // the token's name wraps, never cut short
    expect(b.name).toEqual({ ellipsis: false, clipped: false });
  });
}

test('desktop 1440x900, the Worker down: the card goes, the swap column does not move', async ({ page }, info) => {
  test.skip(info.project.name !== 'devnet', 'a desktop layout: the desktop project');
  await page.setViewportSize({ width: 1440, height: 900 });
  // the "You pay" card's left edge at every frame from the first paint: the skeleton shows first
  // (the Worker's answer is not known yet), then the card goes; the column stays where it was
  await page.addInitScript(() => {
    const lefts: number[] = [];
    (window as unknown as { __lefts: number[] }).__lefts = lefts;
    const frame = () => {
      const pay = document.querySelector('.card');
      if (pay) lefts.push(Math.round(pay.getBoundingClientRect().left));
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
  await open(page, 'down');
  await expect(page.getByRole('button', { name: /Receive dSOL/ })).toBeVisible();
  await expect(page.locator('.kbys')).toHaveCount(0);
  const lefts = await page.evaluate(() => (window as unknown as { __lefts: number[] }).__lefts);
  expect(lefts.length).toBeGreaterThan(0);
  expect(new Set(lefts).size).toBe(1);
  await expect(page.locator('.kbys-gone')).toHaveCount(1);
  const pay = (await page.locator('.card').first().boundingBox())!;
  expect(pay.width).toBe(440);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBe(0);
});

test('prefers-reduced-motion: the card does not move', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open(page, { features: ['prices', 'chart', 'context'], state: 'on' });
  const card = page.getByRole('region', { name: 'Know before you swap' });
  await expect(card).toHaveAttribute('data-state', 'ok');
  expect(await card.evaluate((el) => getComputedStyle(el).animationName)).toBe('none');
  expect(await card.locator('.kbys-bar > span').evaluate((el) => getComputedStyle(el).animationName)).toBe('none');
});
