// The world the live engine meets in the end-to-end suite (`pnpm build:mainnet-e2e`, dist-e2e):
// Fade Swap's Worker (`/v1/*`), its RPC proxy (`/rpc`) and Fade's API, all answered in the test
// from committed recordings and fixture state, so the bundle that runs is the mainnet live engine
// and nothing leaves the browser. Its hosts are reserved `.invalid` names (e2e/live/values.json):
// whatever no route here answers, the suite's guard aborts and fails (e2e/fixtures.ts).
//
// - The Worker: the token lists and prices from the fixture table, a quote from Jupiter's recorded
//   build (`build-usdc-sol-authority-v1`, 100 USDC to SOL) or, for any other ask, from the table's
//   prices; the two sign token stages as the Worker issues them; the build as Jupiter recorded it,
//   rewritten for the swap authority the page generated and the buyer's own SOL account
//   (`forAuthority`, src/engine/live/testing.ts); for a pair without USDC, M4's recorded SOL to
//   BONK route and SOL to USDC conversion, rescaled to the amount asked (`rescaled`).
// - The RPC: a small chain. Fade's Config, vault, revealer state and active hash chain (encoded
//   with the published client), the buyer's SOL and USDC, the Rent sysvar; every other account
//   missing. The unsigned simulation runs the transaction on that state (`execute`, a small
//   runtime): every transfer, account opened and closed, the swap at its minimum out and Fade's
//   entry move what they say, so the app's own effects check reads what the transaction does, and
//   an instruction the runtime does not know fails the test instead of being left out. A send with
//   the preflight on (the swap's first) runs as the RPC's: every signature verified over the
//   message, its blockhash one the RPC knows (`blockhashes`: the one it answers and the one a
//   `phantom-like` wallet refreshes it with, e2e/wallet.ts), the transaction run on that state;
//   a refusal answers the RPC's error and forwards nothing. Sends forwarded are recorded
//   (`sent`) and never go anywhere.
// - Fade's API: the wallet history, which shows the entry with its result once a swap was sent.
//
// Each boundary takes a fault (`world.worker`, `world.rpc`, `world.simulationError`): a status, a
// body, or an aborted request, so the suite reaches every M6 state the way the network would.
import { createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Page, Route } from '@playwright/test';
import {
  address,
  decompileTransactionMessage,
  getAddressDecoder,
  getAddressEncoder,
  getBase58Decoder,
  getBase64Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Address,
  type Instruction,
  type ReadonlyUint8Array,
} from '@solana/kit';
import {
  ChainStatus,
  findConfigPda,
  findHashChainPda,
  findIntegratorPda,
  findRevealerStatePda,
  findVaultPda,
  getConfigDecoder,
  getConfigEncoder,
  getConfigSize,
  getHashChainDecoder,
  getHashChainEncoder,
  getHashChainSize,
  getRevealerStateDecoder,
  getRevealerStateEncoder,
  getRevealerStateSize,
  getVaultDecoder,
  getVaultEncoder,
  getVaultSize,
  isOpenEntry,
  parseOpenEntry,
} from '@swapback/fade';
import { findAta } from '../../src/engine/fade/state.ts';
import { decodeRent, rentExempt } from '../../src/engine/live/effects.ts';
import { JUPITER_PROGRAM, minOutOf, readJupiterSwap } from '../../src/engine/live/jupiterCheck.ts';
import { RENT_STATE, TREASURY, forAuthority, recorded, workerBuild } from '../../src/engine/live/testing.ts';
import { T0 } from '../fixtures.ts';
import { LIGHTHOUSE, REFRESHED_BLOCKHASH } from '../wallet.ts';

// ---- the bundle's configuration (the values dist-e2e is built with) ----

const values = JSON.parse(readFileSync(new URL('./values.json', import.meta.url), 'utf8')) as Record<string, string>;
export const SWAP_API = values.VITE_MAINNET_SWAP_API_URL!;
export const RPC_URL = values.VITE_MAINNET_RPC_URL!;
export const FADE_API = values.VITE_MAINNET_FADE_API_URL!;
export const PROGRAM = address(values.VITE_MAINNET_FADE_PROGRAM!);
export const USDC = address(values.VITE_MAINNET_USDC_MINT!);
export const SHARE = address(values.VITE_MAINNET_SHARE_ACCOUNT!);
export const SOL = address('So11111111111111111111111111111111111111112');
const SYSTEM = address('11111111111111111111111111111111');
const TOKEN_PROGRAM = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const RENT_SYSVAR = address('SysvarRent111111111111111111111111111111111');

// ---- the recorded swap ----

/** Jupiter's recorded build for 100 USDC to SOL under a swap authority: the swap the suite makes. */
export const RECORDED = 'build-usdc-sol-authority-v1';
const body = recorded(RECORDED);
/** The swap as the screen asks for it: the app's default pair and amount. */
export const SWAP = {
  inputMint: body.inputMint,
  outputMint: body.outputMint,
  inAmount: BigInt(body.inAmount),
  outAmount: BigInt(body.outAmount as string),
  /** The quote's own minimum out (the screen shows it less MIN_OUT_TOLERANCE_BPS); the recorded build promises it. */
  minOut: BigInt(body.otherAmountThreshold as string),
  slippageBps: body.slippageBps,
} as const;

/**
 * M4's recordings (src/engine/live/fixtures/m4) that answer a build for a pair without USDC: the
 * SOL to BONK route at `maxAccounts` 30 and the SOL to USDC conversion at 16, under the swap
 * authority the page generated, rescaled to the amount asked (`rescaled`).
 */
