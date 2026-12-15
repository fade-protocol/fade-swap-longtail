// Features a mainnet build hides until they run there. Tested in place, so the bundler drops their copy.
//
// Fade Points: on in Fade's devnet index, off on mainnet until the founders launch them there.
// Fade Swap never computes them: an entry's and the wallet's figures come from Fade's index
// (engine/points.ts: 1 point per 0.01 USDC of protocol share, counted once the entry's result is
// known), and the result screen shows its entry's protocol share as points, pending until counted.
// Only the devnet build and the dev server (the simulation) show them; a mainnet bundle may not
// name them (scripts/check-bundle.mjs).
export const SHOW_POINTS = import.meta.env.VITE_FADE_NETWORK !== 'mainnet';

// The history: the buyer's own entries from Fade's wallet history (`GET /v1/wallet/:owner`, live on
// mainnet), with the legs this browser recorded (engine/fade/results.ts `historyPage`). Shown on
// every network since 9 December 2026; mainnet hid it until Fade's mainnet API served it.
export const SHOW_HISTORY = true;
