// Transactions through Wallet Standard (browser extensions, and Mobile Wallet Adapter, which
// registers as a Wallet Standard wallet): the app asks for `solana:signTransaction` and sends the
// bytes itself once checked (docs/architecture.md §5). `solana:signAndSendTransaction` is used
// only by the wallet check, to record what a wallet that lacks the first does.
import type { Wallet, WalletAccount, IdentifierString } from '@wallet-standard/base';
import {
  SolanaSignAndSendTransaction,
  SolanaSignTransaction,
  type SolanaSignAndSendTransactionFeature,
  type SolanaSignTransactionFeature,
  type SolanaTransactionVersion,
} from '@solana/wallet-standard-features';

export interface WalletCapabilities {
  name: string;
  version: string;
  chains: readonly string[];
  features: string[];
  signTransaction: readonly SolanaTransactionVersion[] | null;
  signAndSendTransaction: readonly SolanaTransactionVersion[] | null;
}

export const capabilitiesOf = (wallet: Wallet): WalletCapabilities => {
  const f = wallet.features as Partial<SolanaSignTransactionFeature & SolanaSignAndSendTransactionFeature>;
  return {
    name: wallet.name,
    version: wallet.version,
    chains: wallet.chains,
    features: Object.keys(wallet.features),
    signTransaction: f[SolanaSignTransaction]?.supportedTransactionVersions ?? null,
    signAndSendTransaction: f[SolanaSignAndSendTransaction]?.supportedTransactionVersions ?? null,
  };
};

export const signWithWallet = async (wallet: Wallet, account: WalletAccount, wire: Uint8Array, chain: IdentifierString): Promise<Uint8Array> => {
  const feature = (wallet.features as Partial<SolanaSignTransactionFeature>)[SolanaSignTransaction];
  if (!feature) throw new Error('This wallet cannot sign a transaction without sending it.');
  const [out] = await feature.signTransaction({ account, transaction: wire, chain });
  if (!out?.signedTransaction) throw new Error('The wallet returned no transaction.');
  return new Uint8Array(out.signedTransaction);
};

export const signAndSendWithWallet = async (wallet: Wallet, account: WalletAccount, wire: Uint8Array, chain: IdentifierString): Promise<Uint8Array> => {
  const feature = (wallet.features as Partial<SolanaSignAndSendTransactionFeature>)[SolanaSignAndSendTransaction];
  if (!feature) throw new Error('This wallet cannot sign and send.');
  const [out] = await feature.signAndSendTransaction({ account, transaction: wire, chain });
  if (!out?.signature) throw new Error('The wallet returned no signature.');
  return new Uint8Array(out.signature);
};

/** A wallet's error as text, for the wallet check's record. */
export const errorText = (e: unknown): string => {
  if (e instanceof Error) return `${e.name !== 'Error' ? `${e.name}: ` : ''}${e.message}`.slice(0, 300);
  if (e && typeof e === 'object') {
    const o = e as { code?: unknown; message?: unknown };
    return `${o.code !== undefined ? `${String(o.code)} ` : ''}${typeof o.message === 'string' ? o.message : JSON.stringify(e)}`.slice(0, 300);
  }
  return String(e).slice(0, 300);
};
