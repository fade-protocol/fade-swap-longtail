// The privacy policy and the terms of use (public/privacy.html, public/terms.html), the pages the
// dApp Store listing links to. They apply Fade's texts at fade.finance/terms and /privacy (fade
// repository, apps/landing/public) to Fade Swap: copied as they are into every bundle, so they pass
// the mainnet page rules (scripts/check-bundle.mjs), load nothing off the app's origin, link only to
// the pages and addresses listed here, and say what the app says.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
// @ts-expect-error the bundle check is plain JavaScript, without types
import { checkBundle } from '../scripts/check-bundle.mjs';

const read = (name: string) => readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');
const flat = (text: string) => text.replace(/\s+/g, ' ');
const PAGES = ['privacy.html', 'terms.html'];
/** The entry's cost, as the terms and the "How rewards work" sheet word it: what the transaction does. */
const COST = "carries a Fade reward entry that costs 1% of the swap's value.";
const PAID = 'That cost is paid in USDC from your wallet in the same transaction, and it is shown on its own line before you sign.';
/** Every link the pages may hold: the app's own paths, Fade's canonical texts, the contact addresses and X. */
const LINKS = new Set([
  'https://fade.finance/terms',
  'https://fade.finance/privacy',
  'https://fade.finance/fr/terms',
  'https://fade.finance/fr/privacy',
  'mailto:contact@fade.finance',
  'mailto:security@fade.finance',
  'https://x.com/fade_labs',
]);

describe('the legal pages', () => {
  it.each(PAGES)('%s passes the mainnet page rules', (name) => {
    expect(checkBundle([{ name, text: read(name) }], 'mainnet')).toEqual([]);
  });

  it.each(PAGES)('%s loads only from its own origin, runs no script and links only where it may', (name) => {
    const html = read(name);
    expect(html).not.toMatch(/<script/i);
    for (const [, url] of html.matchAll(/(?:src|href)="([^"]+)"/g)) expect(url!.startsWith('/') || LINKS.has(url!), url).toBe(true);
    expect(html).not.toMatch(/<link[^>]+href="https?:/);
  });

  it.each(PAGES)('%s holds no placeholder', (name) => {
    expect(read(name)).not.toMatch(/\[\[|\]\]|\bTODO\b|PLACEHOLDER/);
  });

  it("the terms word the entry's cost as the app does, and the sheet says the same", () => {
    const terms = flat(read('terms.html'));
    const sheet = flat(readFileSync(new URL('./ui/Sheets.tsx', import.meta.url), 'utf8'));
    for (const line of [COST, PAID]) {
      expect(terms).toContain(line);
      expect(sheet).toContain(line);
    }
    // the earlier wording said Fade Swap took a fee that funded the rewards: it takes nothing
    expect(terms).not.toMatch(/swap fee|funds the rewards/);
    expect(sheet).not.toMatch(/swap fee|funds the rewards/);
  });

  it('the terms exclude no country and set no eligibility gate: the user answers for the laws that apply to him', () => {
    const terms = flat(read('terms.html'));
    expect(terms).toContain('Fade Swap is permissionless.');
    expect(terms).toContain('You are responsible for making sure that using Fade Swap is lawful for you under the laws that apply to you');
    expect(terms).not.toMatch(/restricted territor|Afghanistan|North Korea|US person|at least 18|VPN/);
  });

  it('the "Connect a wallet" sheet links the terms and the privacy policy in one line, the swap screen no longer does, and nothing asks for acceptance first', () => {
    const sheets = flat(readFileSync(new URL('./ui/Sheets.tsx', import.meta.url), 'utf8'));
    expect(sheets).toContain('By connecting a wallet, you agree to the <a href="/terms">Terms of Use</a> and the <a href="/privacy">Privacy Policy</a>.');
    const screen = flat(readFileSync(new URL('./ui/SwapScreen.tsx', import.meta.url), 'utf8'));
    expect(screen).not.toMatch(/Terms of Use|terms-line|you accept/);
    const app = readFileSync(new URL('./App.tsx', import.meta.url), 'utf8');
    expect(app).not.toMatch(/TermsGate|termsAccepted/);
  });

  it('the privacy policy names every third party the app reaches, and what it keeps on the device', () => {
    const text = flat(read('privacy.html'));
    for (const who of ['Jupiter', 'RPC provider', 'CoinGecko', 'Cloudflare', 'Google Fonts', "Fade's API"]) expect(text).toContain(who);
    expect(text).not.toContain('that you accepted these terms');
  });
});
