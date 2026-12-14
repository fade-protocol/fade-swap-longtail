import { describe, expect, it } from 'vitest';
import type { Wallet } from '@wallet-standard/base';
import { NATIVE_WALLET_NAME, SHELL_UA_MARKER, inShell } from '../shell/shell';
import { MWA_WALLET_NAME, isPhoneBridge, walletRows } from './walletRows';

const wallet = (name: string) => ({ name, icon: 'data:image/svg+xml;base64,AA==', version: '1.0.0', chains: ['solana:mainnet'], features: {}, accounts: [] }) as unknown as Wallet;
const phantom = wallet('Phantom');
const mwa = wallet(MWA_WALLET_NAME);
const native = wallet(NATIVE_WALLET_NAME);

describe('the wallet sheet rows', () => {
  it('in the shell, the native wallet first as the wallet on this phone, the Mobile Wallet Adapter under it, then the rest in order', () => {
    const rows = walletRows([phantom, mwa, native], true);
    expect(rows.map((r) => [r.wallet.name, r.title, r.sub, r.detected])).toEqual([
      [NATIVE_WALLET_NAME, 'Wallet on this phone', 'Seed Vault, Phantom, Solflare', true],
      [MWA_WALLET_NAME, 'Other way to connect', 'Mobile Wallet Adapter', false],
      ['Phantom', 'Phantom', 'Browser extension', false],
    ]);
  });

  it('in the shell without its native wallet (a build that does not inject it), the Mobile Wallet Adapter is the wallet on this phone', () => {
    expect(walletRows([mwa], true).map((r) => [r.title, r.detected])).toEqual([['Wallet on this phone', true]]);
  });

  it('outside the shell, a wallet by the native wallet name is listed as any other', () => {
    const rows = walletRows([native, mwa], false);
    expect(rows.map((r) => [r.wallet.name, r.title, r.sub])).toEqual([
      [MWA_WALLET_NAME, 'Wallet on this phone', 'Seed Vault, Phantom, Solflare'],
      [NATIVE_WALLET_NAME, NATIVE_WALLET_NAME, 'Browser extension'],
    ]);
  });

  it('the native wallet and the Mobile Wallet Adapter both reach the phone’s wallet apps: their own icon is not shown as the connected wallet’s', () => {
    expect([native, mwa, phantom].map(isPhoneBridge)).toEqual([true, true, false]);
  });

  it('reads the shell from its user agent marker', () => {
    expect(inShell(`Mozilla/5.0 (Linux; Android 14; wv) Chrome/131 Mobile Safari/537.36 ${SHELL_UA_MARKER}`)).toBe(true);
    expect(inShell('Mozilla/5.0 (Linux; Android 14) Chrome/131 Mobile Safari/537.36')).toBe(false);
  });
});
