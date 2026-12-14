/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_FADE_NETWORK?: string;
  readonly VITE_DEVNET_RPC_URL?: string;
  // the mainnet build's configuration (src/engine/live/config.ts)
  readonly VITE_MAINNET_FADE_PROGRAM?: string;
  readonly VITE_MAINNET_USDC_MINT?: string;
  readonly VITE_MAINNET_SHARE_ACCOUNT?: string;
  readonly VITE_MAINNET_SWAP_API_URL?: string;
  readonly VITE_MAINNET_FADE_API_URL?: string;
  readonly VITE_MAINNET_RPC_URL?: string;
  // the Worker that serves /v1/market/* to a devnet build or the dev server (src/market/api.ts);
  // a mainnet build reads its own Worker, VITE_MAINNET_SWAP_API_URL, and never this
  readonly VITE_MARKET_API_URL?: string;
}
