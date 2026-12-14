// A Wallet Standard wallet for the end-to-end suite, injected into the page by the test alone
// (`page.addInitScript`): the app finds it as it finds Phantom or Solflare, through `getWallets()`
// (src/wallet/useWallet.ts), so the app needs no change and no bundle can carry it. It signs with
// Ed25519 through the browser's WebCrypto, from a fixed test seed.
//
// The seed is public and fixed: its address is a test identity, never funded, on any network. No
// other key material belongs in this suite.
//
// Modes (`installTestWallet(page, { mode })`, switched later with `setWalletMode`):
//   approve        a full wallet: connects, signs messages and transactions (its own signature slot
//                  only, every other slot kept as it was handed: the swap authority's, empty, since
//                  the page signs it after the wallet), and declares `solana:signAndSendTransaction`,
//                  which it refuses: a test wallet never sends, and the app is never meant to ask it to
//   decline        connects, then declines every signature with the answer wallets give for a user's
//                  "Reject" (EIP-1193's code 4001)
//   sign-only      a wallet with signing features only: no `solana:signAndSendTransaction`
//   single-signer  as approve, but refuses a transaction that another key must sign too
//   empty-others   as approve, but returns every other signer's slot empty, as a wallet that
//                  re-serialises the transaction without the signatures it was handed
//   fill-others    as approve, but writes its own signature in every other signer's slot too
//   change-message as approve, but signs and returns the message it was handed with one byte more
//                  at its end, as a wallet that adds to what it signs
// The v1-only modes below edit the message before signing it, as wallets do (Phantom's own changes,
// docs.phantom.com/developer-powertools/domain-and-transaction-warnings), every other slot left as
// handed; a legacy or v0 transaction is refused in them:
//   phantom-like   refreshes the blockhash (REFRESHED_BLOCKHASH), raises the priority fee by
//                  PHANTOM_FEE_RAISE lamports and the compute limit by PHANTOM_LIMIT_RAISE, and adds
//                  two Lighthouse assertions, the first instruction naming the fee payer and the
//                  last naming the second signer (the swap authority)
//   add-program    appends an instruction of a program the page never builds (STRANGER_PROGRAM)
//                  naming the second signer
//   change-instruction  flips the first data byte of the last instruction (the swap's order memo)
//   solflare-like  signs v1 whatever it declares, and multiplies the priority fee by
//                  SOLFLARE_FEE_FACTOR, nothing else, as Solflare 2.27 and the Seeker wallet 1.23 do
//                  (docs/spikes/2026-12-12-wallet-v1.md)
// The transaction versions it declares it signs are `legacy` and 0 unless `versions` says more (1:
// SIMD-0385's message-first layout, which Fade Swap's live engine composes whatever a wallet
// declares). It signs v1 only when it declares it (but in `solflare-like`), and otherwise fails as
// Phantom 26.46 does.
// Every call the page makes is recorded (`walletCalls`), so a test can show what was asked, and
// that nothing was.
import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import type { Page } from '@playwright/test';
import { getAddressEncoder, getBase58Encoder, type Address } from '@solana/kit';
import { expect } from './fixtures.ts';

export type WalletMode =
  | 'approve'
  | 'decline'
  | 'sign-only'
  | 'single-signer'
  | 'empty-others'
  | 'fill-others'
  | 'change-message'
  | 'phantom-like'
  | 'add-program'
  | 'change-instruction'
  | 'solflare-like';

/** The blockhash a `phantom-like` wallet puts in place of the one built: another recent one, from its own RPC. */
export const REFRESHED_BLOCKHASH = 'Bq3QWWUGSGiFH1UXgJMUt1gBgqvwJ6xUYWZTKMUBVGxw';
/** What a `phantom-like` wallet adds to the priority fee, lamports, and to the compute limit, units. */
export const PHANTOM_FEE_RAISE = 10_000n;
export const PHANTOM_LIMIT_RAISE = 20_000;
/** What a `solflare-like` wallet multiplies the priority fee by: 300 to 3,000 lamports, as measured. */
export const SOLFLARE_FEE_FACTOR = 10n;
/** Lighthouse, the assertion program Phantom adds to what it signs. */
export const LIGHTHOUSE = 'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95';
/** A program Fade Swap never builds an instruction of (`add-program`). */
export const STRANGER_PROGRAM = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';

