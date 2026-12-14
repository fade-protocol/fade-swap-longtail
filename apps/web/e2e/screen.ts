// What every screen of the app must hold, read from the page as the buyer meets it: copy with no
// claim the app cannot back ("audited", "test") and no em dash, and a layout that never scrolls
// sideways. The rules are the bundle check's own (scripts/check-bundle.mjs), so the two cannot
// drift: the bundle check reads the code, this reads the screen.
import type { Page } from '@playwright/test';
import { EM_DASH, UNBACKED_CLAIMS } from '../scripts/check-bundle.mjs';

const RULES: readonly (readonly [RegExp, string])[] = [
  [UNBACKED_CLAIMS, 'a claim the app cannot back'],
  [EM_DASH, 'an em dash'],
];

/**
 * The copy on screen that breaks a rule, one line each with the rule it breaks: the page's visible
 * text, and the names a screen reader reads (aria-label, alt, title). Empty when the screen is clean.
 */
export async function copyFindings(page: Page): Promise<string[]> {
  const texts = await page.evaluate(() => {
    const out = document.body.innerText.split('\n');
    for (const el of document.querySelectorAll('[aria-label], [alt], [title]')) {
      for (const name of ['aria-label', 'alt', 'title']) {
        const value = el.getAttribute(name);
        if (value) out.push(value);
      }
    }
    return out.map((t) => t.trim()).filter(Boolean);
  });
  const findings: string[] = [];
  for (const text of texts) {
    for (const [rule, what] of RULES) {
      const hit = text.match(rule);
      if (hit) findings.push(`${what} ("${hit[0]}"): ${text}`);
    }
  }
  return findings;
}

/** How far the page is wider than its viewport, in CSS pixels: 0 when nothing scrolls sideways. */
export const sideScroll = (page: Page): Promise<number> =>
  page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - window.innerWidth));
