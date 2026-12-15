// Devnet: Fade v2 (the Quasar port) with its revealer on, read from Fade's published IDL and its
// public keeper API. Nothing here exists in a mainnet build.
import { address } from '@solana/kit';
import { FADE_PROGRAM_ADDRESS } from '@swapback/fade';

export const DEVNET = {
  /** Fade's devnet program (Fade: `Anchor.toml` `[programs.devnet]`), the address the IDL names. */
  program: FADE_PROGRAM_ADDRESS,
  /** Fade's devnet USDC (legacy SPL Token, 6 decimals). */
  usdcMint: address('4Bhynkq8NVXwijur3SBuyZoDzAaMpqsD1XPdTY3kCxWQ'),
  /**
   * Fade Swap's own USDC account, set as a buyer's integrator share account at his first entry so
   * that Fade's index attributes his entries to Fade Swap (founders, 28 November 2026). Receive-only
   * (app share 0, nothing is paid to it): the associated account of a Fade Swap devnet wallet
   * (`9ZaLgX8Fpsx7vpP3Ru75X9sCAZWt7qySw2ocs1UZgVNU`) whose key is in no app and no server. On
   * mainnet, the associated account of the founders' cold key (mainnet-values.json, A10).
   */
  shareAccount: address('GAqHCA1hqFYUzD18CsK5Rz1q7XWHZAnwLkUdDmLavGvA'),
  /**
   * The RPC endpoint. Solana's public devnet endpoint until Fade Swap's own one exists (set
   * `VITE_DEVNET_RPC_URL` at build time; docs/architecture.md §8).
   */
  rpcUrl: (import.meta.env?.VITE_DEVNET_RPC_URL as string | undefined) || 'https://api.devnet.solana.com',
  /** Fade's devnet keeper API: the wallet history (open to any origin). */
  apiUrl: 'https://api.fade.finance',
  /** Fade's devnet index: the wallet's points (engine/points.ts; open to any origin). */
  indexUrl: 'https://index.fade.finance',
  /**
   * The keeper routes that answer Fade's own origins only (the faucet), reached through the dev
   * server's proxy (vite.config.ts) in `pnpm dev:devnet`.
   */
  proxiedApiUrl: '/fade-api',
  /**
   * Fade Swap's devnet API Worker (swapback-api-devnet): in a devnet build, the faucet route that
   * forwards to Fade's faucet server side (apps/api/src/faucet.ts), as the dev server's proxy does.
   */
  swapApiUrl: 'https://swap-api-devnet.fade.finance',
  chain: 'solana:devnet' as const,
  explorer: (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`,
};
