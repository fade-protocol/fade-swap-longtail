// The live engine's swap, end to end (dist-e2e, `pnpm build:mainnet-e2e`): the mainnet bundle's own
// code quotes, composes, simulates, has the test wallet sign and sends, against the Worker, the RPC
// and Fade's API answered from recordings (e2e/live/world.ts). The transaction it sends is read back
// here, apart from the app: Jupiter's recorded route and one Fade `open_entry` at the planned cost,
// with a minimum out not worse than the screen showed, signed by the wallet and the swap authority,
// and nothing else: every instruction in order, the amount the swap authority receives, its funding
// bounded and all of it swept back to the buyer, the sweep exactly what the simulation left it.
// Desktop only (playwright.config.ts).
import { createPublicKey, verify } from 'node:crypto';
import { getAddressEncoder, getCompiledTransactionMessageDecoder, type Address } from '@solana/kit';
import { isOpenEntry, parseOpenEntry } from '@swapback/fade';
import { findAta } from '../src/engine/fade/state.ts';
import { conversionProbe, valueFromProbe } from '../src/engine/conversion.ts';
import { JUPITER_PROGRAM, readJupiterSwap } from '../src/engine/live/jupiterCheck.ts';
import { expect, test } from './fixtures.ts';
import { BLOCKHASH, PROGRAM, SHARE, SOL, SWAP, TOKEN_ACCOUNT_RENT, USDC, pageRequests, readWire, serveLive, stepOf } from './live/world.ts';
import { LIGHTHOUSE, PHANTOM_FEE_RAISE, PHANTOM_LIMIT_RAISE, REFRESHED_BLOCKHASH, SOLFLARE_FEE_FACTOR, base58, connectTestWallet, installTestWallet, testWalletKeys, walletCalls } from './wallet.ts';

