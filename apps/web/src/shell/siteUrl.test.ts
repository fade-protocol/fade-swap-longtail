// og:url and og:image are absolute in every deployable build (X, Telegram and Discord ignore a
// relative og:image), relative in the test bundles and the dev server (src/shell/siteUrl.ts).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain JavaScript, without types
import { DEVNET_SITE_DOMAIN } from '../../scripts/check-devnet-site.mjs';
import { DEVNET_SITE_ORIGIN, siteUrlOf } from './siteUrl';

const values = JSON.parse(readFileSync(new URL('../../mainnet-values.json', import.meta.url), 'utf8')) as { VITE_MAINNET_SWAP_API_URL: string };
const build = { publicUrl: undefined, command: 'build' as const, testBundle: false, swapApiUrl: undefined };

describe('the site URL of a build', () => {
  it('is the mainnet site’s own origin, from its values, and the devnet demo’s domain', () => {
    expect(siteUrlOf({ ...build, network: 'mainnet', swapApiUrl: values.VITE_MAINNET_SWAP_API_URL })).toBe('https://swap.fade.finance');
    expect(siteUrlOf({ ...build, network: 'devnet' })).toBe('https://swap-devnet.fade.finance');
    expect(DEVNET_SITE_ORIGIN).toBe(`https://${DEVNET_SITE_DOMAIN}`);
  });

  it('takes PUBLIC_URL first, without its trailing slash', () => {
    expect(siteUrlOf({ ...build, network: 'mainnet', publicUrl: 'https://example.invalid/', swapApiUrl: values.VITE_MAINNET_SWAP_API_URL })).toBe('https://example.invalid');
  });

  it('stays relative in the test bundles and the dev server', () => {
    expect(siteUrlOf({ ...build, network: 'mainnet', testBundle: true, swapApiUrl: 'https://swap-api.example.invalid' })).toBe('');
    expect(siteUrlOf({ ...build, network: 'mainnet', testBundle: true })).toBe('');
    expect(siteUrlOf({ ...build, network: 'simulated', command: 'serve' })).toBe('');
    expect(siteUrlOf({ ...build, network: 'devnet', command: 'serve' })).toBe('');
  });
});
