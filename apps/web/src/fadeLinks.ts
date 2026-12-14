// Fade's own sites, which the header and the footer link out to (ui/Header.tsx, ui/Footer.tsx). The
// Fade app is the one on this build's network (Fade's docs/product/deployments.md, Hostnames), as
// the Fade app links to the Fade Swap of its own network: a devnet build, and the dev server's
// simulation, never send a visitor to the mainnet app, where USDC is real, and a mainnet build never
// to the devnet demo. Tested in place, so the bundler keeps only this build's host
// (scripts/check-bundle.mjs holds a mainnet bundle to its allowed hosts, and fails one that names
// devnet).

/** The Fade app on this build's network. */
export const FADE_APP_URL = import.meta.env.VITE_FADE_NETWORK === 'mainnet' ? 'https://app.fade.finance' : 'https://devnet.app.fade.finance';
/** What Fade is: its landing page. */
export const FADE_SITE_URL = 'https://fade.finance';
/** Fade's docs (they have no page for Fade Swap). */
export const FADE_DOCS_URL = 'https://docs.fade.finance';

/** The host a link names when it says where it opens ("opens app.fade.finance in a new tab"). */
export const hostOf = (url: string): string => new URL(url).host;