/** Whether `signature` is `signer`'s Ed25519 signature over `message`, checked in Node. */
const signedBy = (signer: Address, message: Uint8Array, signature: Uint8Array) => {
  const x = Buffer.from(getAddressEncoder().encode(signer)).toString('base64url');
  return verify(null, message, createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' }), signature);
};

test('swaps 100 USDC to SOL: the sent transaction is the route and the entry the screen showed', async ({ page }) => {
  const { address } = await installTestWallet(page, { versions: ['legacy', 0, 1] });
  const world = await serveLive(page, address);
  world.result = { kind: 'settled', reward: 25_000_000n };
  await page.goto('/');
  await connectTestWallet(page);
  await page.locator('#pay-amount').fill('100');

  // the quote the screen shows: the recorded build's, its minimum (Jupiter's less 10 bp,
  // MIN_OUT_TOLERANCE_BPS: 1.4032 less 0.0014) and the entry's 1 %
  await expect(page.getByRole('button', { name: 'Swap', exact: true })).toBeEnabled();
  await expect(page.locator('.amount-out')).toHaveText('1.4103');
  const details = page.locator('.tx-rows');
  await expect(details.locator('div', { hasText: 'Minimum received' })).toContainText('1.4018 SOL');
  await expect(details.locator('div', { hasText: 'Reward fee' })).toContainText('1.00 USDC (1%)');
  await expect(details.locator('div', { hasText: 'Route' })).toContainText('Phoenix');
  expect(world.count('sendTransaction')).toBe(0);
  // the swap's reads sent while the quote is shown (engine/warm.ts): its live read and a blockhash
  await expect.poll(async () => (await pageRequests(page)).filter((r) => r.method === 'getLatestBlockhash').length).toBe(1);
  const shown = (await pageRequests(page)).length;

  await page.getByRole('button', { name: 'Swap', exact: true }).click();
  await expect.poll(() => world.sent.length).toBe(1);
  // the history is read 1.5 s after the send on the page's clock, then every 2 s
  await page.clock.runFor(1_500);
  // the word the screen reads out: the other one is hidden from assistive technology
  await expect(page.getByRole('heading', { level: 1 })).toHaveAccessibleName('Swap rewarded');
  await expect(page.locator('.result-reward')).toHaveText('+25.00 USDC');

  // the reads the entry needs went out before the route's build, not after it: the live read (its
  // integrator record among them) and a blockhash while the quote was shown, and a fresher blockhash
  // at the press of Swap, asked before the build, once
  const asked = await pageRequests(page);
  const build = asked.findIndex((r) => r.path === '/v1/build');
  const blockhashes = asked.flatMap((r, i) => (r.method === 'getLatestBlockhash' ? [i] : []));
  expect(build).toBeGreaterThan(shown);
  expect(blockhashes).toHaveLength(2);
  expect(blockhashes[0]).toBeLessThan(shown);
  expect(blockhashes[1]).toBeGreaterThanOrEqual(shown);
  expect(blockhashes[1]).toBeLessThan(build);
  // the screen read the share and odds it showed, while the result was checked and after
  await expect(page.locator('.receipt > div', { hasText: 'Reward chance' })).toContainText(/% back, 1 in [\d.]+$/);

  // one send, with the preflight on, of what the wallet returned with the swap authority's
  // signature added: the wallet signed first, T's slot empty, and T last (docs/architecture.md §5)
  expect(world.count('sendTransaction')).toBe(1);
  expect(world.count('simulateTransaction')).toBe(1);
  const send = world.rpcCalls.find((c) => c.method === 'sendTransaction')!;
  expect(send.params[1]).toEqual({ encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed' });
  const simulation = world.rpcCalls.find((c) => c.method === 'simulateTransaction')!;
  expect(simulation.params[1]).toMatchObject({ sigVerify: false });
  const signs = (await walletCalls(page)).filter((c) => c.method === 'signTransaction');
  expect(signs).toHaveLength(1);
  expect(signs[0]!.chain).toBe('solana:mainnet');
  const wire = world.sent[0]!;
  const { tx, feePayer, signers, instructions } = readWire(wire);
  const returned = new Uint8Array(signs[0]!.signed!);
  const walletSigned = readWire(returned).tx;
  expect(Buffer.from(tx.messageBytes).equals(Buffer.from(walletSigned.messageBytes))).toBe(true);
  expect(feePayer).toBe(address);
  expect(signers).toHaveLength(2);
  const authority = signers.find((s) => s !== address)!;
  const message = new Uint8Array(tx.messageBytes);
  expect(signedBy(address as Address, message, new Uint8Array(tx.signatures[address as Address]!))).toBe(true);
  expect(signedBy(authority, message, new Uint8Array(tx.signatures[authority]!))).toBe(true);
  // what the wallet was handed: the message built, every slot empty, T's too
  const handed = readWire(new Uint8Array(signs[0]!.transaction)).tx;
  expect(Buffer.from(handed.messageBytes).equals(Buffer.from(message))).toBe(true);
  expect(handed.signatures[address as Address]).toBeNull();
  expect(handed.signatures[authority]).toBeNull();
  // what was sent: the wallet's bytes, byte for byte, but T's 64 bytes added in its slot
  expect(walletSigned.signatures[authority]).toBeNull();
  const expected = new Uint8Array(returned);
  expected.set(tx.signatures[authority]!, message.length + 64);
  expect(Buffer.from(wire).equals(Buffer.from(expected))).toBe(true);
  expect(testWalletKeys().address).toBe(address);

  // Jupiter's recorded route for the authority: the amount shown in, a minimum out not below the one shown
  const swaps = instructions.filter((i) => i.programAddress === JUPITER_PROGRAM);
  expect(swaps).toHaveLength(1);
  const jup = readJupiterSwap(new Uint8Array(swaps[0]!.data!))!;
  expect(jup.amountIn).toBe(SWAP.inAmount);
  expect(jup.minOut).toBeGreaterThanOrEqual(SWAP.minOut);
  expect(Number(jup.minOut) / 1e9).toBeGreaterThanOrEqual(1.4032);

  // one Fade entry on the configured program, at the planned cost (1 % of 100 USDC), paid by the buyer
  const opens = instructions.filter((i) => isOpenEntry(i, PROGRAM));
  expect(opens).toHaveLength(1);
  expect(instructions.filter((i) => i.programAddress === PROGRAM)).toHaveLength(1);
  const entry = parseOpenEntry(opens[0]!);
  expect(entry.data.cost).toBe(SWAP.inAmount / 100n);
  expect(entry.declared.payer).toBe(address);
  expect(entry.declared.usdcMint).toBe(USDC);
  expect([entry.declared.funderUsdc, entry.tail.shareAccount].filter(Boolean)).toContain(SHARE);

  // nothing else: every instruction, in order, and the money each one moves. The buyer opens his
  // SOL account and his entry, funds the swap authority T, which opens its two accounts (Jupiter's
  // wSOL one, its USDC one), receives exactly the amount shown, swaps, and gives everything back:
  // Jupiter closes T's wSOL account to T, T's USDC account and the buyer's wSOL account close to
  // the buyer, and the last transfer sweeps T's rest to him.
  const steps = instructions.map(stepOf);
  expect(steps.map((s) => s.kind)).toEqual([
    'createAta',
    'fadeOpenEntry',
    'systemTransfer',
    'createAta',
    'createAta',
    'tokenTransfer',
    'jupiterSwap',
    'tokenClose',
    'tokenClose',
    'tokenClose',
    'systemTransfer',
    'memo',
  ]);
  const [buyerSol, , fund, tWsolOpen, tUsdcOpen, moveIn, , tWsolClose, tUsdcClose, buyerSolClose, sweep] = steps;
  const buyer = address as Address;
  const buyerUsdc = await findAta(buyer, USDC);
  const buyerWsol = await findAta(buyer, SOL);
  const [tUsdc, tWsol] = [await findAta(authority, USDC), await findAta(authority, SOL)];
  expect(buyerSol).toEqual({ kind: 'createAta', payer: buyer, ata: buyerWsol, owner: buyer, mint: SOL });
  expect(tWsolOpen).toEqual({ kind: 'createAta', payer: authority, ata: tWsol, owner: authority, mint: SOL });
  expect(tUsdcOpen).toEqual({ kind: 'createAta', payer: authority, ata: tUsdc, owner: authority, mint: USDC });
  expect(moveIn).toEqual({ kind: 'tokenTransfer', from: buyerUsdc, to: tUsdc, authority: buyer, amount: SWAP.inAmount });
  expect(tWsolClose).toEqual({ kind: 'tokenClose', account: tWsol, to: authority, authority });
  expect(tUsdcClose).toEqual({ kind: 'tokenClose', account: tUsdc, to: buyer, authority });
  expect(buyerSolClose).toEqual({ kind: 'tokenClose', account: buyerWsol, to: buyer, authority: buyer });
  // T's funding: the rent of the two accounts it opens, with a margin, never more
  if (fund.kind !== 'systemTransfer' || sweep.kind !== 'systemTransfer') throw new Error('not the funding and the sweep');
  expect([fund.from, fund.to]).toEqual([buyer, authority]);
  expect(fund.lamports).toBeGreaterThanOrEqual(2n * TOKEN_ACCOUNT_RENT);
  expect(fund.lamports).toBeLessThanOrEqual((2n * TOKEN_ACCOUNT_RENT * 5n) / 4n);
  // the sweep: exactly what the simulation left T, and with T's USDC account's rent all of the funding comes back
  expect(world.simulations).toHaveLength(1);
  expect(world.simulations[0]!.authority).toBe(authority);
  expect([sweep.from, sweep.to]).toEqual([authority, buyer]);
  expect(sweep.lamports).toBe(world.simulations[0]!.authorityLamports);
  expect(sweep.lamports + TOKEN_ACCOUNT_RENT).toBe(fund.lamports);

  // the proof link is the sent transaction
  const signature = page.getByRole('link', { name: 'View' });
  await expect(signature).toHaveAttribute('href', /^https:\/\/explorer\.solana\.com\/tx\/[1-9A-HJ-NP-Za-km-z]{64,88}$/);
});

test('a Phantom-like wallet (a refreshed blockhash, its own fee and limit, Lighthouse naming T): T signs what it returned, sent and landed though the blockhash built is gone', async ({ page }) => {
  const { address } = await installTestWallet(page, { mode: 'phantom-like', versions: ['legacy', 0, 1] });
  const world = await serveLive(page, address);
  world.result = { kind: 'settled', reward: 25_000_000n };
  // by the send, the RPC no longer knows the blockhash built: only the wallet's
  world.blockhashes.delete(BLOCKHASH);
  await page.goto('/');
  await connectTestWallet(page);
  await page.locator('#pay-amount').fill('100');
  await page.getByRole('button', { name: 'Swap', exact: true }).click();
  await expect.poll(() => world.sent.length).toBe(1);
  await page.clock.runFor(1_500);
  await expect(page.getByRole('heading', { level: 1 })).toHaveAccessibleName('Swap rewarded');

  const [asked] = (await walletCalls(page)).filter((c) => c.method === 'signTransaction');
  const handed = readWire(new Uint8Array(asked!.transaction));
  const returned = readWire(new Uint8Array(asked!.signed!));
  const sent = readWire(world.sent[0]!);
  const authority = sent.signers.find((s) => s !== address)!;
  const built = getCompiledTransactionMessageDecoder().decode(handed.tx.messageBytes) as { lifetimeToken: string; configValues: { value: number | bigint }[] };
  const signed = getCompiledTransactionMessageDecoder().decode(sent.tx.messageBytes) as { lifetimeToken: string; configValues: { value: number | bigint }[] };
  // sent: the wallet's own message, as it returned it, its signature, and T's over that message
  expect(Buffer.from(sent.tx.messageBytes).equals(Buffer.from(returned.tx.messageBytes))).toBe(true);
  expect(Buffer.from(sent.tx.messageBytes).equals(Buffer.from(handed.tx.messageBytes))).toBe(false);
  expect(Buffer.from(sent.tx.signatures[address as Address]!).equals(Buffer.from(returned.tx.signatures[address as Address]!))).toBe(true);
  expect(returned.tx.signatures[authority]).toBeNull();
  expect(signedBy(authority, new Uint8Array(sent.tx.messageBytes), new Uint8Array(sent.tx.signatures[authority]!))).toBe(true);
  // the wallet's changes, kept: its blockhash, its fee and limit, its Lighthouse assertions first and last
  expect(built.lifetimeToken).toBe(BLOCKHASH);
  expect(signed.lifetimeToken).toBe(REFRESHED_BLOCKHASH);
  expect(BigInt(signed.configValues[0]!.value)).toBe(BigInt(built.configValues[0]!.value) + PHANTOM_FEE_RAISE);
  expect(Number(signed.configValues[1]!.value)).toBe(Number(built.configValues[1]!.value) + PHANTOM_LIMIT_RAISE);
  expect(sent.instructions).toHaveLength(handed.instructions.length + 2);
  expect([sent.instructions[0]!.programAddress, sent.instructions.at(-1)!.programAddress]).toEqual([LIGHTHOUSE, LIGHTHOUSE]);
  expect(sent.instructions.at(-1)!.accounts!.map((a) => a.address)).toEqual([authority]);
  expect(stepOf(sent.instructions[0]!)).toEqual({ kind: 'lighthouse' });
  // one send, preflight on; what the screen follows is the signature of the bytes sent
  expect(world.count('sendTransaction')).toBe(1);
  await expect(page.getByRole('link', { name: 'View' })).toHaveAttribute('href', `https://explorer.solana.com/tx/${base58(new Uint8Array(sent.tx.signatures[address as Address]!))}`);
});

test('a Solflare-like wallet (declares legacy and 0, signs v1, its priority fee raised tenfold): connects untold, T signs, sent and landed', async ({ page }) => {
  const { address } = await installTestWallet(page, { mode: 'solflare-like', versions: ['legacy', 0] });
  const world = await serveLive(page, address);
  world.result = { kind: 'settled', reward: 25_000_000n };
  await page.goto('/');
  await connectTestWallet(page);
  await page.locator('#pay-amount').fill('100');
  await expect(page.locator('.amount-out')).toHaveText('1.4103');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.getByRole('button', { name: 'Swap', exact: true }).click();
  await expect.poll(() => world.sent.length).toBe(1);
  await page.clock.runFor(1_500);
  await expect(page.getByRole('heading', { level: 1 })).toHaveAccessibleName('Swap rewarded');

  const [asked] = (await walletCalls(page)).filter((c) => c.method === 'signTransaction');
  const handed = readWire(new Uint8Array(asked!.transaction));
  const sent = readWire(world.sent[0]!);
  const built = getCompiledTransactionMessageDecoder().decode(handed.tx.messageBytes) as { version: number; configValues: { value: number | bigint }[] };
  const signed = getCompiledTransactionMessageDecoder().decode(sent.tx.messageBytes) as { configValues: { value: number | bigint }[] };
  // asked in v1 though it did not declare it; only its fee moved, every other budget field and instruction as built
  expect(built.version).toBe(1);
  expect(BigInt(signed.configValues[0]!.value)).toBe(BigInt(built.configValues[0]!.value) * SOLFLARE_FEE_FACTOR);
  expect(signed.configValues.slice(1).map((v) => Number(v.value))).toEqual(built.configValues.slice(1).map((v) => Number(v.value)));
  expect(sent.instructions).toHaveLength(handed.instructions.length);
  expect(sent.signers).toHaveLength(2);
  expect(world.count('sendTransaction')).toBe(1);
});

test('the history on the mainnet bundle: the swap just made, with its share, its odds and its result', async ({ page }) => {
  const { address } = await installTestWallet(page, { versions: ['legacy', 0, 1] });
  const world = await serveLive(page, address);
  world.result = { kind: 'settled', reward: 0n };
  await page.goto('/');
  await connectTestWallet(page);
  await page.locator('#pay-amount').fill('100');
  await page.getByRole('button', { name: 'Swap', exact: true }).click();
  await expect.poll(() => world.sent.length).toBe(1);
  await page.clock.runFor(1_500);
  await expect(page.locator('.receipt > div', { hasText: 'Reward' }).last()).toContainText('No reward');
  await page.getByRole('button', { name: 'Done' }).click();

  await page.getByRole('button', { name: /^Wallet / }).click();
  await page.getByRole('menuitem', { name: 'History' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'History' })).toBeVisible();
  const row = page.locator('.history-row');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('100.00 USDC → 1.4103 SOL');
  await expect(row).toContainText(/% back, 1 in [\d.]+ · just now/);
  await expect(row.locator('.history-outcome')).toHaveText('No reward');
});

test('swaps SOL to BONK for a buyer without USDC: the swap, its conversion into his own USDC account, then the entry, in one transaction', async ({ page }) => {
  const { address } = await installTestWallet(page, { versions: ['legacy', 0, 1] });
  const world = await serveLive(page, address, { usdc: null });
  world.result = { kind: 'settled', reward: 0n };
  await page.goto('/');
  await connectTestWallet(page);
  await page.getByRole('button', { name: 'Switch the two tokens' }).click();
  await page.getByRole('button', { name: 'Receive USDC, change token' }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^Bonk/ }).click();
  await page.locator('#pay-amount').fill('0.813');

  // the quote: the swap's, and the conversion's that pays its entry (1.005 % of the input), both price impacts
  const amountIn = 813_000_000n;
  const probe = conversionProbe(amountIn);
  // the fixture table's quote (SOL at 141 USD) and its 0.5 % minimum
  const probeMin = (((probe * 141n) / 1_000n) * 9_950n) / 10_000n;
  const cost = valueFromProbe(probeMin) / 100n;
  await expect(page.getByRole('button', { name: 'Swap', exact: true })).toBeEnabled();
  await page.locator('.tx-details summary').click();
  const details = page.locator('.tx-rows');
  await expect(details.locator('div', { hasText: /^Reward fee paid with/ })).toContainText('SOL swapped to USDC');
  await expect(details.locator('div', { hasText: /^Conversion price impact/ })).toBeVisible();
  await expect(details.locator('div', { hasText: /^Price impact/ })).toBeVisible();
  // the fee line keeps its meaning: the entry's cost, 1 % of the swap's value
  await expect(details.locator('div', { hasText: /^Reward fee\d/ })).toContainText(`${(Number(cost) / 1e6).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 })} USDC (1%)`);

  await page.getByRole('button', { name: 'Swap', exact: true }).click();
  await expect.poll(() => world.sent.length).toBe(1);
  expect(world.count('simulateTransaction')).toBe(1);
  // two build calls, each after its own sign quote with the same taker
  expect(world.workerCount('/v1/build+taker')).toBe(2);
  expect(world.workerCount('/v1/quote+taker')).toBe(2);

  const { signers, instructions } = readWire(world.sent[0]!);
  const buyer = address as Address;
  const authority = signers.find((s) => s !== buyer)!;
  expect(signers).toHaveLength(2);
  const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' as Address;
  const [buyerUsdc, buyerBonk, tWsol, tBonk, tUsdc] = await Promise.all([findAta(buyer, USDC), findAta(buyer, BONK), findAta(authority, SOL), findAta(authority, BONK), findAta(authority, USDC)]);
  const steps = instructions.map(stepOf);
  expect(steps.map((s) => s.kind)).toEqual([
    'createAta',
    'createAta',
    'systemTransfer',
    'createAta',
    'systemTransfer',
    'syncNative',
    'createAta',
    'systemTransfer',
    'syncNative',
    'createAta',
    'jupiterSwap',
    'jupiterSwap',
    'fadeOpenEntry',
    'tokenClose',
    'tokenClose',
    'tokenClose',
    'systemTransfer',
    'memo',
  ]);
  // his USDC account and his BONK account first; T's wSOL account opened once, wrapped once per route
  expect(steps[0]).toEqual({ kind: 'createAta', payer: buyer, ata: buyerUsdc, owner: buyer, mint: USDC });
  expect(steps[1]).toEqual({ kind: 'createAta', payer: buyer, ata: buyerBonk, owner: buyer, mint: BONK });
  expect(steps[3]).toEqual({ kind: 'createAta', payer: authority, ata: tWsol, owner: authority, mint: SOL });
  expect(steps[4]).toEqual({ kind: 'systemTransfer', from: authority, to: tWsol, lamports: amountIn });
  expect(steps[7]).toEqual({ kind: 'systemTransfer', from: authority, to: tWsol, lamports: probe });
  // the swap to his BONK account, then the conversion to his USDC account, then the entry paid from it
  expect(steps[10]).toMatchObject({ kind: 'jupiterSwap', authority, source: tWsol, destination: buyerBonk, amountIn });
  expect(steps[11]).toMatchObject({ kind: 'jupiterSwap', authority, source: tWsol, destination: buyerUsdc, amountIn: probe });
  const conv = steps[11];
  if (conv.kind !== 'jupiterSwap') throw new Error('not the conversion');
  expect(conv.minOut).toBeGreaterThanOrEqual(cost);
  const entry = parseOpenEntry(instructions.find((i) => isOpenEntry(i, PROGRAM))!);
  expect(entry.data.cost).toBe(cost);
  expect(entry.declared.funderUsdc).toBe(buyerUsdc);
  // T's accounts back to him, T's rest swept, exactly what the simulation left it
  expect(steps[13]).toEqual({ kind: 'tokenClose', account: tWsol, to: authority, authority });
  expect(steps.slice(14, 16)).toEqual([
    { kind: 'tokenClose', account: tBonk, to: buyer, authority },
    { kind: 'tokenClose', account: tUsdc, to: buyer, authority },
  ]);
  const sweep = steps[16];
  if (sweep.kind !== 'systemTransfer') throw new Error('not the sweep');
  expect([sweep.from, sweep.to, sweep.lamports]).toEqual([authority, buyer, world.simulations[0]!.authorityLamports]);
  await page.clock.runFor(2_500);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
});

test('SOL to BONK: a buyer whose USDC moved since the screen read it is refused before signing, and the screen then shows the conversion', async ({ page }) => {
  const { address } = await installTestWallet(page, { versions: ['legacy', 0, 1] });
  const world = await serveLive(page, address);
  await page.goto('/');
  await connectTestWallet(page);
  await page.getByRole('button', { name: 'Switch the two tokens' }).click();
  await page.getByRole('button', { name: 'Receive USDC, change token' }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^Bonk/ }).click();
  await page.locator('#pay-amount').fill('0.813');
  await page.locator('.tx-details summary').click();
  await expect(page.locator('.tx-rows div', { hasText: /^Reward fee paid with/ })).toContainText('USDC in your wallet');
  // his USDC spent elsewhere: the engine's fresh read decides a conversion the screen did not show
  await world.setUsdc(0n);
  await page.getByRole('button', { name: 'Swap', exact: true }).click();
  await expect(page.getByText('Your USDC balance changed, so the reward entry would be paid another way than shown.')).toBeVisible();
  expect(world.sent).toHaveLength(0);
  expect(world.workerCount('/v1/build+taker')).toBe(0);
  expect((await walletCalls(page)).filter((c) => c.method === 'signTransaction')).toHaveLength(0);
  // the balances read again after the refusal: the screen now shows the conversion
  await expect(page.locator('.tx-rows div', { hasText: /^Reward fee paid with/ })).not.toContainText('USDC in your wallet');
});

