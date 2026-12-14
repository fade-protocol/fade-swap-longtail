// The ways back to Fade (src/fadeLinks.ts, ui/Header.tsx, ui/Footer.tsx), on each network a page can
// run on: the header's chip and the footer's links open Fade's sites in a new tab, without the opener
// or the referrer, the Fade app always the one on the page's own network, and each says which host it
// opens; the chip shows Fade's name, never its mark (D15); the wordmark links to the app's home. The
// end-to-end suite reads the same links on the mainnet and devnet bundles (e2e/fade-links.e2e.ts).
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
});

/**
 * A link as a screen reader meets it: where it goes, how it opens, and its name (its aria-label,
 * else its text and its images' alt text, without what is aria-hidden).
 */
interface Link {
  href: string;
  target: string | undefined;
  rel: string | undefined;
  name: string;
}

const links = (html: string): Link[] =>
  [...html.matchAll(/<a\s([^>]*)>(.*?)<\/a>/gs)].map(([, rawAttrs, inner]) => {
    const attrs = Object.fromEntries([...rawAttrs.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, k, v]) => [k, v]));
    const text = inner
      .replace(/<(span|svg)\b[^>]*aria-hidden="true"[^>]*>.*?<\/\1>/gs, '')
      .replace(/<img\b[^>]*\balt="([^"]*)"[^>]*>/g, ' $1 ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return { href: attrs.href, target: attrs.target, rel: attrs.rel, name: attrs['aria-label'] ?? text };
  });

/** The header and the footer as a build of `network` renders them, each module read afresh for it. */
const rendered = async (network: string) => {
  vi.stubEnv('VITE_FADE_NETWORK', network);
  vi.resetModules();
  const [{ Header }, { Footer }, fadeLinks] = await Promise.all([import('./Header'), import('./Footer'), import('../fadeLinks')]);
  const none = () => {};
  const header = renderToStaticMarkup(<Header address={null} walletIcon={null} chip={null} onConnect={none} onDisconnect={none} onHistory={none} onHome={none} />);
  const footer = renderToStaticMarkup(<Footer stats={null} showStats={false} showPromo />);
  return { header: links(header), footer: links(footer), headerHtml: header, fadeLinks };
};

const NEW_TAB = { target: '_blank', rel: 'noopener noreferrer' };

describe('the ways back to Fade', () => {
  for (const [network, app] of [
    ['mainnet', 'https://app.fade.finance'],
    ['devnet', 'https://devnet.app.fade.finance'],
    // the dev server's simulation: never the mainnet app, where USDC is real
    ['simulated', 'https://devnet.app.fade.finance'],
  ] as const) {
    it(`${network}: the header links home and to ${app}, in a new tab`, async () => {
      const { header, fadeLinks } = await rendered(network);
      expect(fadeLinks.FADE_APP_URL).toBe(app);
      expect(header).toEqual([
        { href: '/', target: undefined, rel: undefined, name: 'Fade Swap, home' },
        { href: app, ...NEW_TAB, name: `Fade (opens ${new URL(app).host} in a new tab)` },
      ]);
    });

    it(`${network}: the footer links to the Fade app on ${app}, to what Fade is and to its docs, each in a new tab, then the legal pages and X`, async () => {
      const { footer } = await rendered(network);
      expect(footer).toEqual([
        // the "Build with Fade" card, as before
        { href: 'https://fade.finance', ...NEW_TAB, name: 'Fade Build with Fade Turn any transaction into a reward opportunity.' },
        { href: app, ...NEW_TAB, name: `Fade app (opens ${new URL(app).host} in a new tab)` },
        { href: 'https://fade.finance', ...NEW_TAB, name: 'What is Fade? (opens fade.finance in a new tab)' },
        { href: 'https://docs.fade.finance', ...NEW_TAB, name: 'Docs (opens docs.fade.finance in a new tab)' },
        { href: '/privacy', target: undefined, rel: undefined, name: 'Privacy' },
        { href: '/terms', target: undefined, rel: undefined, name: 'Terms' },
        { href: 'https://x.com/fade_labs', ...NEW_TAB, name: 'Fade on X' },
      ]);
    });
  }

  it('a mainnet page names no devnet host, and a devnet page not the mainnet app', async () => {
    const mainnet = await rendered('mainnet');
    for (const l of [...mainnet.header, ...mainnet.footer]) expect(`${l.href} ${l.name}`).not.toMatch(/devnet/);
    const devnet = await rendered('devnet');
    for (const l of [...devnet.header, ...devnet.footer]) expect(l.href).not.toBe('https://app.fade.finance');
  });

  it("the header's chip shows Fade's name and the new-tab sign, never Fade's mark beside the wordmark (D15)", async () => {
    const { headerHtml } = await rendered('mainnet');
    const chip = headerHtml.match(/<a class="fade-link"[^>]*>(.*?)<\/a>/s)?.[1] ?? '';
    expect(chip).toContain('<span class="fade-chip-name" aria-hidden="true">FADE</span>');
    expect(chip).toMatch(/<svg class="fade-chip-out"[^>]*aria-hidden="true"/);
    // no image in the chip, and Fade's mark nowhere in the header: it stays in the "Build with Fade" strip
    expect(chip).not.toMatch(/<img|<svg(?! class="fade-chip-out")/);
    expect(headerHtml).not.toContain('fade-mark');
  });

  it("a link's host is the one it names", async () => {
    const { fadeLinks } = await rendered('mainnet');
    expect(fadeLinks.hostOf('https://app.fade.finance')).toBe('app.fade.finance');
    expect(fadeLinks.hostOf('https://devnet.app.fade.finance')).toBe('devnet.app.fade.finance');
    expect(fadeLinks.hostOf(fadeLinks.FADE_DOCS_URL)).toBe('docs.fade.finance');
  });
});
