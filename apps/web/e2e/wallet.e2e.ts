// The test wallet itself (e2e/wallet.ts), outside the app: it registers by the Wallet Standard's
// event, its address is the fixed seed's, every signature it makes verifies in Node against that
// key, and each mode answers as it says. Desktop only (playwright.config.ts).
import { verify } from 'node:crypto';
import type { Page } from '@playwright/test';
import {
  AccountRole,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  decompileTransactionMessage,
  getAddressDecoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  getTransactionEncoder,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type Instruction,
} from '@solana/kit';
import { expect, test } from './fixtures.ts';
import {
  LIGHTHOUSE,
  PHANTOM_FEE_RAISE,
  PHANTOM_LIMIT_RAISE,
  REFRESHED_BLOCKHASH,
  STRANGER_PROGRAM,
  TEST_WALLET_NAME,
  TEST_WALLET_SEED,
  base58,
  installTestWallet,
  testWalletKeys,
  walletCalls,
  type TransactionVersion,
  type WalletMode,
} from './wallet.ts';

const { address, publicKey, key } = testWalletKeys();
const OTHER = testWalletKeys(Array.from({ length: 32 }, (_, i) => 200 - i)).publicKey;

/** A page on the app's origin that runs no app: the wallet registers when this page says it is ready. */
async function bare(page: Page, mode: WalletMode, versions?: readonly TransactionVersion[]) {
  await installTestWallet(page, { mode, versions });
  await page.goto('/favicon.svg');
  await page.evaluate(() => {
    const w = window as unknown as { __wallets: unknown[] };
    w.__wallets = [];
    window.dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: { register: (wallet: unknown) => w.__wallets.push(wallet) } }));
  });
}

/** Calls `feature.method(input)` on the registered wallet in the page; byte arrays cross as number[]. */
const call = (page: Page, feature: string, method: string, input: Record<string, unknown>) =>
  page.evaluate(
    async ({ feature, method, input }) => {
      const wallet = (window as unknown as { __wallets: { accounts: unknown[]; features: Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>> }[] }).__wallets[0]!;
      const { accounts } = (await wallet.features['standard:connect']!.connect!({})) as { accounts: unknown[] };
      const args = Object.fromEntries(Object.entries(input).map(([k, v]) => [k, Array.isArray(v) ? new Uint8Array(v as number[]) : v]));
      try {
        const [out] = (await wallet.features[feature]![method]!({ account: accounts[0], ...args })) as Record<string, Uint8Array>[];
        return { ok: Object.fromEntries(Object.entries(out!).map(([k, v]) => [k, [...v]])) };
      } catch (e) {
        return { error: (e as Error).message, code: (e as { code?: number }).code ?? null };
      }
    },
    { feature, method, input },
  );

/** A wire transaction: `signers` required signatures (empty), their keys, a blockhash, no instruction. */
function wireTransaction(signers: Uint8Array[], versioned: boolean): { wire: number[]; message: Buffer } {
  const header = [signers.length, 0, 0];
  const message = Buffer.from([
    ...(versioned ? [0x80] : []),
    ...header,
    signers.length,
    ...signers.flatMap((k) => [...k]),
    ...new Array(32).fill(7),
    0,
    ...(versioned ? [0] : []),
  ]);
  return { wire: [signers.length, ...new Array(64 * signers.length).fill(0), ...message], message };
}

test('registers by the Wallet Standard event, with the fixed seed address and its icon', async ({ page }) => {
  // the seed's address, derived independently of the wallet: a known Ed25519 test identity
  expect(TEST_WALLET_SEED).toHaveLength(32);
  expect(base58(new Uint8Array([0, 0, 1]))).toBe('112');
  expect(base58(new Uint8Array(32))).toBe('11111111111111111111111111111111');
  // the address as @solana/kit reads the same public key, not by this suite's base58
  expect(address).toBe(getAddressDecoder().decode(publicKey));
  await bare(page, 'approve');
  const seen = await page.evaluate(() => {
    const [w] = (window as unknown as { __wallets: { name: string; icon: string; chains: string[]; features: Record<string, unknown>; accounts: unknown[] }[] }).__wallets;
    return { count: (window as unknown as { __wallets: unknown[] }).__wallets.length, name: w!.name, icon: w!.icon, chains: w!.chains, features: Object.keys(w!.features).sort(), accounts: w!.accounts.length };
  });
  expect(seen).toEqual({
    count: 1,
    name: TEST_WALLET_NAME,
    icon: expect.stringMatching(/^data:image\/svg\+xml;base64,[a-z0-9+/=]+$/i),
    chains: ['solana:mainnet', 'solana:devnet'],
    features: ['solana:signAndSendTransaction', 'solana:signMessage', 'solana:signTransaction', 'standard:connect', 'standard:disconnect', 'standard:events'],
    accounts: 0,
  });
});