/** The fixed test seed: bytes 1 to 32. Public on purpose, never funded. */
export const TEST_WALLET_SEED: readonly number[] = Array.from({ length: 32 }, (_, i) => i + 1);
export const TEST_WALLET_NAME = 'E2E Test Wallet';

/** PKCS#8 for an Ed25519 private key is this prefix and the 32-byte seed (RFC 8410). */
const PKCS8_PREFIX = [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20];
export const pkcs8Of = (seed: readonly number[]): number[] => [...PKCS8_PREFIX, ...seed];

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = '';
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = '1' + out;
  }
  return out;
}

/** The test wallet's keys, as Node sees them: to check in the test what the page signed. */
export function testWalletKeys(seed: readonly number[] = TEST_WALLET_SEED): { publicKey: Uint8Array; address: string; key: KeyObject } {
  const key = createPublicKey(createPrivateKey({ key: Buffer.from(pkcs8Of(seed)), format: 'der', type: 'pkcs8' }));
  const publicKey = new Uint8Array(Buffer.from(key.export({ format: 'jwk' }).x!, 'base64url'));
  return { publicKey, address: base58(publicKey), key };
}

const ICON = `data:image/svg+xml;base64,${Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#6b5cff"/></svg>',
).toString('base64')}`;

/** What the init script receives: plain data, since it runs in the page. */
export type WalletInit = {
  name: string;
  icon: string;
  mode: WalletMode;
  pkcs8: number[];
  publicKey: number[];
  address: string;
  versions: TransactionVersion[];
  /** The edits' constants, as bytes: the refreshed blockhash, Lighthouse's and the stranger program's addresses, the raises. */
  edits: { blockhash: number[]; lighthouse: number[]; stranger: number[]; feeRaise: string; limitRaise: number; feeFactor: string };
};

/** A transaction version the Wallet Standard's `supportedTransactionVersions` names. */
export type TransactionVersion = 'legacy' | 0 | 1;

/** One call the page made to the wallet, as recorded there. */
export type WalletCall =
  | { method: 'connect'; silent: boolean }
  | { method: 'disconnect' }
  | { method: 'signMessage'; message: number[]; signature: number[] | null; error: string | null }
  | { method: 'signTransaction'; chain: string; transaction: number[]; signed: number[] | null; error: string | null }
  | { method: 'signAndSendTransaction'; chain: string; transaction: number[]; error: string };

/**
 * Runs in the page, before the app: self-contained (Playwright sends its source), so it reads
 * nothing from this module. Registers the wallet by the Wallet Standard's two events, whichever
 * comes first: the app's `wallet-standard:app-ready`, or ours for an app already listening.
 */
