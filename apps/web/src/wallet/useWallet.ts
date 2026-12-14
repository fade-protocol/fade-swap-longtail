import { useCallback, useEffect, useState } from 'react';
import { getWallets } from '@wallet-standard/app';
import type { Wallet, WalletAccount } from '@wallet-standard/base';
import {
  StandardConnect,
  StandardDisconnect,
  StandardEvents,
  type StandardConnectFeature,
  type StandardDisconnectFeature,
  type StandardEventsFeature,
} from '@wallet-standard/features';
import { SolanaSignMessage, type SolanaSignMessageFeature } from '@solana/wallet-standard-features';
import type { Balances } from '../engine/types';
import { readJson, writeJson } from '../storage';
import { NETWORK } from '../network';
import { capabilitiesOf, signWithWallet } from './transactions';
import { isPhoneBridge } from './walletRows';

const LAST_WALLET_KEY = 'swapback.wallet';
/**
 * Beside the wallet's name, the balances last read for it on this device and network: shown at once
 * when it connects again (marked as updating, App reads them fresh behind), forgotten at its
 * disconnect. Balances are public on chain; nothing else of the wallet is kept.
 */
const LAST_BALANCES_KEY = `swapback.balances.${NETWORK}`;

/** The balances last read for `owner` here, or null (another wallet's, none, or unreadable). */
export const lastBalances = (owner: string): Balances | null => {
  const kept = readJson<{ owner?: unknown; balances?: unknown } | null>(LAST_BALANCES_KEY, null);
  if (!kept || kept.owner !== owner || !kept.balances || typeof kept.balances !== 'object') return null;
  const out: Balances = {};
  for (const [mint, n] of Object.entries(kept.balances as Record<string, unknown>)) if (typeof n === 'number' && Number.isFinite(n) && n >= 0) out[mint] = n;
  return out;
};

/** Keeps the balances just read for `owner` (one wallet at a time). */
export const keepBalances = (owner: string, balances: Balances): void => writeJson(LAST_BALANCES_KEY, { owner, balances });

const isSolanaWallet = (w: Wallet) =>
  StandardConnect in w.features && w.chains.some((c) => c.startsWith('solana:'));

const solanaWallets = () => getWallets().get().filter(isSolanaWallet);

const SAFE_ICON = /^data:image\/(svg\+xml|png|webp|gif|jpeg);base64,[a-z0-9+/=]+$/i;
const safeIcon = (icon: string | undefined): string | null => (icon && SAFE_ICON.test(icon) ? icon : null);

export const connectedIcon = (wallet: Wallet | null, account: WalletAccount | null): string | null =>
  safeIcon(account?.icon) ?? (wallet && !isPhoneBridge(wallet) ? safeIcon(wallet.icon) : null);

export interface WalletState {
  wallets: readonly Wallet[];
  wallet: Wallet | null;
  account: WalletAccount | null;
  connecting: boolean;
  error: string | null;
  connect: (wallet: Wallet) => Promise<void>;
  disconnect: () => Promise<void>;
  signMessage: (message: Uint8Array) => Promise<void>;
  signTransaction: (wire: Uint8Array) => Promise<Uint8Array>;
  /** The transaction versions the connected wallet declares it signs. */
  versions: readonly ('legacy' | 0 | 1)[];
}

export const useWallet = (): WalletState => {
  const [wallets, setWallets] = useState<readonly Wallet[]>(solanaWallets);
  const [wallet, setWallet] = useState<Wallet | null>(null);
  const [account, setAccount] = useState<WalletAccount | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const { on } = getWallets();
    const refresh = () => setWallets(solanaWallets());
    const offRegister = on('register', refresh);
    const offUnregister = on('unregister', refresh);
    return () => {
      offRegister();
      offUnregister();
    };
  }, []);

  const doConnect = useCallback(async (target: Wallet, silent: boolean) => {
    const { accounts } = await (target.features as StandardConnectFeature)[StandardConnect].connect({ silent });
    const first = accounts[0];
    if (!first) {
      if (!silent) throw new Error('The wallet returned no account.');
      return;
    }
    setWallet(target);
    setAccount(first);
    writeJson(LAST_WALLET_KEY, target.name);
  }, []);

  useEffect(() => {
    if (wallet) return;
    const last = readJson<string | null>(LAST_WALLET_KEY, null);
    const target = last && wallets.find((w) => w.name === last);
    if (target) doConnect(target, true).catch(() => undefined);
  }, [wallets, wallet, doConnect]);

  useEffect(() => {
    if (!wallet || !(StandardEvents in wallet.features)) return;
    return (wallet.features as StandardEventsFeature)[StandardEvents].on('change', ({ accounts }) => {
      if (accounts) setAccount(accounts[0] ?? null);
    });
  }, [wallet]);

  const connect = useCallback(
    async (target: Wallet) => {
      setConnecting(true);
      setError(null);
      try {
        await doConnect(target, false);
      } catch (e) {
        setError(e instanceof Error ? e.message : 'The wallet did not connect.');
        throw e;
      } finally {
        setConnecting(false);
      }
    },
    [doConnect],
  );

  const disconnect = useCallback(async () => {
    const current = wallet;
    setWallet(null);
    setAccount(null);
    writeJson(LAST_WALLET_KEY, null);
    writeJson(LAST_BALANCES_KEY, null);
    if (current && StandardDisconnect in current.features) {
      await (current.features as StandardDisconnectFeature)[StandardDisconnect].disconnect().catch(() => undefined);
    }
  }, [wallet]);

  const signMessage = useCallback(
    async (message: Uint8Array) => {
      if (!wallet || !account) throw new Error('No wallet connected.');
      if (!(SolanaSignMessage in wallet.features)) return;
      await (wallet.features as SolanaSignMessageFeature)[SolanaSignMessage].signMessage({ account, message });
    },
    [wallet, account],
  );

  const signTransaction = useCallback(
    async (wire: Uint8Array) => {
      if (!wallet || !account) throw new Error('No wallet connected.');
      return signWithWallet(wallet, account, wire, NETWORK === 'devnet' ? 'solana:devnet' : 'solana:mainnet');
    },
    [wallet, account],
  );

  const versions = (wallet && capabilitiesOf(wallet).signTransaction) || [];

  return { wallets, wallet, account, connecting, error, connect, disconnect, signMessage, signTransaction, versions };
};
