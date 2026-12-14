// The site's own origin, written into index.html's og:url and og:image (vite.config.ts). Link
// previews (X, Telegram, Discord, and so the result screen's "Share on X") ignore a relative
// og:image, so a deployable build names its absolute origin: PUBLIC_URL when the shell sets it,
// otherwise the mainnet build's own origin (its Worker serves the site, the API and /rpc on one origin,
// docs/mainnet-values.md) or the devnet demo's domain. The test bundles (the stub, the end-to-end
// suite's) and the dev server keep it relative: they are never shared.

/** The devnet demo's one hostname (scripts/check-devnet-site.mjs `DEVNET_SITE_DOMAIN`, a test holds them equal). */
export const DEVNET_SITE_ORIGIN = 'https://swap-devnet.fade.finance';

export interface SiteBuild {
  /** PUBLIC_URL from the environment, if any. */
  publicUrl: string | undefined;
  network: string;
  command: 'build' | 'serve';
  /** A mainnet test bundle (MAINNET_STUB=1 or MAINNET_E2E=1). */
  testBundle: boolean;
  /** The mainnet values' VITE_MAINNET_SWAP_API_URL, once applied. */
  swapApiUrl: string | undefined;
}

/** The origin to prefix og:url and og:image with, without a trailing slash; '' keeps them relative. */
export const siteUrlOf = (b: SiteBuild): string => {
  const set = (b.publicUrl ?? '').replace(/\/$/, '');
  if (set) return set;
  if (b.command !== 'build' || b.testBundle) return '';
  if (b.network === 'mainnet') return b.swapApiUrl ? new URL(b.swapApiUrl).origin : '';
  if (b.network === 'devnet') return DEVNET_SITE_ORIGIN;
  return '';
};
