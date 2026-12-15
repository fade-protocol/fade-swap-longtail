// The one transaction a swap signs (docs/architecture.md §3): the compute budget, the buyer's USDC
// account when missing, the swap leg (with, for a no-USDC pair paid by conversion, its second route)
// and exactly one Fade `open_entry`, in the leg's order, then the order memo. Fade's instruction is always built here, from the published IDL, never taken from a
// server. In v0 (plan B, A4), the swap leg's accounts may be read through Jupiter's own lookup
// tables, their content read from the chain; Fade's accounts are always listed in full. Pure but
// for the PDA derivations.
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  getTransactionEncoder,
  getTransactionMessageSize,
  getTransactionMessageSizeLimit,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  compressTransactionMessageUsingAddressLookupTables,
  type AddressesByLookupTableAddress,
  type TransactionMessage,
  type V1TransactionConfig,
  type Address,
  type Blockhash,
  type Instruction,
} from '@solana/kit';
import { buildSelfIntegratedOpen, FADE_PROGRAM_ADDRESS, TOKEN_PROGRAM, SYSTEM_PROGRAM } from '@swapback/fade';
import type { RewardLevel } from './entryPlan';

export const COMPUTE_BUDGET_PROGRAM = address('ComputeBudget111111111111111111111111111111');
export const MEMO_PROGRAM = address('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
export const ASSOCIATED_TOKEN_PROGRAM = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
/** Accounts a transaction may name (both formats). */
export const ACCOUNT_LIMIT = 64;
/**
 * The most account data a transaction may load: the runtime's maximum, 64 MiB (agave
 * `program-runtime/src/execution_budget.rs` `MAX_LOADED_ACCOUNTS_DATA_SIZE_BYTES`). A v1 message
 * carries its budget in its header and budgets zero for what it leaves unset (SIMD-0385), so it is
 * always set: to this for every composition simulated or checked before the simulation, and, in the
 * transaction signed, to what the simulation measured with a margin (`loadedAccountsDataLimit`).
 * Never a fixed guess below it: an upgradeable program loads its programdata, and Orca Whirlpool's
 * alone is 10,485,796 bytes (read on a mainnet fork, 3 December 2026), over the 8 MiB first set
 * here, which failed every Whirlpool route (`MaxLoadedAccountsDataSizeExceeded`).
 */
export const LOADED_ACCOUNTS_DATA_LIMIT = 64 * 1024 * 1024;
/** Head room over the account data the simulation loaded: an account or a program may grow before landing. */
export const LOADED_DATA_MARGIN_BPS = 15_000n;
/**
 * The loaded-data limit for a transaction whose simulation loaded `measured` bytes: half again
 * as much, never above the runtime's maximum; the maximum when the RPC did not report it. The
 * limit is not charged for: it only reserves block space (8 compute units per 32 KiB in the cost
 * model the leader packs by), so a measured limit lands at least as readily as the maximum.
 */
export const loadedAccountsDataLimit = (measured: number | bigint | null | undefined): number => {
  if (measured === null || measured === undefined) return LOADED_ACCOUNTS_DATA_LIMIT;
  const m = BigInt(measured);
  if (m <= 0n) return LOADED_ACCOUNTS_DATA_LIMIT;
  const withMargin = (m * LOADED_DATA_MARGIN_BPS + 9_999n) / 10_000n;
  return withMargin < BigInt(LOADED_ACCOUNTS_DATA_LIMIT) ? Number(withMargin) : LOADED_ACCOUNTS_DATA_LIMIT;
};

/** Lookup tables by address, their content as read from the chain. */
export type LookupTables = AddressesByLookupTableAddress;

export const computeUnitLimit = (units: number): Instruction => {
  const data = new Uint8Array(5);
  data[0] = 2;
  new DataView(data.buffer).setUint32(1, units, true);
  return { programAddress: COMPUTE_BUDGET_PROGRAM, data };
};

export const computeUnitPrice = (microLamports: bigint): Instruction => {
  const data = new Uint8Array(9);
  data[0] = 3;
  new DataView(data.buffer).setBigUint64(1, microLamports, true);
  return { programAddress: COMPUTE_BUDGET_PROGRAM, data };
};

export const memo = (text: string): Instruction => ({ programAddress: MEMO_PROGRAM, data: new TextEncoder().encode(text) });

/**
 * Fade's order memo (Fade: docs/product/role-by-role.md), display only: the swap's value, so that
 * the wallet history shows what each entry covered (the index serves no swap legs yet, G3). Not an
 * attribution: entries are attributed to Fade Swap by the integrator's share account.
 */
export const orderMemo = (value: bigint) => memo(`fade:v1 order=${value}`);

/** The ATA program's `createIdempotent` for `owner`'s account of `mint` under `tokenProgram` (the mint's own), paid by `payer`. */
export const createAtaIdempotent = (payer: Address, ata: Address, owner: Address, mint: Address, tokenProgram: Address = TOKEN_PROGRAM): Instruction => ({
  programAddress: ASSOCIATED_TOKEN_PROGRAM,
  accounts: [
    { address: payer, role: AccountRole.WRITABLE_SIGNER },
    { address: ata, role: AccountRole.WRITABLE },
    { address: owner, role: AccountRole.READONLY },
    { address: mint, role: AccountRole.READONLY },
    { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
    { address: tokenProgram, role: AccountRole.READONLY },
  ],
  data: new Uint8Array([1]),
});

/** The swap leg as the router returns it (Jupiter's shape; the devnet pool on devnet). */
export interface SwapLeg {
  setup: Instruction[];
  swap: Instruction;
  /**
   * A no-USDC pair whose buyer does not hold the entry's cost (D-4): the second, small route that
   * converts part of the input into his own USDC account, right after the swap and before the entry.
   */
  conversion?: Instruction;
  cleanup: Instruction[];
}

/** Which side of the swap is USDC: it decides where the entry goes and what pays for it. */
export type LegKind = 'usdcIn' | 'usdcOut' | 'none';

export interface ComposeInput {
  programAddress?: Address;
  buyer: Address;
  buyerUsdc: Address;
  /** The share account the open names: the stored one, or Fade Swap's at the buyer's first entry. */
  shareAccount: Address;
  usdcMint: Address;
  protocolTreasury: Address;
  cost: bigint;
  table: RewardLevel[];
  nonce: bigint;
  activeChainId: bigint;
  nextChainId: bigint;
  /** The most the buyer agrees to prepay for the reveal: `Config.params.cr_settle_lamports` as read. */
  maxCrankLamports: bigint;
  /** The swap's value, USDC base units, for the order memo. */
  value: bigint;
  leg: LegKind;
  /** Null for an entry alone (the wallet check, and M2 before the swap leg). */
  swap: SwapLeg | null;
  /** ATA `createIdempotent` instructions for the buyer's accounts the swap may lack (USDC first). */
  createAccounts: Instruction[];
  version: 0 | 1;
  blockhash: { blockhash: Blockhash; lastValidBlockHeight: bigint };
  computeUnits: number;
  microLamports: bigint;
  /**
   * v1 only: the account data the transaction may load, from `loadedAccountsDataLimit`; the
   * runtime's maximum when unset. v0 sets none and gets the runtime's default, the same maximum.
   */
  loadedAccountsDataSize?: number;
  /** v0 only: the swap leg's lookup tables. Ignored in v1, which never uses one. */
  lookupTables?: LookupTables;
}

export interface Composed {
  version: 0 | 1;
  /** v1 only: the budget the message header carries in place of compute budget instructions. */
  config: V1TransactionConfig | null;
  instructions: Instruction[];
  /**
   * The wire transaction with every signature slot empty: what the wallet is asked to sign, the
   * swap authority's slot too, which the page signs after the wallet, over the message it
   * returned (`verifyWalletFirst`, docs/architecture.md §5).
   */
  wire: Uint8Array;
  messageBytes: Uint8Array;
  bytes: number;
  byteLimit: number;
  accounts: number;
  /** v0 only: the tables the message may read, as on chain (what decompiles it). */
  lookupTables: LookupTables | null;
}

/** The tables less `keep`: the accounts that must stay listed in full. Empty tables are dropped. */
export const withoutAccounts = (tables: LookupTables, keep: ReadonlySet<Address>): LookupTables => {
  const out: LookupTables = {};
  for (const [table, list] of Object.entries(tables) as [Address, Address[]][]) {
    const left = list.map((a) => (keep.has(a) ? null : a));
    // indexes must stay those of the chain's table: a kept account becomes a hole, never a shift
    if (left.some((a) => a !== null)) out[table] = left as Address[];
  }
  return out;
};

/** Every account the instructions name, fee payer and programs included. */
export const accountsNamed = (feePayer: Address, ixs: readonly Instruction[]) => {
  const keys = new Set<Address>([feePayer]);
  for (const ix of ixs) {
    keys.add(ix.programAddress);
    for (const a of ix.accounts ?? []) keys.add(a.address);
  }
  return keys.size;
};

export const compose = async (c: ComposeInput): Promise<Composed> => {
  const open = await buildSelfIntegratedOpen({
    programAddress: c.programAddress ?? FADE_PROGRAM_ADDRESS,
    buyer: c.buyer,
    buyerUsdc: c.buyerUsdc,
    shareAccount: c.shareAccount,
    usdcMint: c.usdcMint,
    protocolTreasury: c.protocolTreasury,
    cost: c.cost,
    rewardTable: c.table,
    nonce: c.nonce,
    activeChainId: c.activeChainId,
    nextChainId: c.nextChainId,
    maxCrankLamports: c.maxCrankLamports,
  });
  // v0 budgets through compute budget instructions, v1 through its header
  const budget = c.version === 0 ? [computeUnitLimit(c.computeUnits), computeUnitPrice(c.microLamports)] : [];
  const config: V1TransactionConfig | null =
    c.version === 1
      ? {
          computeUnitLimit: c.computeUnits,
          loadedAccountsDataSizeLimit: c.loadedAccountsDataSize ?? LOADED_ACCOUNTS_DATA_LIMIT,
          priorityFeeLamports: (c.microLamports * BigInt(c.computeUnits)) / 1_000_000n,
        }
      : null;
  const s = c.swap;
  let body: Instruction[];
  if (!s) body = [...c.createAccounts, open];
  else if (c.leg === 'usdcOut') body = [...c.createAccounts, ...s.setup, s.swap, open, ...s.cleanup];
  // no USDC leg, paid by the conversion: the entry after the USDC it delivers
  else if (s.conversion) body = [...c.createAccounts, ...s.setup, s.swap, s.conversion, open, ...s.cleanup];
  else body = [...c.createAccounts, open, ...s.setup, s.swap, ...s.cleanup];
  const instructions = [...budget, ...body, orderMemo(c.value)];

  const base = pipe(
    createTransactionMessage({ version: c.version }) as TransactionMessage,
    (m) => setTransactionMessageFeePayer(c.buyer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(c.blockhash, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  let lookupTables: LookupTables | null = null;
  let message = config ? setTransactionMessageConfig(config, base as typeof base & { version: 1 }) : base;
  if (c.version === 0 && c.lookupTables && Object.keys(c.lookupTables).length > 0) {
    const fade = new Set<Address>([c.buyer, c.buyerUsdc, open.programAddress, ...(open.accounts ?? []).map((a) => a.address)]);
    lookupTables = c.lookupTables;
    message = compressTransactionMessageUsingAddressLookupTables(message as typeof message & { version: 0 }, withoutAccounts(c.lookupTables, fade)) as typeof message;
  }
  const tx = compileTransaction(message);
  return {
    version: c.version,
    config,
    instructions,
    wire: new Uint8Array(getTransactionEncoder().encode(tx)),
    messageBytes: new Uint8Array(tx.messageBytes),
    bytes: getTransactionMessageSize(message),
    byteLimit: getTransactionMessageSizeLimit(message),
    accounts: accountsNamed(c.buyer, instructions),
    lookupTables,
  };
};