test('swaps SOL to BONK for a buyer who holds USDC: one route, the entry first, paid from his USDC', async ({ page }) => {
  const { address } = await installTestWallet(page, { versions: ['legacy', 0, 1] });
  const world = await serveLive(page, address);
  await page.goto('/');
  await connectTestWallet(page);
  await page.getByRole('button', { name: 'Switch the two tokens' }).click();
  await page.getByRole('button', { name: 'Receive USDC, change token' }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^Bonk/ }).click();
  await page.locator('#pay-amount').fill('0.813');
  await page.locator('.tx-details summary').click();
  await expect(page.locator('.tx-rows div', { hasText: /^Reward fee paid with/ })).toContainText('USDC in your wallet');
  await page.getByRole('button', { name: 'Swap', exact: true }).click();
  await expect.poll(() => world.sent.length).toBe(1);
  // one build, the swap's own: no conversion asked
  expect(world.workerCount('/v1/build+taker')).toBe(1);
  const { instructions } = readWire(world.sent[0]!);
  const buyerUsdc = await findAta(address as Address, USDC);
  const kinds = instructions.map(stepOf).map((s) => s.kind);
  expect(kinds.filter((k) => k === 'jupiterSwap')).toHaveLength(1);
  expect(kinds.indexOf('fadeOpenEntry')).toBeLessThan(kinds.indexOf('jupiterSwap'));
  const swap = instructions.map(stepOf).find((s) => s.kind === 'jupiterSwap');
  expect(swap).toMatchObject({ amountIn: 813_000_000n });
  expect(parseOpenEntry(instructions.find((i) => isOpenEntry(i, PROGRAM))!).declared.funderUsdc).toBe(buyerUsdc);
});

