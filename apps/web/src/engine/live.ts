import { INITIAL_PAY, INITIAL_RECEIVE } from './jupiterTokens';
import { createJupiterEngine } from './live/engine';
import { liveNetwork } from './live/network';
import type { SwapEngine } from './types';

/**
 * The mainnet engine (docs/architecture.md §2): Jupiter through Fade Swap's Worker, the buyer's
 * Fade entry in the same transaction (`live/engine.ts`). It runs only when the build sets the whole
 * mainnet configuration (`live/config.ts`; vite.config.ts fails a build that sets part of it). A
 * build that sets none gets this stub, which refuses every call: it shows that swaps are not
 * available and can never fall back to a simulation.
 */
export class LiveEngineUnavailable extends Error {
  readonly userMessage = 'Swaps are not available yet.';
  constructor() {
    super('the live engine is not configured');
    this.name = 'LiveEngineUnavailable';
  }
}

const unavailable = async (): Promise<never> => {
  throw new LiveEngineUnavailable();
};

export const createUnavailableEngine = (): SwapEngine => ({
  kind: 'live',
  usdcMint: INITIAL_PAY.mint,
  initialPair: [INITIAL_PAY, INITIAL_RECEIVE],
  popularTokens: unavailable,
  searchTokens: unavailable,
  refreshTokens: unavailable,
  balances: unavailable,
  quote: unavailable,
  swap: unavailable,
  stats: unavailable,
  history: unavailable,
});

export const createLiveEngine = (): SwapEngine => {
  // tested in place: a build without a mainnet configuration drops the live engine
  if (!import.meta.env.VITE_MAINNET_FADE_PROGRAM) return createUnavailableEngine();
  const net = liveNetwork();
  return net ? createJupiterEngine(net) : createUnavailableEngine();
};
