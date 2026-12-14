// Which engine this build runs, from VITE_FADE_NETWORK, resolved at build time by vite.config.ts:
// `mainnet` (every build by default: the live engine, a stub that refuses every call until it lands),
// `devnet` (Fade v2 on devnet, real entries, the devnet pool for the swap) or `simulated` (the dev
// server only, nothing sent). Checks that keep devnet or simulated code out of other builds test
// `import.meta.env.VITE_FADE_NETWORK` in place, so the bundler drops the branch;
// scripts/check-bundle.mjs holds them to it.
export type Network = 'mainnet' | 'devnet' | 'simulated';
export const NETWORK = import.meta.env.VITE_FADE_NETWORK as Network;