function walletInitScript(init: WalletInit): void {
  type Account = { address: string; publicKey: Uint8Array; chains: string[]; features: string[]; label: string; icon: string };
  const calls: unknown[] = [];
  let mode = init.mode;
  let connected = false;
  const listeners = new Set<(change: { accounts?: Account[] }) => void>();
  const account: Account = Object.freeze({
    address: init.address,
    publicKey: new Uint8Array(init.publicKey),
    chains: ['solana:mainnet', 'solana:devnet'],
    features: ['solana:signTransaction', 'solana:signMessage'],
    label: init.name,
    icon: init.icon,
  }) as Account;
  let keyPromise: Promise<CryptoKey> | null = null;
  const key = () => (keyPromise ??= crypto.subtle.importKey('pkcs8', new Uint8Array(init.pkcs8), { name: 'Ed25519' }, false, ['sign']));
  const sign = async (bytes: Uint8Array) => new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, await key(), new Uint8Array(bytes)));
  const declined = () => Object.assign(new Error('User rejected the request.'), { code: 4001 });
  const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

  /** compact-u16 (shortvec): its value and its length in bytes. */
  const shortvec = (b: Uint8Array, at: number): [number, number] => {
    let value = 0;
    for (let size = 0; size < 3; size++) {
      const byte = b[at + size];
      if (byte === undefined) throw new Error('malformed transaction');
      value |= (byte & 0x7f) << (7 * size);
      if (!(byte & 0x80)) return [value, size + 1];
    }
    throw new Error('malformed transaction');
  };

  /**
   * A v1 message read into its parts (SIMD-0385): the version byte, the header, a 4-byte config
   * mask, the 32-byte lifetime, the instruction and address counts, the static addresses, the
   * config values in the mask's order (a u64 priority fee, then u32 compute limit, loaded-data
   * limit, heap size), one 4-byte header per instruction (its program's index, its account count,
   * its data length, u16), then each instruction's account indexes and data.
   */
  type V1 = { header: number[]; mask: number; lifetime: Uint8Array; statics: Uint8Array[]; config: Uint8Array; ixs: { program: number; accounts: number[]; data: Uint8Array }[] };
  const readV1 = (msg: Uint8Array): V1 => {
    const numIx = msg[40]!;
    const numStatic = msg[41]!;
    const mask = msg[4]! | (msg[5]! << 8) | (msg[6]! << 16) | (msg[7]! << 24);
    const configAt = 42 + 32 * numStatic;
    const configLength = ((mask & 3) === 3 ? 8 : 0) + (mask & 4 ? 4 : 0) + (mask & 8 ? 4 : 0) + (mask & 16 ? 4 : 0);
    const headersAt = configAt + configLength;
    let at = headersAt + 4 * numIx;
    const ixs: V1['ixs'] = [];
    for (let i = 0; i < numIx; i++) {
      const h = headersAt + 4 * i;
      const [count, length] = [msg[h + 1]!, msg[h + 2]! | (msg[h + 3]! << 8)];
      ixs.push({ program: msg[h]!, accounts: [...msg.subarray(at, at + count)], data: msg.slice(at + count, at + count + length) });
      at += count + length;
    }
    if (at !== msg.length) throw new Error('malformed transaction');
    const statics = Array.from({ length: numStatic }, (_, i) => msg.slice(42 + 32 * i, 74 + 32 * i));
    return { header: [msg[1]!, msg[2]!, msg[3]!], mask, lifetime: msg.slice(8, 40), statics, config: msg.slice(configAt, headersAt), ixs };
  };
  const writeV1 = (m: V1): Uint8Array =>
    new Uint8Array([
      0x81,
      ...m.header,
      m.mask & 0xff,
      (m.mask >> 8) & 0xff,
      (m.mask >> 16) & 0xff,
      (m.mask >>> 24) & 0xff,
      ...m.lifetime,
      m.ixs.length,
      m.statics.length,
      ...m.statics.flatMap((k) => [...k]),
      ...m.config,
      ...m.ixs.flatMap((ix) => [ix.program, ix.accounts.length, ix.data.length & 0xff, ix.data.length >> 8]),
      ...m.ixs.flatMap((ix) => [...ix.accounts, ...ix.data]),
    ]);
  /** A read-only account added after every other: its index. */
  const addReadonly = (m: V1, key: number[]) => {
    m.statics.push(new Uint8Array(key));
    m.header[2]! += 1;
    return m.statics.length - 1;
  };
  /** The message as this mode edits it before signing (v1 only), or as handed. */
  const editV1 = (msg: Uint8Array): Uint8Array => {
    if (mode !== 'phantom-like' && mode !== 'add-program' && mode !== 'change-instruction' && mode !== 'solflare-like') return msg;
    const m = readV1(msg);
    if (mode === 'solflare-like') {
      if ((m.mask & 3) !== 3) throw new Error('No priority fee to raise.');
      const v = new DataView(m.config.buffer, m.config.byteOffset, m.config.byteLength);
      v.setBigUint64(0, v.getBigUint64(0, true) * BigInt(init.edits.feeFactor), true);
    } else if (mode === 'phantom-like') {
      m.lifetime = new Uint8Array(init.edits.blockhash);
      const v = new DataView(m.config.buffer, m.config.byteOffset, m.config.byteLength);
      let at = 0;
      if ((m.mask & 3) === 3) {
        v.setBigUint64(0, v.getBigUint64(0, true) + BigInt(init.edits.feeRaise), true);
        at = 8;
      }
      if (m.mask & 4) v.setUint32(at, v.getUint32(at, true) + init.edits.limitRaise, true);
      const lighthouse = addReadonly(m, init.edits.lighthouse);
      m.ixs = [{ program: lighthouse, accounts: [0], data: new Uint8Array([11, 1]) }, ...m.ixs, { program: lighthouse, accounts: [1], data: new Uint8Array([11, 2]) }];
    } else if (mode === 'add-program') {
      const stranger = addReadonly(m, init.edits.stranger);
      m.ixs.push({ program: stranger, accounts: [1], data: new Uint8Array([1]) });
    } else {
      const last = m.ixs[m.ixs.length - 1]!;
      last.data[0]! ^= 1;
    }
    return writeV1(m);
  };

  /**
   * Signs a v1 wire transaction (message first, then one signature per required signer): the
   * version byte, the header, a 4-byte config mask, the 32-byte lifetime, the instruction and
   * address counts, then the static addresses, signers first.
   */
  const signV1 = async (wire: Uint8Array): Promise<Uint8Array> => {
    if (!init.versions.includes(1) && mode !== 'solflare-like') throw new Error('This wallet does not sign version 1 transactions.');
    const required = wire[1];
    if (required === undefined || required === 0 || wire.length < 42 + 32 * required + 64 * required) throw new Error('malformed transaction');
    const messageLength = wire.length - 64 * required;
    const msg = wire.subarray(0, messageLength);
    let slot = -1;
    for (let i = 0; i < required; i++) {
      const k = msg.subarray(42 + 32 * i, 42 + 32 * i + 32);
      if (k.every((b, j) => b === account.publicKey[j])) slot = i;
    }
    if (slot < 0) throw new Error('This wallet is not a signer of the transaction.');
    if (mode === 'single-signer' && required > 1) throw new Error('This wallet does not sign a transaction another key must sign too.');
    if (mode === 'change-message') {
      // the message with one byte more, then the signatures as handed, its own over that message
      const changed = new Uint8Array([...msg, 0]);
      const out = new Uint8Array(changed.length + 64 * required);
      out.set(changed);
      out.set(wire.subarray(messageLength), changed.length);
      out.set(await sign(changed), changed.length + 64 * slot);
      return out;
    }
    const edited = editV1(msg);
    if (edited !== msg) {
      // the edited message, then the signatures as handed, its own over that message
      const out = new Uint8Array(edited.length + 64 * required);
      out.set(edited);
      out.set(wire.subarray(messageLength), edited.length);
      out.set(await sign(edited), edited.length + 64 * slot);
      return out;
    }
    const out = new Uint8Array(wire);
    if (mode === 'empty-others') out.fill(0, messageLength);
    const own = await sign(msg);
    if (mode === 'fill-others') for (let i = 0; i < required; i++) out.set(own, messageLength + 64 * i);
    out.set(own, messageLength + 64 * slot);
    return out;
  };

  /** Signs the wire transaction's message in this wallet's slot, legacy or versioned. */
  const signWire = async (wire: Uint8Array): Promise<Uint8Array> => {
    // a first byte with its high bit set is a version byte: v1 puts the message first
    if (wire[0] !== undefined && wire[0] & 0x80) {
      if ((wire[0] & 0x7f) === 1) return signV1(wire);
      throw new Error('malformed transaction');
    }
    const [count, countSize] = shortvec(wire, 0);
    const messageAt = countSize + 64 * count;
    const msg = wire.subarray(messageAt);
    const header = msg[0]! & 0x80 ? 1 : 0;
    const required = msg[header];
    if (required === undefined || required !== count) throw new Error('malformed transaction');
    const [, keysSize] = shortvec(msg, header + 3);
    const keysAt = header + 3 + keysSize;
    let slot = -1;
    for (let i = 0; i < required; i++) {
      const k = msg.subarray(keysAt + 32 * i, keysAt + 32 * i + 32);
      if (k.length === 32 && k.every((b, j) => b === account.publicKey[j])) slot = i;
    }
    if (slot < 0) throw new Error('This wallet is not a signer of the transaction.');
    if (mode === 'single-signer' && required > 1) throw new Error('This wallet does not sign a transaction another key must sign too.');
    if (mode === 'phantom-like' || mode === 'add-program' || mode === 'change-instruction' || mode === 'solflare-like') throw new Error(`The e2e test wallet edits version 1 transactions only (${mode}).`);
    if (mode === 'change-message') {
      // the signatures as handed, then the message with one byte more, its own signature over that message
      const changed = new Uint8Array([...msg, 0]);
      const out = new Uint8Array([...wire, 0]);
      out.set(await sign(changed), countSize + 64 * slot);
      return out;
    }
    const out = new Uint8Array(wire);
    if (mode === 'empty-others') out.fill(0, countSize, messageAt);
    const own = await sign(msg);
    if (mode === 'fill-others') for (let i = 0; i < required; i++) out.set(own, countSize + 64 * i);
    out.set(own, countSize + 64 * slot);
    return out;
  };

  const features: Record<string, unknown> = {
    'standard:connect': {
      version: '1.0.0',
      connect: async (input?: { silent?: boolean }) => {
        const silent = input?.silent === true;
        calls.push({ method: 'connect', silent });
        // silent: only a wallet that already approved this page answers with its account
        if (silent && !connected) return { accounts: [] };
        connected = true;
        return { accounts: [account] };
      },
    },
    'standard:disconnect': {
      version: '1.0.0',
      disconnect: async () => {
        calls.push({ method: 'disconnect' });
        connected = false;
        listeners.forEach((l) => l({ accounts: [] }));
      },
    },
    'standard:events': {
      version: '1.0.0',
      on: (event: string, listener: (change: { accounts?: Account[] }) => void) => {
        if (event !== 'change') return () => undefined;
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    'solana:signMessage': {
      version: '1.1.0',
      signMessage: async (...inputs: { account: Account; message: Uint8Array }[]) =>
        Promise.all(
          inputs.map(async ({ message: m }) => {
            const record = { method: 'signMessage', message: [...m], signature: null as number[] | null, error: null as string | null };
            calls.push(record);
            try {
              if (mode === 'decline') throw declined();
              const signature = await sign(m);
              record.signature = [...signature];
              return { signedMessage: m, signature };
            } catch (e) {
              record.error = message(e);
              throw e;
            }
          }),
        ),
    },
    'solana:signTransaction': {
      version: '1.0.0',
      supportedTransactionVersions: init.versions,
      signTransaction: async (...inputs: { account: Account; transaction: Uint8Array; chain?: string }[]) =>
        Promise.all(
          inputs.map(async ({ transaction, chain }) => {
            const record = { method: 'signTransaction', chain: chain ?? '', transaction: [...transaction], signed: null as number[] | null, error: null as string | null };
            calls.push(record);
            try {
              if (mode === 'decline') throw declined();
              const signed = await signWire(transaction);
              record.signed = [...signed];
              return { signedTransaction: signed };
            } catch (e) {
              record.error = message(e);
              throw e;
            }
          }),
        ),
    },
  };
  if (mode !== 'sign-only') {
    features['solana:signAndSendTransaction'] = {
      version: '1.0.0',
      supportedTransactionVersions: init.versions,
      signAndSendTransaction: async (...inputs: { transaction: Uint8Array; chain?: string }[]) => {
        const error = 'The e2e test wallet never sends a transaction.';
        for (const { transaction, chain } of inputs) calls.push({ method: 'signAndSendTransaction', chain: chain ?? '', transaction: [...transaction], error });
        throw new Error(error);
      },
    };
  }

  const wallet = Object.freeze({
    version: '1.0.0',
    name: init.name,
    icon: init.icon,
    chains: ['solana:mainnet', 'solana:devnet'],
    features,
    get accounts() {
      return connected ? [account] : [];
    },
  });

  const handle = Object.freeze({
    calls: () => JSON.parse(JSON.stringify(calls)),
    setMode: (next: typeof mode) => {
      mode = next;
    },
  });
  // the first wallet installed answers walletCalls and setWalletMode; every one, by its name, walletCallsOf
  if (!('__swapE2eWallet' in window)) Object.defineProperty(window, '__swapE2eWallet', { value: handle });
  const byName = window as unknown as { __swapE2eWallets?: Record<string, typeof handle> };
  byName.__swapE2eWallets = { ...byName.__swapE2eWallets, [init.name]: handle };

  const callback = ({ register }: { register: (w: unknown) => unknown }) => register(wallet);
  try {
    window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: callback }));
  } catch (e) {
    console.error('wallet-standard:register-wallet event could not be dispatched', e);
  }
  try {
    window.addEventListener('wallet-standard:app-ready', (e) => callback((e as CustomEvent).detail));
  } catch (e) {
    console.error('wallet-standard:app-ready event listener could not be added', e);
  }
}