const RESCALED: Record<string, string> = {
  [`${SOL}|DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263`]: 'm4/sol-bonk-50-ma30',
  [`${SOL}|${USDC}`]: 'm4/sol-usdc-0.5-ma16',
};

/**
 * A recorded build for another amount: its amounts, its swap's amount in and quoted out (a
 * `route_v2`'s 8 and 16), and the SOL its setup wraps, set to the amount asked and the table's
 * quote; every account as recorded, rewritten for T and the buyer (`forAuthority`).
 */
async function rescaled(name: string, taker: Address, owner: Address, quote: ReturnType<typeof tableQuote>) {
  const b = await forAuthority(name, taker, owner);
  const was = BigInt(b.inAmount);
  const amount = BigInt(quote.inAmount);
  const quoted = BigInt(quote.outAmount);
  const u64 = (data: Uint8Array, at: number, v: bigint) => new DataView(data.buffer, data.byteOffset, data.byteLength).setBigUint64(at, v, true);
  const b64 = getBase64Decoder();
  const b64e = getBase64Encoder();
  const swap = b.swapInstruction as { data: string };
  const data = new Uint8Array(b64e.encode(swap.data));
  u64(data, 8, amount);
  u64(data, 16, quoted);
  swap.data = b64.decode(data);
  for (const ix of (b.setupInstructions as { programId: string; data: string }[]) ?? []) {
    const d = new Uint8Array(b64e.encode(ix.data));
    if (ix.programId === SYSTEM && d.length === 12 && d[0] === 2 && new DataView(d.buffer).getBigUint64(4, true) === was) {
      u64(d, 4, amount);
      ix.data = b64.decode(d);
    }
  }
  return { ...b, inAmount: String(amount), outAmount: String(quoted), otherAmountThreshold: String(minOutOf(quoted, b.slippageBps)) };
}

// ---- tokens ----