test('approve: signs a message, and a legacy and a v0 transaction in its own slot, each verified in Node', async ({ page }) => {
  await bare(page, 'approve');
  const text = Buffer.from('Fade Swap e2e message');
  const signed = await call(page, 'solana:signMessage', 'signMessage', { message: [...text] });
  expect(signed.error).toBeUndefined();
  expect(verify(null, text, key, Buffer.from(signed.ok!.signature!))).toBe(true);

  for (const versioned of [false, true]) {
    // the wallet is the second of two signers: its signature lands in slot 1, slot 0 stays empty
    const { wire, message } = wireTransaction([OTHER, publicKey], versioned);
    const out = await call(page, 'solana:signTransaction', 'signTransaction', { transaction: wire, chain: 'solana:mainnet' });
    expect(out.error).toBeUndefined();
    const tx = Buffer.from(out.ok!.signedTransaction!);
    expect(tx.subarray(1, 65).every((b) => b === 0)).toBe(true);
    expect(verify(null, message, key, tx.subarray(65, 129))).toBe(true);
    expect(tx.subarray(129).equals(message)).toBe(true);
  }
});

/** A v1 wire transaction (SIMD-0385, message first): `signers` required signatures, no instruction, then the empty signatures. */
function v1Transaction(signers: Uint8Array[]): { wire: number[]; message: Buffer } {
  const message = Buffer.from([0x81, signers.length, 0, 0, 0, 0, 0, 0, ...new Array(32).fill(7), 0, signers.length, ...signers.flatMap((k) => [...k])]);
  return { wire: [...message, ...new Array(64 * signers.length).fill(0)], message };
}

test('approve: signs a v1 transaction only when it declares version 1, in its own slot after the message', async ({ page }) => {
  await bare(page, 'approve', ['legacy', 0, 1]);
  const declared = await page.evaluate(
    () => (window as unknown as { __wallets: { features: Record<string, { supportedTransactionVersions?: unknown }> }[] }).__wallets[0]!.features['solana:signTransaction']!.supportedTransactionVersions,
  );
  expect(declared).toEqual(['legacy', 0, 1]);
  const { wire, message } = v1Transaction([OTHER, publicKey]);
  const out = await call(page, 'solana:signTransaction', 'signTransaction', { transaction: wire, chain: 'solana:mainnet' });
  expect(out.error).toBeUndefined();
  const tx = Buffer.from(out.ok!.signedTransaction!);
  expect(tx.subarray(0, message.length).equals(message)).toBe(true);
  expect(tx.subarray(message.length, message.length + 64).every((b) => b === 0)).toBe(true);
  expect(verify(null, message, key, tx.subarray(message.length + 64))).toBe(true);
});