/** Injects the test wallet into every page `page` loads from now on. */
export async function installTestWallet(
  page: Page,
  options: { mode?: WalletMode; seed?: readonly number[]; versions?: readonly TransactionVersion[]; name?: string } = {},
): Promise<{ address: string }> {
  const seed = options.seed ?? TEST_WALLET_SEED;
  const { publicKey, address } = testWalletKeys(seed);
  const versions = [...(options.versions ?? ['legacy', 0])];
  const bytes = (a: string) => [...getAddressEncoder().encode(a as Address)];
  const edits = {
    blockhash: [...getBase58Encoder().encode(REFRESHED_BLOCKHASH)],
    lighthouse: bytes(LIGHTHOUSE),
    stranger: bytes(STRANGER_PROGRAM),
    feeRaise: String(PHANTOM_FEE_RAISE),
    limitRaise: PHANTOM_LIMIT_RAISE,
    feeFactor: String(SOLFLARE_FEE_FACTOR),
  };
  const init: WalletInit = { name: options.name ?? TEST_WALLET_NAME, icon: ICON, mode: options.mode ?? 'approve', pkcs8: pkcs8Of(seed), publicKey: [...publicKey], address, versions, edits };
  await page.addInitScript(walletInitScript, init);
  return { address };
}

/** Every call the page made to the test wallet since it loaded. */
export const walletCalls = (page: Page): Promise<WalletCall[]> =>
  page.evaluate(() => (window as unknown as { __swapE2eWallet: { calls: () => WalletCall[] } }).__swapE2eWallet.calls());

/** Every call the page made to the test wallet installed under `name` since it loaded. */
export const walletCallsOf = (page: Page, name: string): Promise<WalletCall[]> =>
  page.evaluate((n) => (window as unknown as { __swapE2eWallets: Record<string, { calls: () => WalletCall[] }> }).__swapE2eWallets[n]!.calls(), name);

/** Switches the test wallet's mode on the page as loaded. */
export const setWalletMode = (page: Page, mode: WalletMode): Promise<void> =>
  page.evaluate((m) => (window as unknown as { __swapE2eWallet: { setMode: (m: WalletMode) => void } }).__swapE2eWallet.setMode(m), mode);

/** Connects the test wallet through the app's own wallet sheet, as a buyer does. */
export async function connectTestWallet(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByRole('dialog', { name: 'Connect a wallet' }).getByRole('button', { name: new RegExp(TEST_WALLET_NAME) }).click();
  await expect(page.getByRole('button', { name: /^Wallet / })).toBeVisible();
}