test('the default share comes from the settings the Worker serves on its own origin (GET /v1/config), kept on the device; with none, 100%', async ({ page }) => {
  const { address } = await installTestWallet(page, { versions: ['legacy', 0, 1] });
  await serveLive(page, address);
  let answer = { status: 200, body: JSON.stringify({ schema: 1, version: 3, updatedAt: '2026-12-09T10:00:00Z', values: { defaultShare: '25', unknown: 'x' } }) };
  const asked: string[] = [];
  await page.route('**/v1/config', (route) => {
    asked.push(route.request().url());
    return route.fulfill({ status: answer.status, contentType: 'application/json', body: answer.body });
  });
  const share = (s: string) => page.getByRole('group', { name: 'Share of your swap that can come back' }).getByRole('button', { name: new RegExp(`^${s} back`) });
  await page.goto('/');
  await expect(share('25%')).toHaveAttribute('aria-pressed', 'true');
  expect(asked).toEqual([`${new URL(page.url()).origin}/v1/config`]);
  expect(JSON.parse((await page.evaluate(() => localStorage.getItem('swapback.config.v1.mainnet')))!)).toMatchObject({ values: { defaultShare: '25' }, version: 3 });
  // nothing stored for the wallet: it follows the settings until it picks
  expect(await page.evaluate(() => localStorage.getItem('swapback.share.v2.device'))).toBeNull();

  // the Worker failing: the device's copy starts the app
  answer = { status: 503, body: '{"error":"unavailable"}' };
  await page.reload();
  await expect(share('25%')).toHaveAttribute('aria-pressed', 'true');
  // the Worker's own fallback (version 0, its compiled defaults): not kept, the device's copy stays
  answer = { status: 200, body: JSON.stringify({ schema: 1, version: 0, updatedAt: null, values: { defaultShare: '100' } }) };
  const fallback = page.waitForResponse('**/v1/config');
  await page.reload();
  await fallback;
  // the answer read and handled (a flip to 100% would show by then)
  await page.waitForTimeout(300);
  await expect(share('25%')).toHaveAttribute('aria-pressed', 'true');
  expect(JSON.parse((await page.evaluate(() => localStorage.getItem('swapback.config.v1.mainnet')))!)).toMatchObject({ version: 3 });
  // a pick wins over the settings, even when a new one arrives
  await share('50%').click();
  answer = { status: 200, body: JSON.stringify({ schema: 1, version: 4, updatedAt: null, values: { defaultShare: '10' } }) };
  await page.reload();
  await expect(share('50%')).toHaveAttribute('aria-pressed', 'true');

  // no copy, no pick, and an answer that is not the settings: the compiled 100%
  answer = { status: 200, body: '<!doctype html>' };
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(share('100%')).toHaveAttribute('aria-pressed', 'true');
});

