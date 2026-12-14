// Mainnet, for the live engine: the values `live/config.ts` names, which vite.config.ts takes from
// `mainnet-values.json` (docs/mainnet-values.md). vite.config.ts has already refused an incomplete,
// malformed or devnet set at build time (its messages stay out of the bundle); here a missing value
// only means the stub. Null when the build sets none: the engine is then the stub that refuses
// every swap.
import { address, isAddress } from '@solana/kit';
import type { FadeNetwork } from '../fade/network';
import { MAINNET_EXPLORER_TX } from './config';

export interface LiveNetwork extends FadeNetwork {
  /** Fade Swap's Worker (`apps/api`): tokens, prices, quote and build. */
  swapApiUrl: string;
}

const env = import.meta.env as unknown as Record<string, string | undefined>;

export const liveNetwork = (vars: Record<string, string | undefined> = env): LiveNetwork | null => {
  const [program, usdcMint, shareAccount, swapApiUrl, apiUrl, rpcUrl] = [
    vars.VITE_MAINNET_FADE_PROGRAM,
    vars.VITE_MAINNET_USDC_MINT,
    vars.VITE_MAINNET_SHARE_ACCOUNT,
    vars.VITE_MAINNET_SWAP_API_URL,
    vars.VITE_MAINNET_FADE_API_URL,
    vars.VITE_MAINNET_RPC_URL,
  ].map((v) => v?.trim().replace(/\/$/, '') || null);
  if (!program || !usdcMint || !shareAccount || !swapApiUrl || !apiUrl || !rpcUrl) return null;
  if (![program, usdcMint, shareAccount].every(isAddress) || ![swapApiUrl, apiUrl, rpcUrl].every((u) => u.startsWith('https://'))) return null;
  return {
    program: address(program),
    usdcMint: address(usdcMint),
    shareAccount: address(shareAccount),
    rpcUrl,
    apiUrl,
    swapApiUrl,
    explorer: (sig: string) => `${MAINNET_EXPLORER_TX}${sig}`,
  };
};