test('approve: signs its own slot of a transaction another key signed first, and keeps that signature as it was', async ({ page }) => {
  await bare(page, 'approve', ['legacy', 0, 1]);
  // the other signer's slot already filled: a wallet keeps what it was handed
  const theirs = Array.from({ length: 64 }, (_, i) => (i * 7 + 3) % 256);
  const v1 = v1Transaction([OTHER, publicKey]);
  const v1Wire = [...v1.message, ...theirs, ...new Array(64).fill(0)];
  const out = await call(page, 'solana:signTransaction', 'signTransaction', { transaction: v1Wire, chain: 'solana:mainnet' });
  expect(out.error).toBeUndefined();
  const tx = Buffer.from(out.ok!.signedTransaction!);
  expect(tx.subarray(0, v1.message.length).equals(v1.message)).toBe(true);
  expect([...tx.subarray(v1.message.length, v1.message.length + 64)]).toEqual(theirs);
  expect(verify(null, v1.message, key, tx.subarray(v1.message.length + 64))).toBe(true);
  for (const versioned of [false, true]) {
    const { wire, message } = wireTransaction([OTHER, publicKey], versioned);
    wire.splice(1, 64, ...theirs);
    const signed = await call(page, 'solana:signTransaction', 'signTransaction', { transaction: wire, chain: 'solana:mainnet' });
    const back = Buffer.from(signed.ok!.signedTransaction!);
    expect([...back.subarray(1, 65)]).toEqual(theirs);
    expect(verify(null, message, key, back.subarray(65, 129))).toBe(true);
    expect(back.subarray(129).equals(message)).toBe(true);
  }
});

test('approve: by default declares legacy and v0 only, and refuses a v1 transaction', async ({ page }) => {
  await bare(page, 'approve');
  expect(await call(page, 'solana:signTransaction', 'signTransaction', { transaction: v1Transaction([publicKey]).wire })).toEqual({
    error: 'This wallet does not sign version 1 transactions.',
    code: null,
  });
});

test('approve: refuses a transaction it is not a signer of, and never sends one', async ({ page }) => {
  await bare(page, 'approve');
  const { wire } = wireTransaction([OTHER], false);
  expect(await call(page, 'solana:signTransaction', 'signTransaction', { transaction: wire })).toEqual({
    error: 'This wallet is not a signer of the transaction.',
    code: null,
  });
  const mine = wireTransaction([publicKey], false).wire;
  expect(await call(page, 'solana:signAndSendTransaction', 'signAndSendTransaction', { transaction: mine })).toEqual({
    error: 'The e2e test wallet never sends a transaction.',
    code: null,
  });
  expect((await walletCalls(page)).map((c) => c.method)).toEqual(['connect', 'signTransaction', 'connect', 'signAndSendTransaction']);
});

test("decline: connects, then answers every signature with a user's rejection (4001)", async ({ page }) => {
  await bare(page, 'decline');
  const rejected = { error: 'User rejected the request.', code: 4001 };
  expect(await call(page, 'solana:signMessage', 'signMessage', { message: [1, 2, 3] })).toEqual(rejected);
  expect(await call(page, 'solana:signTransaction', 'signTransaction', { transaction: wireTransaction([publicKey], false).wire })).toEqual(rejected);
  const calls = await walletCalls(page);
  expect(calls.filter((c) => c.method === 'connect')).toHaveLength(2);
  expect(calls.filter((c) => c.method !== 'connect').map((c) => 'error' in c && c.error)).toEqual(['User rejected the request.', 'User rejected the request.']);
});

test('sign-only: declares signing features only, no sign-and-send', async ({ page }) => {
  await bare(page, 'sign-only');
  const features = await page.evaluate(() => Object.keys((window as unknown as { __wallets: { features: object }[] }).__wallets[0]!.features).sort());
  expect(features).toEqual(['solana:signMessage', 'solana:signTransaction', 'standard:connect', 'standard:disconnect', 'standard:events']);
  const { wire, message } = wireTransaction([publicKey], false);
  const out = await call(page, 'solana:signTransaction', 'signTransaction', { transaction: wire });
  expect(verify(null, message, key, Buffer.from(out.ok!.signedTransaction!).subarray(1, 65))).toBe(true);
});

test('single-signer: signs a transaction only it signs, refuses one with a second signer', async ({ page }) => {
  await bare(page, 'single-signer');
  const alone = await call(page, 'solana:signTransaction', 'signTransaction', { transaction: wireTransaction([publicKey], true).wire });
  expect(alone.error).toBeUndefined();
  expect(await call(page, 'solana:signTransaction', 'signTransaction', { transaction: wireTransaction([publicKey, OTHER], true).wire })).toEqual({
    error: 'This wallet does not sign a transaction another key must sign too.',
    code: null,
  });
});

