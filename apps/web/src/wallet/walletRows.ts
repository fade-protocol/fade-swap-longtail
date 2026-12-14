// The wallet sheet's rows (ui/Sheets.tsx `WalletSheet`): which wallets it lists, in what order, under
// what words. In the Android shell (shell/shell.ts) the shell's native wallet comes first, as the
// wallet on this phone, and the web Mobile Wallet Adapter, which reaches the same wallet apps another
// way, comes under it; everywhere else the Mobile Wallet Adapter is the wallet on this phone.
import type { Wallet } from '@wallet-standard/base';
import { NATIVE_WALLET_NAME } from '../shell/shell';

/** The web Mobile Wallet Adapter (@solana-mobile/wallet-standard-mobile), as it registers. */
export const MWA_WALLET_NAME = 'Mobile Wallet Adapter';

export const PHONE_WALLET_TITLE = 'Wallet on this phone';
export const PHONE_WALLET_SUB = 'Seed Vault, Phantom, Solflare';

export interface WalletRow {
  wallet: Wallet;
  title: string;
  sub: string;
  detected: boolean;
}

/** Whether the wallet reaches the phone's wallet apps (the shell's native wallet or the Mobile Wallet Adapter): its own icon is not the account's wallet's. */
export const isPhoneBridge = (wallet: Wallet): boolean => wallet.name === MWA_WALLET_NAME || wallet.name === NATIVE_WALLET_NAME;

export const walletRows = (wallets: readonly Wallet[], shell: boolean): WalletRow[] => {
  const native = shell ? wallets.find((w) => w.name === NATIVE_WALLET_NAME) : undefined;
  const mwa = wallets.find((w) => w.name === MWA_WALLET_NAME);
  const rows: WalletRow[] = [];
  if (native) rows.push({ wallet: native, title: PHONE_WALLET_TITLE, sub: PHONE_WALLET_SUB, detected: true });
  if (mwa)
    rows.push(
      native
        ? { wallet: mwa, title: 'Other way to connect', sub: 'Mobile Wallet Adapter', detected: false }
        : { wallet: mwa, title: PHONE_WALLET_TITLE, sub: PHONE_WALLET_SUB, detected: true },
    );
  for (const w of wallets) if (w !== native && w !== mwa) rows.push({ wallet: w, title: w.name, sub: 'Browser extension', detected: false });
  return rows;
};