test('a wallet that declares no v1 connects untold, is asked to sign the v1 swap, and its failure reads as the v1 refusal', async ({ page }) => {
  // what the wallet declares is a hint (docs/spikes/2026-12-12-wallet-v1.md); this one refuses v1 as Phantom 26.46 does
  const { address } = await installTestWallet(page, { versions: ['legacy', 0] });
  const world = await serveLive(page, address);
  await page.goto('/');
  await connectTestWallet(page);
  const notice = 'Your wallet can’t sign this kind of transaction yet, so nothing was sent. Solflare and the Seeker wallet can, and so can Phantom on a computer.';
  await page.locator('#pay-amount').fill('100');
  await expect(page.locator('.amount-out')).toHaveText('1.4103');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.getByRole('button', { name: 'Swap', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText(notice);
  await expect(page.getByRole('alert')).not.toContainText('Try another amount');
  // its "Why?" says why, and which wallets sign v1
  await page.getByRole('alert').getByRole('button', { name: /Why\?/ }).click();
  await expect(page.getByRole('dialog')).toContainText('Some wallets can’t sign v1 yet. Solflare and the Seeker wallet can, and so can Phantom on a computer.');
  expect(world.workerCount('/v1/build+taker')).toBe(1);
  expect((await walletCalls(page)).filter((c) => c.method === 'signTransaction')).toHaveLength(1);
  expect(world.count('sendTransaction')).toBe(0);
});

test('the token picker lists the tokens the wallet holds first, by value, from one read of its token accounts', async ({ page }) => {
  const { address } = await installTestWallet(page, { versions: ['legacy', 0, 1] });
  const world = await serveLive(page, address);
  await page.goto('/');
  await connectTestWallet(page);
  await page.getByRole('button', { name: 'Pay with USDC, change token' }).click();
  const sheet = page.getByRole('dialog', { name: 'You pay' });
  // 10 SOL at 141 USD, then 1,000 USDC; the others under "Popular"
  const headings = sheet.locator('.list-heading');
  await expect(headings).toHaveText(['Your tokens', 'Popular']);
  const rows = sheet.locator('.token-list > .row');
  await expect(rows.nth(0)).toContainText('SOL');
  // on the right, the amount held over its value; the line under the name no longer repeats it
  await expect(rows.nth(0).locator('.row-held .held')).toHaveText('10');
  await expect(rows.nth(0).locator('.row-held .row-value')).toHaveText('$1,410.00');
  await expect(rows.nth(0).locator('.row-sub')).not.toContainText('10.0');
  await expect(rows.nth(1)).toContainText('USDC');
  await expect(rows.nth(2)).toContainText('USDT');
  await expect.poll(() => world.count('getTokenAccountsByOwner')).toBe(1);
});
