import { createDevnetEngine } from './devnet/engine';
import { createLiveEngine } from './live';
import { createSimulatedEngine } from './simulated';
import type { SwapEngine } from './types';

// Tested in place so the bundler keeps only the selected engine (src/network.ts).
export const engine: SwapEngine =
  import.meta.env.VITE_FADE_NETWORK === 'devnet'
    ? createDevnetEngine()
    : import.meta.env.VITE_FADE_NETWORK === 'simulated'
      ? createSimulatedEngine()
      : createLiveEngine();