type FixtureToken = { id: string; symbol: string; name: string; decimals: number; usdPrice: number; liquidity: number };
/** The Worker's token table: the pinned tokens, plain SPL Token, verified and liquid. Fixture values. */
export const TOKENS: readonly FixtureToken[] = [
  { id: USDC, symbol: 'USDC', name: 'USD Coin', decimals: 6, usdPrice: 1, liquidity: 900_000_000 },
  { id: SOL, symbol: 'SOL', name: 'Wrapped SOL', decimals: 9, usdPrice: 141, liquidity: 900_000_000 },
  { id: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', symbol: 'USDT', name: 'USDT', decimals: 6, usdPrice: 1, liquidity: 500_000_000 },
  { id: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', symbol: 'JUP', name: 'Jupiter', decimals: 6, usdPrice: 0.24, liquidity: 50_000_000 },
  { id: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', symbol: 'Bonk', name: 'Bonk', decimals: 5, usdPrice: 0.00002, liquidity: 20_000_000 },
];
const apiToken = (t: FixtureToken) => ({ ...t, icon: null, tokenProgram: TOKEN_PROGRAM, isVerified: true, tags: [], isSus: false });

/** A quote at the table's prices, in the Worker's shape, for an ask that is not the recorded one. */
const tableQuote = (input: FixtureToken, output: FixtureToken, amount: bigint, slippageBps: number) => {
  const scaled = (p: number) => BigInt(Math.round(p * 1e12));
  const outAmount = (amount * scaled(input.usdPrice) * 10n ** BigInt(output.decimals)) / (scaled(output.usdPrice) * 10n ** BigInt(input.decimals));
  const minOut = (outAmount * BigInt(10_000 - slippageBps)) / 10_000n;
  return { inputMint: input.id, outputMint: output.id, inAmount: String(amount), outAmount: String(outAmount), otherAmountThreshold: String(minOut), slippageBps, priceImpactPct: '0.0001', routePlan: [{ label: 'Whirlpool' }] };
};

/** The recorded quote, in the Worker's shape (its route steps reshaped to their labels). */
const recordedQuote = () => ({
  inputMint: SWAP.inputMint,
  outputMint: SWAP.outputMint,
  inAmount: String(SWAP.inAmount),
  outAmount: String(SWAP.outAmount),
  otherAmountThreshold: String(SWAP.minOut),
  slippageBps: SWAP.slippageBps,
  priceImpactPct: body.priceImpactPct,
  routePlan: (body.routePlan as { swapInfo: { label: string } }[]).map((s) => ({ label: s.swapInfo.label })),
});

// ---- the chain ----

interface Account {
  owner: Address;
  lamports: bigint;
  data: Uint8Array;
  executable?: boolean;
}

const tokenAccount = (mint: Address, owner: Address, amount: bigint): Account => {
  const d = new Uint8Array(165);
  const enc = getAddressEncoder();
  d.set(enc.encode(mint), 0);
  d.set(enc.encode(owner), 32);
  new DataView(d.buffer).setBigUint64(64, amount, true);
  d[108] = 1;
  return { owner: TOKEN_PROGRAM, lamports: 2_039_280n, data: d };
};
const plain = (lamports: bigint, owner: Address = SYSTEM, size = 0): Account => ({ owner, lamports, data: new Uint8Array(size) });

/** The buyer's starting balances: 10 SOL and 1,000 USDC. */
export const BUYER_LAMPORTS = 10_000_000_000n;
export const BUYER_USDC = 1_000_000_000n;
/** Fade's vault: 10 million USDC of assets, nothing reserved. Fixture values. */
const VAULT_ASSETS = 10_000_000_000_000n;
/** The revealer's active hash chain. */
const CHAIN_ID = 1n;

/** Fade's accounts on the fixture chain: the route open, the base share tier, room for any swap here. */
const fadeAccounts = async (): Promise<[Address, Account][]> => {
  const programAddress = PROGRAM;
  const config = getConfigDecoder().decode(new Uint8Array(getConfigSize()));
  const configData = getConfigEncoder().encode({
    ...config,
    version: 1,
    council: address('Counci11111111111111111111111111111111111111'),
    guardian: address('Guardian11111111111111111111111111111111111'),
    protocolTreasury: TREASURY,
    usdcMint: USDC,
    pauseFlags: 0,
    revealer: address('Revea1er11111111111111111111111111111111111'),
    params: {
      ...config.params,
      exposureFractionBps: 10_000n,
      censorshipBps: 10_000n,
      integratorCapBps: 10_000n,
      utilisationBreakerBps: 10_000n,
      kappaBps: 10_000n,
      drawdownBps: 10_000n,
      minCost: 100_000n,
      maxCost: 1_000_000_000n,
      minVaultMarginBps: 100n,
      protocolShareBps: 200n,
      maxAppShareBps: 0n,
      crSettleLamports: 10_000n,
      vrfMinCost: 1_000_000_000_000n,
    },
  });
  const vault = getVaultDecoder().decode(new Uint8Array(getVaultSize()));
  const vaultData = getVaultEncoder().encode({ ...vault, version: 1, totalAssets: VAULT_ASSETS, totalShares: VAULT_ASSETS });
  const revealer = getRevealerStateDecoder().decode(new Uint8Array(getRevealerStateSize()));
  const revealerData = getRevealerStateEncoder().encode({ ...revealer, version: 1, activeChainId: CHAIN_ID, revealChainId: CHAIN_ID, nextChainId: CHAIN_ID + 1n });
  const chain = getHashChainDecoder().decode(new Uint8Array(getHashChainSize()));
  const chainData = getHashChainEncoder().encode({ ...chain, version: 1, status: ChainStatus.Active, chainId: CHAIN_ID, length: 100_000n, firstSeq: 1n, nextIndex: 1n });
  const [configPda] = await findConfigPda({ programAddress });
  const [vaultPda] = await findVaultPda({ programAddress });
  const [revealerPda] = await findRevealerStatePda(0, programAddress);
  const [chainPda] = await findHashChainPda(CHAIN_ID, 0, programAddress);
  return [
    [configPda, { owner: PROGRAM, lamports: 10_000_000n, data: new Uint8Array(configData) }],
    [vaultPda, { owner: PROGRAM, lamports: 10_000_000n, data: new Uint8Array(vaultData) }],
    [revealerPda, { owner: PROGRAM, lamports: 10_000_000n, data: new Uint8Array(revealerData) }],
    [chainPda, { owner: PROGRAM, lamports: 10_000_000n, data: new Uint8Array(chainData) }],
  ];
};

/** The blockhash the RPC answers `getLatestBlockhash` with: the one every transaction is built on. */
export const BLOCKHASH = '4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM';

/** A wire transaction read back: its signers, its instructions in order. */
export const readWire = (wire: Uint8Array) => {
  const tx = getTransactionDecoder().decode(wire);
  const message = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(tx.messageBytes));
  const instructions = message.instructions as readonly Instruction[];
  return { tx, feePayer: message.feePayer.address, signers: Object.keys(tx.signatures) as Address[], instructions };
};

const COMPUTE_BUDGET = address('ComputeBudget111111111111111111111111111111');
const MEMO = address('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const ASSOCIATED_TOKEN = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
/** The rent of a token account (165 bytes) on the fixture chain: mainnet's terms (its Rent sysvar). */
export const TOKEN_ACCOUNT_RENT = rentExempt(165, decodeRent(RENT_STATE.data)!);
/** The rent Fade's `open_entry` takes from the payer for each account it opens (his integrator record, the entry). Fixture value. */
const FADE_ACCOUNT_RENT = 2_000_000n;
/** The network fee per signature, lamports. */
const SIGNATURE_FEE = 5_000n;

const u64At = (d: ReadonlyUint8Array | undefined, at: number) => (d && d.length >= at + 8 ? new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(at, true) : null);

/**
 * What an instruction is, read from its program and data alone: the only kinds the fixture chain
 * runs (`execute`), and what the suite reads a sent transaction as (live.e2e.ts). Anything else is
 * `unknown`, and the chain refuses to simulate it rather than guess what it moves.
 */
export type Step =
  | { kind: 'computeBudget' }
  | { kind: 'lighthouse' }
  | { kind: 'memo' }
  | { kind: 'createAta'; payer: Address; ata: Address; owner: Address; mint: Address }
  | { kind: 'systemTransfer'; from: Address; to: Address; lamports: bigint }
  | { kind: 'tokenTransfer'; from: Address; to: Address; authority: Address; amount: bigint }
  | { kind: 'tokenClose'; account: Address; to: Address; authority: Address }
  | { kind: 'syncNative'; account: Address }
  | { kind: 'jupiterSwap'; authority: Address; source: Address; destination: Address; amountIn: bigint; minOut: bigint }
  | { kind: 'fadeOpenEntry'; payer: Address; funderUsdc: Address; integrator: Address; entry: Address; cost: bigint }
  | { kind: 'unknown'; program: Address };

export const stepOf = (ix: Instruction): Step => {
  const a = (i: number) => ix.accounts?.[i]?.address;
  const d = ix.data;
  const p = ix.programAddress;
  if (p === COMPUTE_BUDGET) return { kind: 'computeBudget' };
  // an assertion a wallet adds (Phantom's): it holds on this chain, and moves nothing
  if (p === LIGHTHOUSE) return { kind: 'lighthouse' };
  if (p === MEMO) return { kind: 'memo' };
  // create (no data) or create-idempotent (1): payer, account, owner, mint, System, token program
  if (p === ASSOCIATED_TOKEN && (!d?.length || (d.length === 1 && d[0] <= 1)) && (ix.accounts?.length ?? 0) >= 6)
    return { kind: 'createAta', payer: a(0)!, ata: a(1)!, owner: a(2)!, mint: a(3)! };
  if (p === SYSTEM && d?.length === 12 && d[0] === 2 && !d[1] && !d[2] && !d[3] && a(0) && a(1)) return { kind: 'systemTransfer', from: a(0)!, to: a(1)!, lamports: u64At(d, 4)! };
  if (p === TOKEN_PROGRAM && d?.length === 9 && d[0] === 3 && a(2)) return { kind: 'tokenTransfer', from: a(0)!, to: a(1)!, authority: a(2)!, amount: u64At(d, 1)! };
  if (p === TOKEN_PROGRAM && d?.length === 1 && d[0] === 9 && a(2)) return { kind: 'tokenClose', account: a(0)!, to: a(1)!, authority: a(2)! };
  if (p === TOKEN_PROGRAM && d?.length === 1 && d[0] === 17 && a(0)) return { kind: 'syncNative', account: a(0)! };
  if (p === JUPITER_PROGRAM) {
    const s = readJupiterSwap(new Uint8Array(d ?? []));
    if (!s) return { kind: 'unknown', program: p };
    // route_v2: authority, source, the user's destination, ..., the destination override (7, the
    // program's own id when none); shared_accounts_route_v2: ..., the user (1), source (2), destination (5)
    const [authority, source, destination] = s.layout === 'route_v2' ? [a(0), a(1), a(7) && a(7) !== JUPITER_PROGRAM ? a(7) : a(2)] : [a(1), a(2), a(5)];
    return { kind: 'jupiterSwap', authority: authority!, source: source!, destination: destination!, amountIn: s.amountIn, minOut: s.minOut };
  }
  if (isOpenEntry(ix, PROGRAM)) {
    const e = parseOpenEntry(ix);
    return { kind: 'fadeOpenEntry', payer: e.declared.payer, funderUsdc: e.declared.funderUsdc, integrator: e.declared.integrator, entry: e.declared.entry, cost: e.data.cost };
  }
  return { kind: 'unknown', program: p };
};

/** A failure the chain answers as the network would: the instruction's index and its error. */
class InstructionFailure extends Error {
  constructor(
    readonly index: number,
    readonly error: unknown,
  ) {
    super(`instruction ${index} fails: ${JSON.stringify(error)}`);
  }
}

const amountOf = (s: Account) => new DataView(s.data.buffer, s.data.byteOffset, s.data.byteLength).getBigUint64(64, true);
const mintOf = (s: Account) => getAddressDecoder().decode(s.data.subarray(0, 32));
const ownerOf = (s: Account) => getAddressDecoder().decode(s.data.subarray(32, 64));
const isToken = (s: Account | undefined): s is Account => !!s && s.owner === TOKEN_PROGRAM && s.data.length === 165;
const withAmount = (s: Account, amount: bigint): Account => {
  const data = new Uint8Array(s.data);
  new DataView(data.buffer).setBigUint64(64, amount, true);
  return { ...s, data };
};

/**
 * Runs a transaction on a copy of `state`, the fixture chain's own small runtime: each instruction
 * moves what it says, between the accounts it names, and fails as the network fails it (a signer
 * missing, funds short, an account of someone else, a token account closed with a balance). The
 * swap delivers the least its route promises (its minimum out); Fade's entry takes its cost from
 * the payer's USDC and the rent of the two accounts it opens from his SOL. An instruction it does
 * not know throws: the suite never answers a simulation with effects it made up.
 */
async function execute(state: ReadonlyMap<Address, Account>, wire: Uint8Array): Promise<Map<Address, Account>> {
  const { feePayer, signers, instructions } = readWire(wire);
  const after = new Map(state);
  const get = (a: Address) => after.get(a);
  const lamports = (a: Address) => get(a)?.lamports ?? 0n;
  const fail = (i: number, error: unknown): never => {
    throw new InstructionFailure(i, error);
  };
  const debit = (i: number, a: Address, n: bigint) => {
    const s = get(a);
    if (!s || s.lamports < n) fail(i, { Custom: 1 });
    after.set(a, { ...s!, lamports: s!.lamports - n });
  };
  const credit = (a: Address, n: bigint) => after.set(a, { ...(get(a) ?? plain(0n)), lamports: lamports(a) + n });
  const signed = (i: number, a: Address) => signers.includes(a) || fail(i, 'MissingRequiredSignature');
  const fee = SIGNATURE_FEE * BigInt(signers.length);
  if (lamports(feePayer) < fee) throw new Error('the fee payer cannot pay the fee');
  after.set(feePayer, { ...get(feePayer)!, lamports: lamports(feePayer) - fee });
  for (const [i, ix] of instructions.entries()) {
    const s = stepOf(ix);
    switch (s.kind) {
      case 'computeBudget':
      case 'lighthouse':
      case 'memo':
        break;
      case 'createAta': {
        if (s.ata !== (await findAta(s.owner, s.mint))) fail(i, 'InvalidSeeds');
        const there = get(s.ata);
        if (there) {
          if (!isToken(there) || ownerOf(there) !== s.owner || mintOf(there) !== s.mint) fail(i, 'IllegalOwner');
          break;
        }
        signed(i, s.payer);
        debit(i, s.payer, TOKEN_ACCOUNT_RENT);
        after.set(s.ata, { ...tokenAccount(s.mint, s.owner, 0n), lamports: TOKEN_ACCOUNT_RENT });
        break;
      }
      case 'systemTransfer':
        signed(i, s.from);
        if (get(s.from) && get(s.from)!.owner !== SYSTEM) fail(i, 'InvalidAccountOwner');
        debit(i, s.from, s.lamports);
        credit(s.to, s.lamports);
        break;
      case 'tokenTransfer': {
        signed(i, s.authority);
        const from = get(s.from);
        const to = get(s.to);
        if (!isToken(from) || !isToken(to) || ownerOf(from) !== s.authority || mintOf(from) !== mintOf(to)) fail(i, { Custom: 4 });
        if (amountOf(from!) < s.amount) fail(i, { Custom: 1 });
        after.set(s.from, withAmount(from!, amountOf(from!) - s.amount));
        after.set(s.to, withAmount(get(s.to)!, amountOf(get(s.to)!) + s.amount));
        break;
      }
      case 'tokenClose': {
        signed(i, s.authority);
        const account = get(s.account);
        if (!isToken(account) || ownerOf(account) !== s.authority) fail(i, { Custom: 4 });
        // only a wrapped SOL account closes with a balance: its lamports are the balance
        if (mintOf(account!) !== SOL && amountOf(account!) > 0n) fail(i, { Custom: 11 });
        after.delete(s.account);
        credit(s.to, account!.lamports);
        break;
      }
      case 'syncNative': {
        // a wrapped SOL account's amount becomes its lamports above its rent
        const account = get(s.account);
        if (!isToken(account) || mintOf(account!) !== SOL) fail(i, { Custom: 4 });
        after.set(s.account, withAmount(account!, account!.lamports - TOKEN_ACCOUNT_RENT));
        break;
      }
      case 'jupiterSwap': {
        signed(i, s.authority);
        const source = get(s.source);
        const destination = get(s.destination);
        if (!isToken(source) || ownerOf(source) !== s.authority || !isToken(destination)) fail(i, { Custom: 4 });
        if (amountOf(source!) < s.amountIn) fail(i, { Custom: 1 });
        const spent = withAmount(source!, amountOf(source!) - s.amountIn);
        // wrapped SOL spent: its lamports go with it
        after.set(s.source, mintOf(source!) === SOL ? { ...spent, lamports: spent.lamports - s.amountIn } : spent);
        const out = withAmount(destination!, amountOf(destination!) + s.minOut);
        // wrapped SOL: the amount is lamports the account holds
        after.set(s.destination, mintOf(destination!) === SOL ? { ...out, lamports: out.lamports + s.minOut } : out);
        break;
      }
      case 'fadeOpenEntry': {
        signed(i, s.payer);
        const funder = get(s.funderUsdc);
        if (!isToken(funder) || ownerOf(funder) !== s.payer || mintOf(funder) !== USDC) fail(i, { Custom: 3 });
        if (amountOf(funder!) < s.cost) fail(i, { Custom: 1 });
        after.set(s.funderUsdc, withAmount(funder!, amountOf(funder!) - s.cost));
        for (const a of [s.integrator, s.entry]) {
          if (get(a)) continue;
          debit(i, s.payer, FADE_ACCOUNT_RENT);
          after.set(a, plain(FADE_ACCOUNT_RENT, PROGRAM, 100));
        }
        break;
      }
      case 'unknown':
        throw new Error(`the e2e chain does not run instruction ${i} (${s.program}): the suite does not make up what it moves`);
    }
  }
  return after;
}

/** A boundary's answer when the test puts a fault there; `abort` fails the request as the network does. */
export type Fault = { status: number; body?: unknown; headers?: Record<string, string> } | 'abort';

export interface LiveWorld {
  /** The buyer: the test wallet. */
  buyer: Address;
  /** Every Worker call the page made, in order. */
  workerCalls: URL[];
  /** Every RPC call the page made, in order: its method and parameters. */
  rpcCalls: { method: string; params: unknown[] }[];
  /** The wire transactions the RPC forwarded: a send its preflight refused is not one. */
  sent: Uint8Array[];
  /** The blockhashes the RPC knows: a send with the preflight on whose blockhash is not one is refused (`BlockhashNotFound`). */
  blockhashes: Set<string>;
  /** The error the preflight of a send fails with, from its instructions; null when it runs them (`execute`). */
  preflightError: ((instructions: readonly Instruction[]) => unknown) | null;
  /** The log lines a `preflightError` refusal carries (the program's own failure line, as the RPC answers it); none by default. */
  preflightLogs: string[];
  /** How many status reads to come answer "not seen" before the swap shows landed, its entry kept out of the history until then: a swap that takes its time. */
  unseenReads: number;
  /** Each successful simulation of a swap under an authority: T, and the lamports the transaction left it. */
  simulations: { authority: Address; authorityLamports: bigint }[];
  /** A fault at the Worker for a call, or undefined to answer it. */
  worker: ((url: URL) => Fault | undefined) | null;
  /** A fault at the RPC proxy for a call, or undefined to answer it. */
  rpc: ((method: string) => Fault | undefined) | null;
  /** The error the unsigned simulation fails with, from the probe's instructions; null when it succeeds. */
  simulationError: ((instructions: readonly Instruction[]) => unknown) | null;
  /** The entry's result in the wallet history once the swap is sent: Fade's `end`, or null while it is open. */
  result: { kind: 'settled'; reward: bigint } | null;
  /** How many calls of `method` the RPC received. */
  count: (method: string) => number;
  /** How many Worker calls went to `path` (a quote taken with a taker counts apart: `/v1/quote+taker`). */
  workerCount: (path: string) => number;
  /** Sets the buyer's USDC on chain behind the page's back (null: no account), as a spend elsewhere would. */
  setUsdc: (amount: bigint | null) => Promise<void>;
  /** Sets the buyer's SOL on chain, lamports, as a wallet holding little SOL. */
  setLamports: (lamports: bigint) => void;
}

const json = (status: number, b: unknown, headers: Record<string, string> = {}) => ({
  status,
  contentType: 'application/json',
  // as the Worker answers (apps/api): the page may read its Retry-After
  headers: { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'Retry-After', ...headers },
  body: JSON.stringify(b, (_, v) => (typeof v === 'bigint' ? Number(v) : v)),
});

const answerFault = (route: Route, f: Fault) => (f === 'abort' ? route.abort('failed') : route.fulfill(json(f.status, f.body ?? { error: 'failed' }, f.headers)));

/**
 * Answers the page's Worker, RPC and Fade API calls from this world. `buyer` is the test wallet's
 * address: the recorded build is rewritten for him.
 */
export async function serveLive(page: Page, buyer: string, o: { usdc?: bigint | null } = {}): Promise<LiveWorld> {
  const owner = address(buyer);
  const b64 = getBase64Decoder();
  const b64e = getBase64Encoder();
  // the buyer's USDC: 1,000 by default, or none at all (no account), for a pair without USDC
  const usdc = o.usdc === undefined ? BUYER_USDC : o.usdc;
  const accounts = new Map<Address, Account>([
    [owner, plain(BUYER_LAMPORTS)],
    ...(usdc === null ? [] : ([[await findAta(owner, USDC), tokenAccount(USDC, owner, usdc)]] as [Address, Account][])),
    [RENT_SYSVAR, { owner: RENT_STATE.owner!, lamports: RENT_STATE.lamports, data: RENT_STATE.data }],
    ...(await fadeAccounts()),
  ]);
  /** The entry each sent transaction opened, and its signature. */
  const opened: { entry: Address; signature: string }[] = [];
  const quoteToken = 'e2e-quote-token';
  const buildToken = (taker: string) => `e2e-build-token-${taker}`;

  const world: LiveWorld = {
    buyer: owner,
    workerCalls: [],
    rpcCalls: [],
    sent: [],
    blockhashes: new Set([BLOCKHASH, REFRESHED_BLOCKHASH]),
    preflightError: null,
    preflightLogs: [],
    unseenReads: 0,
    simulations: [],
    worker: null,
    rpc: null,
    simulationError: null,
    result: { kind: 'settled', reward: 0n },
    count: (method) => world.rpcCalls.filter((c) => c.method === method).length,
    workerCount: (path) => world.workerCalls.filter((u) => `${u.pathname}${u.searchParams.has('taker') ? '+taker' : ''}` === path).length,
    setUsdc: async (amount) => {
      const ata = await findAta(owner, USDC);
      if (amount === null) accounts.delete(ata);
      else accounts.set(ata, tokenAccount(USDC, owner, amount));
    },
    setLamports: (lamports) => void accounts.set(owner, plain(lamports)),
  };

  const encoded = (a: Address, slice?: { offset: number; length: number }) => {
    const s = accounts.get(a);
    if (!s) return null;
    const data = slice ? s.data.subarray(slice.offset, slice.offset + slice.length) : s.data;
    return { data: [b64.decode(data), 'base64'], owner: s.owner, lamports: s.lamports, executable: !!s.executable, rentEpoch: 0, space: s.data.length };
  };

  /** What the transaction leaves in each account the simulation reports on, run on the fixture chain (`execute`). */
  const simulated = async (wire: Uint8Array, addresses: Address[]) => {
    const { feePayer, signers } = readWire(wire);
    const after = await execute(accounts, wire);
    const T = signers.find((s) => s !== feePayer);
    if (T) world.simulations.push({ authority: T, authorityLamports: after.get(T)?.lamports ?? 0n });
    return addresses.map((a) => {
      const s = after.get(a);
      return s ? { data: [b64.decode(s.data), 'base64'], owner: s.owner, lamports: s.lamports, executable: false, rentEpoch: 0, space: s.data.length } : null;
    });
  };

  await page.addInitScript(logRequests, SWAP_API);
  await page.route(`${SWAP_API}/**`, (route) => guarded(route, workerRoute));
  await page.route(`${FADE_API}/**`, (route) => guarded(route, fadeApiRoute));
  return world;

  async function workerRoute(route: Route) {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/rpc') return rpcRoute(route);
    world.workerCalls.push(url);
    const fault = world.worker?.(url);
    if (fault) return answerFault(route, fault);
    const q = url.searchParams;
    if (url.pathname === '/v1/tokens/search') {
      const terms = (q.get('query') ?? '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
      return route.fulfill(json(200, { tokens: TOKENS.filter((t) => terms.some((s) => t.id.toLowerCase() === s || t.symbol.toLowerCase().includes(s))).map(apiToken) }));
    }
    if (url.pathname === '/v1/tokens/top') return route.fulfill(json(200, { tokens: TOKENS.map(apiToken) }));
    if (url.pathname === '/v1/prices') {
      const ids = (q.get('ids') ?? '').split(',');
      return route.fulfill(json(200, { prices: Object.fromEntries(TOKENS.filter((t) => ids.includes(t.id)).map((t) => [t.id, { usdPrice: t.usdPrice }])) }));
    }
    const [inputMint, outputMint, amount, slippage] = ['inputMint', 'outputMint', 'amount', 'slippageBps'].map((k) => q.get(k) ?? '');
    const isRecorded = inputMint === SWAP.inputMint && outputMint === SWAP.outputMint && amount === String(SWAP.inAmount) && Number(slippage) === SWAP.slippageBps;
    if (url.pathname === '/v1/quote') {
      const input = TOKENS.find((t) => t.id === inputMint);
      const output = TOKENS.find((t) => t.id === outputMint);
      if (!input || !output || !/^\d+$/.test(amount)) return route.fulfill(json(400, { error: 'bad_request' }));
      const quote = isRecorded ? recordedQuote() : tableQuote(input, output, BigInt(amount), Number(slippage));
      const expiresAt = Math.floor(T0 / 1000) + 3_600;
      // the Worker's two stages: a refresh quote's token, then with it and the taker the build's
      const taker = q.get('taker');
      if (taker && q.get('signToken') !== quoteToken) return route.fulfill(json(403, { error: 'bad_sign_token' }));
      return route.fulfill(json(200, { paused: false, quote, signToken: taker ? buildToken(taker) : quoteToken, signTokenStage: taker ? 'build' : 'quote', signTokenExpiresAt: expiresAt }));
    }
    if (url.pathname === '/v1/build') {
      const taker = q.get('taker') ?? '';
      if (q.get('signToken') !== buildToken(taker)) return route.fulfill(json(403, { error: 'bad_sign_token' }));
      if (q.get('transactionVersion') !== '1') return route.fulfill(json(404, { error: 'no_route' }));
      if (isRecorded) return route.fulfill(json(200, workerBuild(await forAuthority(RECORDED, address(taker), owner))));
      // a pair without USDC: M4's recorded SOL to BONK route and SOL to USDC conversion, at the amount asked
      const m4 = RESCALED[`${inputMint}|${outputMint}`];
      const input = TOKENS.find((t) => t.id === inputMint);
      const output = TOKENS.find((t) => t.id === outputMint);
      if (!m4 || !input || !output || !/^\d+$/.test(amount)) return route.fulfill(json(404, { error: 'no_route' }));
      return route.fulfill(json(200, workerBuild(await rescaled(m4, address(taker), owner, tableQuote(input, output, BigInt(amount), Number(slippage))))));
    }
    return route.fulfill(json(404, { error: 'not_found' }));
  }

  async function rpcRoute(route: Route) {
    const call = route.request().postDataJSON() as { id: unknown; method: string; params: unknown[] };
    world.rpcCalls.push({ method: call.method, params: call.params });
    const fault = world.rpc?.(call.method);
    if (fault) return answerFault(route, fault);
    const ok = (result: unknown) => route.fulfill(json(200, { jsonrpc: '2.0', id: call.id, result }));
    const context = { slot: 1_000 };
    switch (call.method) {
      case 'getMultipleAccounts': {
        const [list, cfg] = call.params as [Address[], { dataSlice?: { offset: number; length: number } }];
        return ok({ context, value: list.map((a) => encoded(a, cfg?.dataSlice)) });
      }
      case 'getTokenAccountsByOwner': {
        // the token picker's held tokens: the wallet's SPL Token accounts in this world
        const [who, , cfg] = call.params as [Address, unknown, { dataSlice?: { offset: number; length: number } }];
        const mine = getAddressEncoder().encode(who);
        const held = [...accounts.entries()].filter(([, a]) => a.owner === TOKEN_PROGRAM && a.data.length >= 64 && a.data.subarray(32, 64).every((x, i) => x === mine[i]));
        return ok({ context, value: held.map(([pubkey]) => ({ pubkey, account: encoded(pubkey, cfg?.dataSlice) })) });
      }
      case 'getLatestBlockhash':
        return ok({ context, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 1_150 } });
      case 'simulateTransaction': {
        const [wire64, cfg] = call.params as [string, { accounts: { addresses: Address[] } }];
        const wire = new Uint8Array(b64e.encode(wire64));
        const fault = world.simulationError?.(readWire(wire).instructions);
        const failed = (err: unknown) => ok({ context, value: { err, logs: [], accounts: null, unitsConsumed: 60_000 } });
        if (fault) return failed(fault);
        try {
          // the account data a recorded Jupiter route loads (src/engine/live/fixtures: 5.4 to 5.9 MB), so
          // a wallet that adds Lighthouse and keeps the page's loaded-data limit still covers its program's data
          return ok({ context, value: { err: null, logs: [], accounts: await simulated(wire, cfg.accounts.addresses), unitsConsumed: 280_000, loadedAccountsDataSize: 5_400_000 } });
        } catch (e) {
          if (e instanceof InstructionFailure) return failed({ InstructionError: [e.index, e.error] });
          throw e;
        }
      }
      case 'sendTransaction': {
        const [wire64, cfg] = call.params as [string, { skipPreflight?: boolean } | undefined];
        const wire = new Uint8Array(b64e.encode(wire64));
        const { tx, feePayer, instructions } = readWire(wire);
        // the preflight (on unless skipped, as the RPC's default): what it refuses is never forwarded
        if (cfg?.skipPreflight !== true) {
          const refused = (code: number, message: string, err?: unknown, logs: string[] = []) =>
            route.fulfill(
              json(200, {
                jsonrpc: '2.0',
                id: call.id,
                error: { code, message, ...(err === undefined ? {} : { data: { accounts: null, err, innerInstructions: null, logs, replacementBlockhash: null, returnData: null, unitsConsumed: 0 } }) },
              }),
            );
          const message = new Uint8Array(tx.messageBytes);
          const signedBy = ([who, sig]: [string, Uint8Array | null]) =>
            !!sig && verify(null, message, createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(getAddressEncoder().encode(who as Address)).toString('base64url') }, format: 'jwk' }), sig);
          if (!Object.entries(tx.signatures).every(signedBy)) return refused(-32003, 'Transaction signature verification failure');
          const blockhash = getCompiledTransactionMessageDecoder().decode(tx.messageBytes).lifetimeToken;
          if (!world.blockhashes.has(blockhash)) return refused(-32002, 'Transaction simulation failed: Blockhash not found', 'BlockhashNotFound');
          const fault = world.preflightError?.(instructions);
          if (fault) return refused(-32002, 'Transaction simulation failed', fault, world.preflightLogs);
          try {
            await execute(accounts, wire);
          } catch (e) {
            if (e instanceof InstructionFailure) return refused(-32002, 'Transaction simulation failed', { InstructionError: [e.index, e.error] });
            throw e;
          }
        }
        world.sent.push(wire);
        const signature = getBase58Decoder().decode(tx.signatures[feePayer]!);
        const open = instructions.find((i) => isOpenEntry(i, PROGRAM));
        if (open) opened.push({ entry: parseOpenEntry(open).declared.entry, signature });
        return ok(signature);
      }
      case 'getSignatureStatuses':
        if (world.unseenReads > 0) {
          world.unseenReads--;
          return ok({ context, value: (call.params[0] as string[]).map(() => null) });
        }
        return ok({ context, value: (call.params[0] as string[]).map(() => ({ slot: 1_001, confirmations: null, err: null, confirmationStatus: 'confirmed' })) });
      default:
        return route.fulfill(json(200, { jsonrpc: '2.0', id: call.id, error: { code: -32601, message: `the e2e RPC does not answer ${call.method}` } }));
    }
  }

  async function fadeApiRoute(route: Route) {
    const url = new URL(route.request().url());
    const m = /^\/v1\/wallet\/([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(url.pathname);
    if (!m) return route.fulfill(json(404, { error: 'not_found' }));
    const r = world.result;
    // the buyer's own integrator record: what the history keeps of his entries (results.ts historyPage)
    const [integrator] = await findIntegratorPda({ integratorAuthority: address(m[1]) }, { programAddress: PROGRAM });
    // a swap not seen landed yet (`unseenReads`) is not in the history either
    const rows = (world.unseenReads > 0 ? [] : opened).map(({ entry, signature }) => ({
      entry,
      integrator,
      recipient: m[1],
      price: '1000000',
      maxReward: '25000000',
      openedAt: Math.floor(T0 / 1000),
      openSig: signature,
      end: r ? { kind: r.kind, reward: String(r.reward), pending: false, at: Math.floor(T0 / 1000) + 30, signature: '5'.repeat(88) } : null,
    }));
    return route.fulfill(json(200, { owner: m[1], integrator: '', usdcAccount: '', syncing: false, through: null, entries: { rows, totals: { entries: rows.length } } }));
  }
}

/** A request to the Worker (or its RPC proxy) as the page made it, on the page's clock. */
export interface PageRequest {
  /** The path and the query, as asked. */
  path: string;
  params: Record<string, string>;
  /** The RPC method, for a call to `/rpc`. */
  method: string | null;
  /** When the page called `fetch`, and when its answer (or failure) reached the page: `Date.now()` on the page. */
  at: number;
  settled: number | null;
}

/**
 * In the page, before its code runs: every `fetch` to the Worker logged with the page's own time,
 * at the call and when it settles. Read by `pageRequests`, it is exact where the route handlers
 * are not: a request is in it once the page asked for it, not once Node's handler got to it.
 */
function logRequests(api: string) {
  const log: PageRequest[] = [];
  (window as unknown as { __e2eRequests: PageRequest[] }).__e2eRequests = log;
  const original = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(api)) return original(input, init);
    const u = new URL(url);
    let method: string | null = null;
    if (typeof init?.body === 'string') {
      try {
        method = (JSON.parse(init.body) as { method?: string }).method ?? null;
      } catch {
        method = null;
      }
    }
    const entry: PageRequest = { path: u.pathname, params: Object.fromEntries(u.searchParams), method, at: Date.now(), settled: null };
    log.push(entry);
    const answer = original(input, init);
    const done = () => {
      entry.settled = Date.now();
    };
    answer.then(done, done);
    return answer;
  };
}

/** Every request the page made to the Worker so far, read in the page: settled, whatever Node has handled. */
export const pageRequests = (page: Page): Promise<PageRequest[]> => page.evaluate(() => (window as unknown as { __e2eRequests: PageRequest[] }).__e2eRequests.map((r) => ({ ...r })));

/**
 * Runs a route's handler; one that throws answers 500 with its error rather than leave the request
 * pending for ever (the RPC transport has no timeout of its own), so the test fails on what broke.
 */
async function guarded(route: Route, handler: (route: Route) => Promise<void>) {
  try {
    await handler(route);
  } catch (e) {
    const message = `the e2e world failed on ${route.request().url()}: ${e instanceof Error ? e.stack : String(e)}`;
    console.error(message);
    await route.fulfill(json(500, { error: message.slice(0, 2_000) }));
  }
}

