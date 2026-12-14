// What a network gives the engine that talks to Fade on it: the program, its USDC, Fade Swap's
// share account and the services around them. Devnet's values are in `devnet/network.ts`, mainnet's
// in `live/network.ts`, read from the build's configuration. Nothing in `engine/fade/` names a
// network: every Fade address is derived from `program`, never from the generated client's default.
import type { Address } from '@solana/kit';

export interface FadeNetwork {
  /** Fade's program on this network: every PDA is derived from it. */
  program: Address;
  /** Fade's USDC (legacy SPL Token, 6 decimals): `Config.usdc_mint`. */
  usdcMint: Address;
  /**
   * Fade Swap's own USDC account, set as a buyer's integrator share account at his first entry so
   * that Fade's index attributes his entries to Fade Swap (docs/architecture.md A10). Receive-only.
   */
  shareAccount: Address;
  /** The RPC endpoint (docs/architecture.md §8). */
  rpcUrl: string;
  /** Fade's API that serves the wallet history (`GET /v1/wallet/:owner`). */
  apiUrl: string;
  /** The explorer link of a transaction. */
  explorer: (signature: string) => string;
}
