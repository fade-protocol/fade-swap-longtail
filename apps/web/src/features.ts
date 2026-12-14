// Features a mainnet build hides until they run there. Tested in place, so the bundler drops their copy.
//
// Points are not live (docs/architecture.md A7, D-8): computed from Fade's index on what a wallet
// actually paid, their rule still with the founders. Only the devnet build and the dev server show them.
export const SHOW_POINTS = import.meta.env.VITE_FADE_NETWORK !== 'mainnet';

// The history: the buyer's own entries from Fade's wallet history (`GET /v1/wallet/:owner`, live on
// mainnet), with the legs this browser recorded (engine/fade/results.ts `historyPage`). Shown on
// every network since 9 December 2026; mainnet hid it until Fade's mainnet API served it.
export const SHOW_HISTORY = true;