test('empty-others: signs its own slot and returns every other slot empty, the message as handed', async ({ page }) => {
  await bare(page, 'empty-others', ['legacy', 0, 1]);
  const theirs = Array.from({ length: 64 }, (_, i) => (i * 11 + 5) % 256);
  const v1 = v1Transaction([OTHER, publicKey]);
  const out = await call(page, 'solana:signTransaction', 'signTransaction', { transaction: [...v1.message, ...theirs, ...new Array(64).fill(0)] });
  const tx = Buffer.from(out.ok!.signedTransaction!);
  expect(tx.subarray(0, v1.message.length).equals(v1.message)).toBe(true);
  expect(tx.subarray(v1.message.length, v1.message.length + 64).every((b) => b === 0)).toBe(true);
  expect(verify(null, v1.message, key, tx.subarray(v1.message.length + 64))).toBe(true);
  const { wire, message } = wireTransaction([OTHER, publicKey], true);
  wire.splice(1, 64, ...theirs);
  const v0 = Buffer.from((await call(page, 'solana:signTransaction', 'signTransaction', { transaction: wire })).ok!.signedTransaction!);
  expect(v0.subarray(1, 65).every((b) => b === 0)).toBe(true);
  expect(verify(null, message, key, v0.subarray(65, 129))).toBe(true);
  expect(v0.subarray(129).equals(message)).toBe(true);
});

test('change-message: signs and returns the message it was handed with one byte more, the other signatures as handed', async ({ page }) => {
  await bare(page, 'change-message', ['legacy', 0, 1]);
  const theirs = Array.from({ length: 64 }, (_, i) => (i * 13 + 1) % 256);
  const v1 = v1Transaction([OTHER, publicKey]);
  const out = await call(page, 'solana:signTransaction', 'signTransaction', { transaction: [...v1.message, ...theirs, ...new Array(64).fill(0)] });
  const tx = Buffer.from(out.ok!.signedTransaction!);
  const changed = Buffer.concat([v1.message, Buffer.from([0])]);
  expect(tx).toHaveLength(changed.length + 128);
  expect(tx.subarray(0, changed.length).equals(changed)).toBe(true);
  expect([...tx.subarray(changed.length, changed.length + 64)]).toEqual(theirs);
  expect(verify(null, changed, key, tx.subarray(changed.length + 64))).toBe(true);
  const { wire, message } = wireTransaction([OTHER, publicKey], true);
  wire.splice(1, 64, ...theirs);
  const v0 = Buffer.from((await call(page, 'solana:signTransaction', 'signTransaction', { transaction: wire })).ok!.signedTransaction!);
  const changedV0 = Buffer.concat([message, Buffer.from([0])]);
  expect([...v0.subarray(1, 65)]).toEqual(theirs);
  expect(verify(null, changedV0, key, v0.subarray(65, 129))).toBe(true);
  expect(v0.subarray(129).equals(changedV0)).toBe(true);
});

/**
 * A v1 swap's shape, built by @solana/kit: the wallet the fee payer, a second signer (OTHER, as the
 * swap authority), the budget all three fields set, one memo naming OTHER. The wire every slot empty.
 */
function v1Swap() {
  const other = getAddressDecoder().decode(OTHER);
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayer(address as Address, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: '4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM' as Blockhash, lastValidBlockHeight: 100n }, m),
    (m) => appendTransactionMessageInstructions([{ programAddress: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr' as Address, accounts: [{ address: other, role: AccountRole.READONLY_SIGNER }], data: new Uint8Array([104, 105]) }], m),
    (m) => setTransactionMessageConfig({ priorityFeeLamports: 5_000n, computeUnitLimit: 200_000, loadedAccountsDataSizeLimit: 1_000_000 }, m),
  );
  const tx = compileTransaction(message);
  return { wire: [...getTransactionEncoder().encode(tx)], message: Buffer.from(tx.messageBytes), other };
}

/** The wallet's answer to `v1Swap` read by @solana/kit: the message's parts, the slots. */
async function signedV1(page: Page) {
  const swap = v1Swap();
  const out = await call(page, 'solana:signTransaction', 'signTransaction', { transaction: swap.wire, chain: 'solana:mainnet' });
  expect(out.error).toBeUndefined();
  const tx = getTransactionDecoder().decode(new Uint8Array(out.ok!.signedTransaction!));
  const compiled = getCompiledTransactionMessageDecoder().decode(tx.messageBytes) as ReturnType<ReturnType<typeof getCompiledTransactionMessageDecoder>['decode']> & {
    lifetimeToken: string;
    configValues: { value: number | bigint }[];
  };
  const message = { instructions: decompileTransactionMessage(compiled).instructions as readonly Instruction[] };
  return { swap, tx, compiled, message, messageBytes: Buffer.from(tx.messageBytes) };
}

test('phantom-like: refreshes the blockhash, raises its fee and limit, adds Lighthouse first and last, signs that, the other slot left empty', async ({ page }) => {
  await bare(page, 'phantom-like', ['legacy', 0, 1]);
  const { swap, tx, compiled, message, messageBytes } = await signedV1(page);
  expect(compiled.lifetimeToken).toBe(REFRESHED_BLOCKHASH);
  expect(compiled.configValues.map((v) => BigInt(v.value))).toEqual([5_000n + PHANTOM_FEE_RAISE, BigInt(200_000 + PHANTOM_LIMIT_RAISE), 1_000_000n]);
  expect(message.instructions.map((i) => i.programAddress)).toEqual([LIGHTHOUSE, 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', LIGHTHOUSE]);
  expect(message.instructions[0]!.accounts!.map((a) => a.address)).toEqual([address]);
  expect(message.instructions[2]!.accounts!.map((a) => a.address)).toEqual([swap.other]);
  // the memo, the fee payer and the signers as built
  expect(message.instructions[1]!.data).toEqual(new Uint8Array([104, 105]));
  expect(compiled.header.numSignerAccounts).toBe(2);
  expect(tx.signatures[swap.other]).toBeNull();
  expect(verify(null, messageBytes, key, Buffer.from(tx.signatures[address as Address]!))).toBe(true);
  // and a legacy or v0 transaction is refused: the edits are v1's
  expect((await call(page, 'solana:signTransaction', 'signTransaction', { transaction: wireTransaction([publicKey, OTHER], true).wire })).error).toMatch(/version 1 transactions only/);
});

test('add-program: appends an instruction of a program never built naming the second signer, and signs that', async ({ page }) => {
  await bare(page, 'add-program', ['legacy', 0, 1]);
  const { swap, tx, compiled, message, messageBytes } = await signedV1(page);
  expect(compiled.lifetimeToken).toBe('4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM');
  expect(message.instructions.map((i) => i.programAddress)).toEqual(['MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', STRANGER_PROGRAM]);
  expect(message.instructions[1]!.accounts!.map((a) => a.address)).toEqual([swap.other]);
  expect(tx.signatures[swap.other]).toBeNull();
  expect(verify(null, messageBytes, key, Buffer.from(tx.signatures[address as Address]!))).toBe(true);
});

test('change-instruction: flips the first data byte of the last instruction, and signs that', async ({ page }) => {
  await bare(page, 'change-instruction', ['legacy', 0, 1]);
  const { swap, tx, message, messageBytes } = await signedV1(page);
  expect(message.instructions.map((i) => i.programAddress)).toEqual(['MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr']);
  expect(message.instructions[0]!.data).toEqual(new Uint8Array([105, 105]));
  expect(messageBytes.length).toBe(swap.message.length);
  expect(verify(null, messageBytes, key, Buffer.from(tx.signatures[address as Address]!))).toBe(true);
});

test('fill-others: signs its own slot and writes the same signature in every other slot', async ({ page }) => {
  await bare(page, 'fill-others', ['legacy', 0, 1]);
  const { swap, tx, messageBytes } = await signedV1(page);
  expect(messageBytes.equals(swap.message)).toBe(true);
  const own = Buffer.from(tx.signatures[address as Address]!);
  expect(verify(null, messageBytes, key, own)).toBe(true);
  expect(Buffer.from(tx.signatures[swap.other]!).equals(own)).toBe(true);
});
