// The verifier (docs/architecture.md §5): what Fade Swap checks before a wallet sees a transaction,
// and again on the bytes the wallet hands back before anything is sent. Pure but for address
// derivations. A transaction that fails a check is refused, never repaired.
//
// After signing, under the swap authority T (every live swap, `verifyWalletFirst`): the wallet
// signs first, T's slot empty, as Phantom documents for a transaction with several signers; the
// bytes it returns may differ from those built only by an explicit allowlist (a refreshed
// blockhash; the v1 budget within bounds; Lighthouse instructions anywhere, one naming T only an
// assertion; within the network's size, account and instruction limits; the built instructions
// unchanged and in their order; in v0, compute budget instructions), and only then does T sign
// the message returned, as it is. With the buyer the only signer (devnet), `verifySigned`.
//
// Before signing, on the composed message:
// - the buyer pays the fee and is the only signer of every instruction;
// - programs only from the allowlist: the compute budget (v0), the ATA program's `createIdempotent`
//   of the buyer's own token accounts of the swap's mints, each under its mint's program (legacy
//   SPL Token, or Token-2022 for a mint read on chain and allowed, `Expected.tokenPrograms`), SPL
//   Token's `syncNative` and `closeAccount` on the buyer's own wSOL account (closed to him), System
//   `transfer` from the buyer into that account (SOL paid in, at most the swap's amount), the Memo
//   program with the order memo, exactly one Fade `open_entry` and the network's swap leg (the
//   pinned Jupiter program on mainnet, the devnet pool on devnet), whose own check pins its accounts
//   and amounts. Token-2022 only for the swap authority's accounts of a Token-2022 mint of the swap
//   (closed by T to the buyer) and the buyer's move of the input into T's account (`TransferChecked`,
//   its mint, decimals and amount the plan's; for a mint with a transfer fee, `TransferCheckedWithFee`
//   only, its amount the least that delivers exactly what the swaps spend and its fee recomputed
//   here), and the harvest of the fees withheld in T's accounts of a fee mint
//   (`HarvestWithheldTokensToMint`, after the swap, before their closes, which it must precede).
//   No other `transfer`, no `approve`, `setAuthority` or
//   close to anyone else: the only USDC that leaves the buyer goes to Fade's vault, inside
//   `open_entry`, through the accounts derived here from Fade's program;
// - the leg's order: the entry before the swap when USDC is paid in, after it when USDC comes out;
// - the entry parsed back and equal to what the screen shows: cost, table, its "1 in N", nonce,
//   app share 0, the commit-reveal route, the buyer as integrator, payer, funder and recipient,
//   Fade's own config, vault, vault USDC account, mint, treasury and event authority;
// - the budget (v1 header or v0 instructions) and the size within the format's limits with headroom.
import {
  address,
  decompileTransactionMessage,
  getBase58Decoder,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  getTransactionEncoder,
  isSignerRole,
  isTransactionWithinSizeLimit,
  verifySignature,
  type Address,
  type Instruction,
  type ReadonlyUint8Array,
  type SignatureBytes,
  type V1TransactionConfig,
} from '@solana/kit';
import {
  FADE_PROGRAM_ADDRESS,
  OPEN_ENTRY_TAIL,
  ROUTE_COMMIT_REVEAL,
  RECIPIENT_FUNDER_USDC,
  SLOT_HASHES_SYSVAR,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  findConfigPda,
  findEventAuthorityPda,
  findVaultPda,
  findVaultUsdcPda,
  shareAccountRole,
  isOpenEntry,
  MAX_REVEAL_FEE_LAMPORTS,
  parseOpenEntry,
  selfIntegratedAddresses,
} from '@swapback/fade';
import { ACCOUNT_LIMIT, ASSOCIATED_TOKEN_PROGRAM, COMPUTE_BUDGET_PROGRAM, LOADED_ACCOUNTS_DATA_LIMIT, MEMO_PROGRAM, type LegKind, type LookupTables } from './compose';
import { oddsOf, type RewardLevel } from './entryPlan';
import { findAta } from './fade/state';
import type { AuthorityPlan } from './live/jupiterCheck';
import { feeOf, grossFor, programOf, transferFeeOf, type TokenPrograms } from './token2022';
import { readJupiterSwap } from './live/jupiterCheck';

/**
 * Lighthouse, the assertion program Phantom adds to what it signs (its transaction guards): an
 * assertion (tags 2 to 17) may name any account of the message, the buyer and T included, and only
 * reads it. Its memory instructions (MemoryWrite 0, MemoryClose 1) take a payer as a signer and
 * move its lamports: one naming T, or an unknown tag naming T, is refused (`lighthouse-not-assertion`).
 */
export const LIGHTHOUSE_PROGRAM = address('L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95');
/** Programs a wallet may add to what it signs with the buyer the only signer (devnet): Lighthouse, a compute budget (v0 only). */
export const WALLET_PROGRAMS: readonly Address[] = [LIGHTHOUSE_PROGRAM, COMPUTE_BUDGET_PROGRAM];
/** Accounts kept free for what a wallet adds. */
export const ACCOUNT_HEADROOM = 4;
/** The highest compute unit price Fade Swap ever sets, micro-lamports: bounds the buyer's priority fee. */
export const MAX_MICRO_LAMPORTS = 2_000_000n;
/** The most compute a transaction may ask for. */
export const MAX_COMPUTE_UNITS = 1_400_000;
/** Native SOL's mint: the buyer's wSOL account is his associated account of it. */
export const WSOL_MINT = address('So11111111111111111111111111111111111111112');
export const TOKEN_2022_PROGRAM = address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');

export interface Expected {
  programAddress?: Address;
  buyer: Address;
  buyerUsdc: Address;
  /** The share account the open must name: the stored one, or Fade Swap's at a first entry. */
  shareAccount: Address;
  /** Fade's USDC on this network (`Config.usdc_mint`). */
  usdcMint: Address;
  /** `Config.protocol_treasury`, from the live read. */
  protocolTreasury: Address;
  cost: bigint;
  table: RewardLevel[];
  /** The "1 in N" the screen shows for this entry. */
  odds: number;
  nonce: bigint;
  /** The reveal fee limit the open must carry: `Config.params.cr_settle_lamports` as read. */
  maxCrankLamports: bigint;
  memo: string;
  /** Which side is USDC: the entry goes before the swap (in) or after it (out). */
  leg: LegKind;
  /** The swap leg's programs, and a check of its instruction (null when it is the buyer's own swap). */
  swapPrograms: readonly Address[];
  /** `index`: the swap instruction's rank, 0 the swap, 1 its conversion (D-4). */
  checkSwap: (ix: Instruction, entry: EntryContext, index: number) => string | null | Promise<string | null>;
  /** Whether a swap leg is expected at all. */
  withSwap: boolean;
  /**
   * How many swap instructions the leg carries: 1, or exactly 2 for a no-USDC pair whose entry is
   * paid by a conversion (the swap, then the conversion into the buyer's USDC account, then the
   * entry). Absent: 1.
   */
  swaps?: 1 | 2;
  /** Lamports the leg may move into the buyer's own wSOL account (SOL paid in); 0 forbids any wrap. */
  wrapLamports?: bigint;
  /** The mints the buyer's associated accounts may be created for; absent: USDC only. */
  ataMints?: readonly Address[];
  /**
   * The ephemeral swap authority T the swap runs under (the live engine): Jupiter's user, funded by
   * the buyer, its accounts closed and its rest swept back to him in the same transaction.
   */
  authority?: AuthorityPlan;
  /**
   * The swap's Token-2022 mints, read on chain (`token2022.ts`): their accounts are created, moved
   * and closed under Token-2022; every other mint's under the legacy SPL Token program.
   */
  tokenPrograms?: TokenPrograms;
}

/** The most account creations one transaction may carry (the route's own, T's and the buyer's). */
export const MAX_ATA_CREATES = 6;

/** What the swap leg's check learns from the entry it travels with. */
export interface EntryContext {
  /** The entry's cost, USDC base units: USDC out, the swap's minimum out must cover it. */
  cost: bigint;
  /** Fade's program and every account of the entry but the buyer's own and the shared programs: no route needs them. */
  fadeAccounts: ReadonlySet<Address>;
}

export type Verdict = { ok: true } | { ok: false; reason: string };
const no = (reason: string): Verdict => ({ ok: false, reason });

const sameTable = (a: readonly { p: bigint; m: bigint }[], b: readonly RewardLevel[]) =>
  a.length === b.length && a.every((l, i) => l.p === b[i].p && l.m === b[i].m);

const u64At = (data: ReadonlyUint8Array, at: number) => new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(at, true);
const u32At = (data: ReadonlyUint8Array, at: number) => new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(at, true);

/** SPL Token instruction tags Fade Swap's transactions may carry, on the buyer's wSOL account only. */
const TOKEN_CLOSE_ACCOUNT = 9;
const TOKEN_TRANSFER = 3;
const TOKEN_TRANSFER_CHECKED = 12;
const TOKEN_SYNC_NATIVE = 17;
/** Token-2022's transfer fee extension (26): 1 `TransferCheckedWithFee`, 4 `HarvestWithheldTokensToMint`. */
const TOKEN_TRANSFER_FEE_EXTENSION = 26;
const TRANSFER_CHECKED_WITH_FEE = 1;
const HARVEST_WITHHELD_TO_MINT = 4;
/** System `transfer`. */
const SYSTEM_TRANSFER = 2;

/**
 * The ATA program's `createIdempotent`: only accounts of the swap's mints, each under its mint's
 * program (Token-2022 only for a mint read on chain as Token-2022's), each owned by the one who
 * pays for it, the buyer or his swap authority.
 */
const checkCreateAta = async (ix: Instruction, owners: readonly Address[], mints: readonly Address[], programs?: TokenPrograms): Promise<string | null> => {
  const a = ix.accounts ?? [];
  const data = ix.data ?? new Uint8Array();
  if (data.length !== 1 || data[0] !== 1) return 'an account instruction other than createIdempotent';
  if (a.length !== 6) return 'an account creation of an unexpected shape';
  if (!owners.includes(a[2].address) || a[0].address !== a[2].address) return 'an account created for someone other than the buyer';
  const program = programOf(programs, a[3].address);
  if (a[5].address !== program) return program === TOKEN_PROGRAM ? 'an account created under a token program other than SPL Token' : 'an account created under a token program other than its mint’s';
  if (a[4].address !== SYSTEM_PROGRAM) return 'an account creation of an unexpected shape';
  if (a[1].address !== (await findAta(a[2].address, a[3].address, program))) return 'an account created at an address that is not the buyer’s own';
  if (!mints.includes(a[3].address)) return 'an account created for a token the swap does not use';
  return null;
};

/** The composed message, before signing. */
export const verifyComposed = async (feePayer: Address, ixs: readonly Instruction[], e: Expected): Promise<Verdict> => {
  const program = e.programAddress ?? FADE_PROGRAM_ADDRESS;
  if (feePayer !== e.buyer) return no('the fee payer is not the buyer');
  const T = e.authority?.address ?? null;
  const signers = T ? [e.buyer, T] : [e.buyer];
  for (const ix of ixs)
    for (const a of ix.accounts ?? []) if (isSignerRole(a.role) && !signers.includes(a.address)) return no('an instruction asks a signature from someone other than the buyer');
  const opens = ixs.filter((ix) => isOpenEntry(ix, program));
  if (opens.length !== 1) return no(`${opens.length} open_entry instructions, expected exactly one`);
  let open: ReturnType<typeof parseOpenEntry>;
  try {
    open = parseOpenEntry(opens[0]);
  } catch {
    return no('the entry cannot be read back');
  }
  const shared = new Set<Address>([e.buyer, e.buyerUsdc, e.usdcMint, TOKEN_PROGRAM, SYSTEM_PROGRAM, SLOT_HASHES_SYSVAR]);
  const context: EntryContext = {
    cost: open.data.cost,
    fadeAccounts: new Set([program, ...(opens[0].accounts ?? []).map((a) => a.address).filter((a) => !shared.has(a))]),
  };
  const wsol = await findAta(e.buyer, WSOL_MINT);
  const wrap = e.wrapLamports ?? 0n;
  // with a swap authority, SOL paid in is wrapped in T's wSOL account, not the buyer's
  const tWsol = T ? await findAta(T, WSOL_MINT) : null;
  const wrapper = T ?? e.buyer;
  const wrapAccount = tWsol ?? wsol;
  const ataMints0 = e.ataMints ?? [e.usdcMint];
  const tp = e.tokenPrograms;
  // T's accounts of the swap's mints, each under its mint's program: closed only under that program
  const tProgram = new Map<Address, Address>();
  // and the mint each of them is of: a harvest names only T's accounts of its own mint
  const tMint = new Map<Address, Address>();
  if (T)
    for (const m of ataMints0) {
      const a = await findAta(T, m, programOf(tp, m));
      tProgram.set(a, programOf(tp, m));
      tMint.set(a, m);
    }
  /** T's accounts whose fees were harvested so far, and the mints harvested (once each). */
  const harvested = new Set<Address>();
  const harvestedMints = new Set<Address>();
  let firstHarvestAt = -1;
  const tAccounts = new Set(tProgram.keys());
  let tCloseAt = -1;
  let tWsolCloses = 0;
  const tClosedToBuyer = new Set<Address>();
  const tCreated = new Set<Address>();
  let tWsolCloseAt = -1;
  let tWsolNamed = false;
  let funds = 0;
  let sweeps = 0;
  let moves = 0;
  let moveAt = -1;
  let sweepAt = -1;
  let tLastCloseAt = -1;
  let limits = 0;
  let prices = 0;
  let memos = 0;
  let swaps = 0;
  let wraps = 0;
  let openAt = -1;
  let swapAt = -1;
  let firstSwapAt = -1;
  let wrapped = 0n;
  let closeAt = -1;
  let closes = 0;
  let wsolNamed = false;
  const created = new Set<Address>();
  const ataMints = e.ataMints ?? [e.usdcMint];
  for (const [at, ix] of ixs.entries()) {
    const p = ix.programAddress;
    const a = ix.accounts ?? [];
    const data = ix.data ?? new Uint8Array();
    if (a.some((m) => m.address === wsol)) wsolNamed = true;
    if (tWsol && a.some((m) => m.address === tWsol)) tWsolNamed = true;
    if (p === COMPUTE_BUDGET_PROGRAM) {
      if (a.length !== 0) return no('an unexpected compute budget instruction');
      if (data[0] === 2 && data.length === 5) limits++;
      else if (data[0] === 3 && data.length === 9) {
        prices++;
        if (u64At(data, 1) > MAX_MICRO_LAMPORTS) return no('the priority fee is above its bound');
      } else return no('an unexpected compute budget instruction');
    } else if (p === ASSOCIATED_TOKEN_PROGRAM) {
      const why = await checkCreateAta(ix, signers, ataMints, tp);
      if (why) return no(why);
      if (created.has(a[1].address)) return no('an account created twice');
      if (T && a[2].address === T) tCreated.add(a[1].address);
      created.add(a[1].address);
      if (created.size > MAX_ATA_CREATES) return no('too many accounts created');
    } else if (p === TOKEN_PROGRAM || (p === TOKEN_2022_PROGRAM && T && tp && tp.size > 0)) {
      // only unwrapping and syncing the buyer's own wSOL (SPL Token), closing T's accounts and the
      // buyer's move into T's input account, each under its mint's program: every other token move
      // is the swap's or the entry's
      const closeOfT = (): string | null => {
        if (tProgram.get(a[0].address) !== p) return 'an account of the swap authority closed under another program than its own';
        // a Token-2022 account of a mint with a transfer fee: harvested before (the chain refuses the close of one with a fee withheld)
        if (p === TOKEN_2022_PROGRAM && transferFeeOf(tp, tMint.get(a[0].address)!) !== null && !harvested.has(a[0].address)) return 'an account of the swap authority closed with fees withheld';
        if (a[1].address === e.buyer) {
          if (tClosedToBuyer.has(a[0].address)) return 'an account of the swap authority closed twice';
          tClosedToBuyer.add(a[0].address);
        }
        // T's own accounts: closed by T, to the buyer (or, its wSOL, to T, whose rest is swept to him)
        if (a[2].address !== T || (a[1].address !== e.buyer && !(a[0].address === tWsol && a[1].address === T))) return 'an account of the swap authority closed to someone other than the buyer';
        if (a[0].address === tWsol) {
          tWsolCloses++;
          tWsolCloseAt = at;
        }
        // the first of T's closes: every one of them comes after the swap
        if (tCloseAt === -1) tCloseAt = at;
        tLastCloseAt = at;
        return null;
      };
      const m = e.authority?.moveIn ?? null;
      const moveProgram = m?.program ?? TOKEN_PROGRAM;
      if (p === TOKEN_PROGRAM && data.length === 1 && data[0] === TOKEN_SYNC_NATIVE && a.length === 1) {
        if (wrap === 0n) return no('a wSOL sync where no SOL is paid in');
        if (a[0].address !== wrapAccount) return no('a wSOL sync of an account that is not the buyer’s');
      } else if (data.length === 1 && data[0] === TOKEN_CLOSE_ACCOUNT && a.length === 3) {
        if (p === TOKEN_PROGRAM && a[0].address === wsol) {
          if (a[1].address !== e.buyer || a[2].address !== e.buyer) return no('a wSOL account closed to someone other than the buyer');
          closes++;
          closeAt = at;
        } else if (T && tAccounts.has(a[0].address)) {
          const why = closeOfT();
          if (why) return no(why);
        } else return no('an account closed that is not the buyer’s wSOL account');
      } else if (T && p === TOKEN_PROGRAM && data.length === 9 && data[0] === TOKEN_TRANSFER && a.length === 3) {
        // the buyer's tokens to T's input account: the amount the swap spends, once, before it
        if (!m || moveProgram !== TOKEN_PROGRAM || a[0].address !== m.from || a[1].address !== m.to || a[2].address !== e.buyer || u64At(data, 1) !== m.amount || ++moves > 1)
          return no('tokens moved somewhere other than the swap authority’s input account');
        moveAt = at;
      } else if (T && p === TOKEN_2022_PROGRAM && data.length === 10 && data[0] === TOKEN_TRANSFER_CHECKED && a.length === 4) {
        // the same move of a Token-2022 input: `TransferChecked`, its mint and decimals the plan's
        // (read on chain), the source and T's account derived under Token-2022; never for a mint
        // with a transfer fee, whose fee must be pinned (`TransferCheckedWithFee` below)
        if (
          !m ||
          moveProgram !== TOKEN_2022_PROGRAM ||
          a[0].address !== m.from ||
          a[1].address !== m.mint ||
          a[2].address !== m.to ||
          a[3].address !== e.buyer ||
          u64At(data, 1) !== m.amount ||
          data[9] !== m.decimals ||
          tp!.get(m.mint!)?.decimals !== m.decimals ||
          transferFeeOf(tp, m.mint!) !== null ||
          m.fee !== undefined ||
          m.from !== (await findAta(e.buyer, m.mint!, TOKEN_2022_PROGRAM)) ||
          tProgram.get(m.to) !== TOKEN_2022_PROGRAM ||
          ++moves > 1
        )
          return no('tokens moved somewhere other than the swap authority’s input account');
        moveAt = at;
      } else if (T && p === TOKEN_2022_PROGRAM && data.length === 19 && data[0] === TOKEN_TRANSFER_FEE_EXTENSION && data[1] === TRANSFER_CHECKED_WITH_FEE && a.length === 4) {
        // the move of a Token-2022 input with a transfer fee: `TransferCheckedWithFee`, its mint and
        // decimals the plan's (read on chain), the source the buyer's own account and the
        // destination T's, both derived under Token-2022; its fee recomputed from the fee in force
        // read with the mints, and its amount the least that delivers exactly what the swaps spend
        // (`net`, held to their amounts once they are read below): nothing more leaves the buyer
        // than the swap and the token's own fee into T
        const fee = m?.mint ? transferFeeOf(tp, m.mint) : null;
        const amount = u64At(data, 2);
        if (
          !m ||
          !fee ||
          m.net === undefined ||
          moveProgram !== TOKEN_2022_PROGRAM ||
          a[0].address !== m.from ||
          a[1].address !== m.mint ||
          a[2].address !== m.to ||
          a[3].address !== e.buyer ||
          amount !== m.amount ||
          amount !== grossFor(m.net, fee) ||
          data[10] !== m.decimals ||
          tp!.get(m.mint!)?.decimals !== m.decimals ||
          u64At(data, 11) !== feeOf(amount, fee) ||
          m.fee !== feeOf(amount, fee) ||
          m.from !== (await findAta(e.buyer, m.mint!, TOKEN_2022_PROGRAM)) ||
          tProgram.get(m.to) !== TOKEN_2022_PROGRAM ||
          ++moves > 1
        )
          return no('tokens moved somewhere other than the swap authority’s input account, or with another fee than the token’s');
        moveAt = at;
      } else if (T && p === TOKEN_2022_PROGRAM && data.length === 2 && data[0] === TOKEN_TRANSFER_FEE_EXTENSION && data[1] === HARVEST_WITHHELD_TO_MINT) {
        // the fees withheld in T's accounts of a fee mint moved to that mint: the mint (one with a
        // transfer fee, read on chain), then only T's own accounts of it, each once, no signer, at
        // most one harvest per mint, after the swap (checked below) and before their closes
        const mint = a[0]?.address;
        if (!mint || transferFeeOf(tp, mint) === null || a.length < 2) return no('a harvest of a token without a transfer fee');
        if (a.some((x) => isSignerRole(x.role))) return no('a harvest that asks a signature');
        if (harvestedMints.has(mint)) return no('a token’s fees harvested twice');
        const named = new Set<Address>();
        for (const x of a.slice(1)) {
          if (tMint.get(x.address) !== mint || tProgram.get(x.address) !== TOKEN_2022_PROGRAM) return no('a harvest of an account that is not the swap authority’s');
          if (named.has(x.address) || harvested.has(x.address)) return no('an account harvested twice');
          if (tClosedToBuyer.has(x.address)) return no('a harvest after the account’s close');
          named.add(x.address);
        }
        harvestedMints.add(mint);
        for (const x of named) harvested.add(x);
        if (firstHarvestAt === -1) firstHarvestAt = at;
      } else return no(p === TOKEN_PROGRAM ? 'a token instruction other than wrapping or unwrapping the buyer’s SOL' : 'a Token-2022 instruction other than the swap authority’s');
    } else if (p === SYSTEM_PROGRAM) {
      if (data.length !== 12 || u32At(data, 0) !== SYSTEM_TRANSFER || a.length !== 2) return no('a System instruction other than wrapping SOL');
      const [from, to] = [a[0].address, a[1].address];
      const lamports = u64At(data, 4);
      if (T && from === e.buyer && to === T) {
        if (++funds > 1 || lamports > e.authority!.fundLamports) return no('more SOL sent to the swap authority than it needs');
      } else if (T && from === T && to === e.buyer) {
        if (++sweeps > 1) return no('more than one sweep of the swap authority');
        if (lamports !== e.authority!.sweepLamports) return no('the sweep is not the swap authority’s measured rest');
        sweepAt = at;
      } else if (from === wrapper && to === wrapAccount) {
        // one wrap per swap instruction (the conversion wraps its own part), never more in all than the SOL paid in
        wrapped += lamports;
        if (++wraps > (e.swaps ?? 1) || wrapped > wrap) return no('more SOL wrapped than the swap pays in');
      } else return no('SOL sent somewhere other than the buyer’s own wSOL account');
    } else if (p === MEMO_PROGRAM) {
      memos++;
      if (new TextDecoder().decode(data) !== e.memo || a.length !== 0) return no('the memo is not the order memo');
    } else if (p === program) {
      if (!isOpenEntry(ix, program)) return no('a Fade instruction other than open_entry');
      openAt = at;
    } else if (e.swapPrograms.includes(p)) {
      if (++swaps > (e.swaps ?? 1)) return no(e.withSwap ? `more swaps than the ${e.swaps === 2 ? 'swap and its conversion' : 'swap'}` : 'a swap where none was asked');
      swapAt = at;
      if (firstSwapAt === -1) firstSwapAt = at;
      const why = await e.checkSwap(ix, context, swaps - 1);
      if (why) return no(why);
    } else return no(`a program outside the allowlist: ${p}`);
  }
  if (limits > 1 || prices > 1) return no('more than one compute budget instruction of a kind');
  if (memos !== 1) return no('the order memo is missing');
  if (e.withSwap ? swaps !== (e.swaps ?? 1) : swaps !== 0) return no(e.withSwap ? (swaps === 0 ? 'the swap is missing' : 'the conversion is missing') : 'a swap where none was asked');
  if (e.withSwap && e.leg === 'usdcOut' && openAt < swapAt) return no('the entry is paid before the swap delivers its USDC');
  if (e.withSwap && e.swaps === 2 && (e.leg !== 'none' || openAt < swapAt)) return no('the entry is paid before the conversion delivers its USDC');
  // SOL wrapped or delivered as wSOL comes back as SOL: the buyer's wSOL account is closed to him, once, last
  if (wsolNamed && (closes !== 1 || closeAt < swapAt || closeAt < openAt)) return no('the buyer’s wSOL account is not closed back to him after the swap');
  if (T) {
    if (tWsolNamed && tWsolCloses !== 1) return no('the swap authority’s wSOL account is not closed');
    if (e.authority!.moveIn && (moves !== 1 || moveAt > firstSwapAt)) return no('the swap authority does not receive the amount before the swap');
    // what reaches T is exactly what the swaps spend: the net of a fee move, the amount of any other
    const m = e.authority!.moveIn;
    if (m) {
      let spent = 0n;
      for (const ix of ixs)
        if (e.swapPrograms.includes(ix.programAddress)) {
          const s = readJupiterSwap(new Uint8Array(ix.data ?? []));
          if (!s) return no('the swap’s amount cannot be read');
          spent += s.amountIn;
        }
      if ((m.net ?? m.amount) !== spent || (m.fee === undefined && m.amount !== spent)) return no('the swap authority receives another amount than the swaps spend');
    }
    if (firstHarvestAt !== -1 && firstHarvestAt < swapAt) return no('a harvest before the swap');

    if (tCloseAt !== -1 && tCloseAt < swapAt) return no('an account of the swap authority closed before the swap');
    if (!e.authority!.probe) {
      if (sweeps !== 1) return no('the swap authority’s rest is not swept back to the buyer');
      // T's accounts closed to the buyer are exactly the plan's, and every account opened for T is
      // one of them, or T's wSOL closed once: none left open, its rent lost
      const plan = new Set(e.authority!.closes);
      if (plan.size !== tClosedToBuyer.size || [...plan].some((a) => !tClosedToBuyer.has(a))) return no('the swap authority’s accounts are not all closed back to the buyer');
      for (const a of tCreated) if (!plan.has(a) && !(a === tWsol && tWsolCloses === 1)) return no('an account opened for the swap authority is never closed');
      // the sweep comes last: after every close of T's accounts
      if (sweepAt < tLastCloseAt || sweepAt < swapAt) return no('the swap authority’s sweep is not its last instruction');
    } else if (sweeps !== 0 || (tCloseAt !== -1 && tCloseAt !== tWsolCloseAt)) return no('the probe composition carries the swap authority’s cleanup');
  }
  if (e.withSwap && e.leg !== 'usdcOut' && e.swaps !== 2 && openAt > swapAt) return no('the entry comes after a swap that spends its USDC');

  const d = open.data;
  const { integrator, entry } = await selfIntegratedAddresses(e.buyer, e.nonce, program);
  if (d.cost !== e.cost) return no('the entry cost differs from the one shown');
  if (!sameTable(d.rewardTable, e.table)) return no('the reward table differs from the one shown');
  if (oddsOf(d.rewardTable.map((l) => ({ p: l.p, m: l.m }))) !== e.odds) return no('the entry’s odds differ from the ones shown');
  if (d.appShareBps !== 0n) return no('an app share is set');
  if (d.nonce !== e.nonce) return no('the nonce differs');
  if (d.maxCrankLamports !== e.maxCrankLamports || d.maxCrankLamports > MAX_REVEAL_FEE_LAMPORTS) return no('the reveal fee limit differs from the one read');
  if (d.route !== ROUTE_COMMIT_REVEAL) return no('not a commit-reveal entry');
  const decl = open.declared;
  const share = shareAccountRole(e.shareAccount, e.buyerUsdc, decl.protocolTreasury);
  if (d.roles !== (share.roles | RECIPIENT_FUNDER_USDC) || open.tail.recipient) return no('the recipient is not the buyer');
  if ((open.tail.shareAccount ?? null) !== (share.inTail ? e.shareAccount : null)) return no('the share account is not the expected one');
  if (decl.payer !== e.buyer || decl.funderUsdc !== e.buyerUsdc) return no('the payer or the paying account is not the buyer');
  if (decl.integrator !== integrator || decl.entry !== entry) return no('the integrator is not the buyer');
  if (decl.program !== program) return no('the event program is not Fade');
  // where the entry's USDC goes: Fade's own accounts, derived from its program, never taken from an answer
  const [config] = await findConfigPda({ programAddress: program });
  const [vault] = await findVaultPda({ programAddress: program });
  const [vaultUsdc] = await findVaultUsdcPda({ programAddress: program });
  const [eventAuthority] = await findEventAuthorityPda(program);
  if (decl.config !== config || decl.vault !== vault || decl.vaultUsdc !== vaultUsdc || decl.eventAuthority !== eventAuthority)
    return no('the entry pays into accounts that are not Fade’s');
  if (decl.usdcMint !== e.usdcMint || decl.protocolTreasury !== e.protocolTreasury) return no('the entry names another mint or treasury');
  if (decl.tokenProgram !== TOKEN_PROGRAM || decl.systemProgram !== SYSTEM_PROGRAM) return no('the entry names another token or system program');
  for (const role of ['integratorAuthority', 'funder', 'vrfPayer', 'oraoNetworkState'] as const)
    if (open.tail[role]) return no(`the entry names a ${role}: only the buyer may hold that role`);
  if (!open.tail.revealerState || !open.tail.slotHashes) return no('the commit-reveal accounts are missing');
  if (Object.keys(open.tail).some((k) => !OPEN_ENTRY_TAIL.includes(k as never))) return no('an unknown tail account');
  return { ok: true };
};

/**
 * The v1 header's budget: a compute limit, the data-size limit and a priority fee, each set
 * explicitly (a v1 message budgets zero for a field it leaves unset, SIMD-0385; Phantom's v1 recipe
 * sets all three), within their bounds. No heap size: the swap never asks one.
 */
export const verifyBudget = (c: { version: 0 | 1; config: V1TransactionConfig | null }): Verdict => {
  if (c.version === 0) return c.config === null ? { ok: true } : no('a v0 message with a v1 budget');
  const k = c.config;
  if (!k || k.computeUnitLimit === undefined || k.loadedAccountsDataSizeLimit === undefined || k.priorityFeeLamports === undefined) return no('the v1 budget is not set');
  if (k.heapSize !== undefined) return no('a heap size is set');
  if (k.computeUnitLimit <= 0 || k.computeUnitLimit > MAX_COMPUTE_UNITS) return no('the compute limit is out of bounds');
  if (k.loadedAccountsDataSizeLimit <= 0 || k.loadedAccountsDataSizeLimit > LOADED_ACCOUNTS_DATA_LIMIT) return no('the loaded-data limit is out of bounds');
  if (k.priorityFeeLamports > maxPriorityFee(k.computeUnitLimit)) return no('the priority fee is above its bound');
  return { ok: true };
};

/**
 * The most priority fee a transaction asking `computeUnits` may pay, lamports: MAX_MICRO_LAMPORTS
 * a unit, the verifier's own bound on the unit price, so at most 0.0028 SOL at the 1.4M unit
 * ceiling. The same bound holds the page's composition and what a wallet sets in its place.
 */
export const maxPriorityFee = (computeUnits: number): bigint => (MAX_MICRO_LAMPORTS * BigInt(computeUnits)) / 1_000_000n;

/**
 * The most priority fee a wallet may set in a v1 header in place of the one built, lamports: 0.001
 * SOL, whatever the compute limit. The wallets measured raise 300 to 3,000 lamports
 * (docs/spikes/2026-12-12-wallet-v1.md), and the page's own fee is at most `MAX_BUILD_MICRO_LAMPORTS`
 * a unit (a few hundred to a few thousand lamports): this leaves a wallet that prices congestion
 * itself room to do so, and bounds what it can make the buyer pay for it. `maxPriorityFee` alone
 * would allow 0.0028 SOL at the 1.4M unit ceiling, thousands of times the fee built.
 */
export const MAX_WALLET_PRIORITY_FEE_LAMPORTS = 1_000_000n;

/**
 * The most priority fee a wallet's v1 header may carry, lamports: `maxPriorityFee` of `computeUnits`
 * and `MAX_WALLET_PRIORITY_FEE_LAMPORTS`, whichever is lower, but never below the fee built (a page
 * fee above the absolute bound stays signable as built).
 */
export const walletPriorityFeeCap = (builtFee: bigint, computeUnits: number): bigint => {
  const absolute = builtFee > MAX_WALLET_PRIORITY_FEE_LAMPORTS ? builtFee : MAX_WALLET_PRIORITY_FEE_LAMPORTS;
  const perUnit = maxPriorityFee(computeUnits);
  return absolute < perUnit ? absolute : perUnit;
};

/** The most the composed transaction can charge in network fees, lamports: the base fee and its priority fee. */
/** Solana's fee per signature, lamports. */
export const LAMPORTS_PER_SIGNATURE = 5_000n;

/** The signatures a message requires, from its compiled header. */
export const requiredSignatures = (messageBytes: ReadonlyUint8Array): number =>
  getCompiledTransactionMessageDecoder().decode(messageBytes).header.numSignerAccounts;

/**
 * The most the composed transaction can charge in network fees, lamports: the base fee for each
 * signature its header requires (two under a swap authority: the buyer's and T's) and its priority fee.
 */
export const networkFeeOf = (c: { version: 0 | 1; config: V1TransactionConfig | null; instructions: readonly Instruction[]; messageBytes: ReadonlyUint8Array }): bigint => {
  const base = LAMPORTS_PER_SIGNATURE * BigInt(requiredSignatures(c.messageBytes));
  if (c.version === 1) return base + (c.config?.priorityFeeLamports ?? 0n);
  let limit = 200_000n;
  let price = 0n;
  for (const ix of c.instructions) {
    if (ix.programAddress !== COMPUTE_BUDGET_PROGRAM || !ix.data) continue;
    if (ix.data[0] === 2 && ix.data.length === 5) limit = BigInt(u32At(ix.data, 1));
    if (ix.data[0] === 3 && ix.data.length === 9) price = u64At(ix.data, 1);
  }
  return base + (price * limit + 999_999n) / 1_000_000n;
};

export const verifyLimits = (bytes: number, byteLimit: number, accounts: number): Verdict => {
  if (bytes > byteLimit) return no(`the transaction is ${bytes} bytes, over its ${byteLimit}`);
  if (accounts > ACCOUNT_LIMIT - ACCOUNT_HEADROOM) return no(`the transaction names ${accounts} accounts, over ${ACCOUNT_LIMIT - ACCOUNT_HEADROOM}`);
  return { ok: true };
};

/**
 * The v1 budget a wallet returned with the buyer the only signer (`verifySigned`), held to the one
 * built: every field as built but the priority fee, which the wallet may raise, never lower, up to
 * `walletPriorityFeeCap` of the compute limit built (60,000 lamports at the wallet check's 30,000
 * units, never over 0.001 SOL). The Seeker wallet and Solflare raise it (300 to 3,000 lamports,
 * docs/spikes/2026-12-12-wallet-v1.md). Stricter than the wallet-first check of a live swap
 * (`budgetV1`), which also lets a wallet move the compute and loaded-data limits within the
 * simulation's floors and set a lower fee: Phantom raises the limit for its Lighthouse assertions.
 */
const configChange = (k: V1TransactionConfig | null, b: V1TransactionConfig | null): SignedCode | null => {
  if (k === null || b === null) return k === b ? null : 'version-or-config-changed';
  if (k.computeUnitLimit !== b.computeUnitLimit || k.loadedAccountsDataSizeLimit !== b.loadedAccountsDataSizeLimit || k.heapSize !== b.heapSize) return 'version-or-config-changed';
  if (k.priorityFeeLamports === b.priorityFeeLamports) return null;
  if (k.priorityFeeLamports === undefined || b.priorityFeeLamports === undefined || b.computeUnitLimit === undefined) return 'version-or-config-changed';
  return k.priorityFeeLamports < b.priorityFeeLamports || k.priorityFeeLamports > walletPriorityFeeCap(b.priorityFeeLamports, b.computeUnitLimit) ? 'priority-fee-out-of-bounds' : null;
};

const sameIx = (a: Instruction, b: Instruction) => {
  if (a.programAddress !== b.programAddress) return false;
  const ad = a.data ?? new Uint8Array();
  const bd = b.data ?? new Uint8Array();
  if (ad.length !== bd.length || ad.some((x, i) => x !== bd[i])) return false;
  const aa = a.accounts ?? [];
  const ba = b.accounts ?? [];
  // roles are the message's, merged across instructions once compiled: the addresses and data decide
  return aa.length === ba.length && aa.every((m, i) => m.address === ba[i].address);
};

/**
 * Which check refused the bytes a wallet returned, one code each: what the screen shows behind the
 * error's "Details" (never an address, an amount or a signature).
 *
 * Under the swap authority T (`verifyWalletFirst`: every live swap, and the wallet check's two
 * signers), in the order they are checked:
 * - `not-a-transaction`: bytes that are not a transaction;
 * - `message-changed`: a message that cannot be read back, or with bytes its reading leaves out (a
 *   byte appended to a v1 message is signed, but read by nothing);
 * - `version-changed`: another transaction version than the one built;
 * - `fee-payer-changed`: a fee payer other than the buyer;
 * - `signers-changed`: signers other than exactly the buyer, then T;
 * - `buyer-not-signed`, `buyer-signature-invalid`: the buyer's signature missing, or not verifying
 *   over the message returned;
 * - `authority-slot-filled`: anything in T's slot, which only the page fills, after this check;
 * - `lookup-tables-changed`: v0 lookup tables added, dropped or changed;
 * - `config-changed`: a v1 budget field dropped, or a heap size or a field the swap never sets; in
 *   v0, a compute budget instruction of another kind, naming accounts, or twice;
 * - `compute-limit-out-of-bounds`, `loaded-data-limit-out-of-bounds`, `priority-fee-out-of-bounds`:
 *   the wallet's budget below what the simulation measured (`BudgetFloors`), above the runtime's
 *   ceilings, or its priority fee above `walletPriorityFeeCap` in v1 (0.001 SOL at most, or the fee
 *   built), its unit price above `MAX_MICRO_LAMPORTS` in v0;
 * - `instruction-added`: an instruction the page did not build, of a program other than Lighthouse
 *   (and, in v0, the compute budget);
 * - `instruction-missing`: a built instruction dropped;
 * - `writable-changed`: an account of a built instruction gaining or losing writability;
 * - `instruction-reordered`: the built instructions all there, unchanged, in another order;
 * - `instruction-changed`: a built instruction changed: its program, an account, or its data.
 *
 * With the buyer the only signer (`verifySigned`, devnet's swaps): `not-a-transaction`,
 * `buyer-not-signed`, `extra-signature`, `buyer-signature-invalid`, `version-or-config-changed` (any
 * budget field but the priority fee changed), `priority-fee-out-of-bounds` (the priority fee lowered,
 * or raised above `walletPriorityFeeCap` of the limit built), `message-changed`, `fee-payer-changed`, `instruction-missing`, `instruction-added`, and
 * `composition-refused` when the composed checks refuse the message again.
 */
export type SignedCode =
  | 'not-a-transaction'
  | 'message-changed'
  | 'version-changed'
  | 'over-limits'
  | 'fee-payer-changed'
  | 'signers-changed'
  | 'buyer-not-signed'
  | 'buyer-signature-invalid'
  | 'authority-slot-filled'
  | 'lookup-tables-changed'
  | 'config-changed'
  | 'compute-limit-out-of-bounds'
  | 'loaded-data-limit-out-of-bounds'
  | 'priority-fee-out-of-bounds'
  | 'instruction-added'
  | 'lighthouse-not-assertion'
  | 'instruction-missing'
  | 'writable-changed'
  | 'instruction-reordered'
  | 'instruction-changed'
  | 'extra-signature'
  | 'version-or-config-changed'
  | 'composition-refused';

/** The bytes a wallet returned, checked: those to send, or the check that refused them. */
export type SignedVerdict = { ok: true; wire: Uint8Array } | { ok: false; code: SignedCode; reason: string };
const refused = (code: SignedCode, reason: string) => ({ ok: false as const, code, reason });

const sameBytes = (a: ReadonlyUint8Array, b: ReadonlyUint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * The bytes the wallet returned when the buyer is the only signer (devnet's swaps on its pool, the
 * wallet check's Fade entry, `scripts/devnet-entry.ts`), the tolerant check: the buyer's signature
 * verifies over the returned message, no other signature is asked, and that message is the one
 * built, or holds every built instruction unchanged and in order with only known wallet programs
 * added (and passes the composed checks again), its v1 budget as built but a priority fee the
 * wallet raised within its bound (`configChange`). A v0 message is read through the lookup tables it
 * was built with, as read from the chain; a wallet that points at another table is refused. A swap
 * under a swap authority is `verifyWalletFirst`'s: called with one, this throws.
 */
export const verifySigned = async (
  wire: Uint8Array,
  built: { messageBytes: Uint8Array; instructions: readonly Instruction[]; config: V1TransactionConfig | null; lookupTables?: LookupTables | null },
  e: Expected,
): Promise<SignedVerdict> => {
  if (e.authority) throw new Error('a swap under a swap authority is checked by verifyWalletFirst');
  let tx;
  try {
    tx = getTransactionDecoder().decode(wire);
  } catch {
    return refused('not-a-transaction', 'the wallet returned bytes that are not a transaction');
  }
  const sig = tx.signatures[e.buyer];
  if (!sig) return refused('buyer-not-signed', 'the wallet did not sign');
  if (Object.keys(tx.signatures).length !== 1) return refused('extra-signature', 'the wallet asks another signature');
  const key = await getPublicKeyFromAddress(e.buyer);
  if (!(await verifySignature(key, sig as SignatureBytes, tx.messageBytes))) return refused('buyer-signature-invalid', 'the signature does not verify');
  const returned = new Uint8Array(tx.messageBytes);
  if (sameBytes(returned, built.messageBytes)) return { ok: true, wire };

  let ixs: readonly Instruction[];
  let feePayer: Address;
  let config: V1TransactionConfig | null;
  try {
    const msg = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(returned), {
      addressesByLookupTableAddress: built.lookupTables ?? undefined,
    });
    ixs = msg.instructions;
    feePayer = msg.feePayer.address;
    config = (msg as { config?: V1TransactionConfig }).config ?? null;
    if (msg.version !== (built.config ? 1 : msg.version)) return refused('version-or-config-changed', 'the wallet changed the version or the budget');
  } catch {
    return refused('message-changed', 'the wallet returned a message that cannot be read back');
  }
  const budget = configChange(config, built.config);
  if (budget === 'priority-fee-out-of-bounds') return refused(budget, 'the wallet lowered the priority fee, or raised it above its bound');
  if (budget) return refused(budget, 'the wallet changed the version or the budget');
  if (feePayer !== e.buyer) return refused('fee-payer-changed', 'the wallet changed the fee payer');
  // every built instruction unchanged and in order; any other one a known wallet program's
  let at = 0;
  const added: Instruction[] = [];
  for (const ix of ixs) {
    if (at < built.instructions.length && sameIx(ix, built.instructions[at])) at++;
    else added.push(ix);
  }
  if (at !== built.instructions.length) return refused('instruction-missing', 'an instruction built is missing or changed');
  for (const ix of added) {
    if (!WALLET_PROGRAMS.includes(ix.programAddress)) return refused('instruction-added', 'the wallet added an instruction of a program it may not add');
    // a v1 message's budget is its header's, bounded above: a compute budget instruction there is no wallet's to add
    if (built.config && ix.programAddress === COMPUTE_BUDGET_PROGRAM) return refused('instruction-added', 'the wallet added a compute budget instruction to a v1 message');
    if ((ix.accounts ?? []).some((a) => isSignerRole(a.role) && a.address !== e.buyer)) return refused('instruction-added', 'the wallet added an instruction that asks another signature');
  }
  const v = await verifyComposed(feePayer, built.instructions, e);
  return v.ok ? { ok: true, wire } : refused('composition-refused', v.reason);
};

/**
 * The least budget the transaction signed may ask, from the pre-sign simulation (`sigVerify: false`,
 * before the wallet is asked). It ran the probe, the transaction less T's closes and sweep, so it is
 * below what the transaction signed takes (live/engine.ts `budgetFloorsOf`), and `walletFloors` adds the least each
 * Lighthouse instruction the wallet added takes. A wallet's limit below them could not run the
 * transaction: refused before T signs, rather than signed to fail at the send.
 */
export interface BudgetFloors {
  /** The compute units the transaction built needs at least: the simulation's, of the probe under a swap authority. */
  computeUnits: number;
  /** The account data it loaded, bytes; 0 when the RPC did not say. */
  loadedAccountsData: number;
}

/**
 * The least compute one Lighthouse instruction takes: every one of the 103 Phantom added to five
 * Fade Swap swaps that landed on mainnet (11 December 2026, 18 to 27 a swap) used from 1,001 to
 * 10,952 units, about 2,700 on average. A floor, never an estimate: it refuses only a limit that could not run.
 */
export const LIGHTHOUSE_UNITS_PER_INSTRUCTION = 1_000;
/**
 * The account data Lighthouse's program loads once, whatever its number of instructions: its
 * program data was 424,293 bytes on mainnet on 11 December 2026 (the loader counts a program's data
 * against the loaded-data limit). Held a little below, as a floor.
 */
export const LIGHTHOUSE_LOADED_BYTES = 400_000;

/**
 * The floors a wallet's returned limits are held to: the transaction built's, with what the
 * Lighthouse instructions it added take at least, each never above the runtime's ceiling (a wallet
 * may always set the ceiling).
 */
export const walletFloors = (floors: BudgetFloors, lighthouseInstructions: number): BudgetFloors => ({
  computeUnits: Math.min(MAX_COMPUTE_UNITS, floors.computeUnits + lighthouseInstructions * LIGHTHOUSE_UNITS_PER_INSTRUCTION),
  loadedAccountsData: Math.min(LOADED_ACCOUNTS_DATA_LIMIT, floors.loadedAccountsData + (lighthouseInstructions > 0 ? LIGHTHOUSE_LOADED_BYTES : 0)),
});

/** The bytes a wallet returned, as `verifyWalletFirst` passed them: what T signs, then what is sent. */
export interface WalletChecked {
  /** The wallet's bytes, as returned: the buyer's signature, T's slot empty. */
  readonly wire: Uint8Array;
  /** Their message: the one the buyer signed, which T signs as it is. */
  readonly messageBytes: Uint8Array;
  /** Its instructions, the wallet's own among them: where an error's index points. */
  readonly instructions: readonly Instruction[];
  /** The blockhash its lifetime rests on: the wallet's, when it refreshed the one built. */
  readonly blockhash: string;
  /** The buyer's signature, base58: the transaction's id, whoever sends it. */
  readonly signature: string;
  /** The most it can charge in network fees, lamports: its two signatures and its priority fee. */
  readonly networkFeeLamports: bigint;
}

export type WalletFirstVerdict = { ok: true; checked: WalletChecked } | { ok: false; code: SignedCode; reason: string };

/** The v1 config mask's fields a swap sets, and so the only ones a wallet may change: the priority fee (two bits), the compute limit, the loaded-data limit. */
const V1_BUDGET_FIELDS = 0b1111;

const accountsOf = (ix: Instruction) => ix.accounts ?? [];
const dataOf = (ix: Instruction) => ix.data ?? new Uint8Array();
const sameAddresses = (a: Instruction, b: Instruction) => accountsOf(a).length === accountsOf(b).length && accountsOf(a).every((m, i) => m.address === accountsOf(b)[i].address);
/** The same instruction: program, accounts in order with their roles (the message's, merged across its instructions), data. */
const identical = (a: Instruction, b: Instruction) =>
  a.programAddress === b.programAddress && sameBytes(dataOf(a), dataOf(b)) && sameAddresses(a, b) && accountsOf(a).every((m, i) => m.role === accountsOf(b)[i].role);

type Budget = { ok: true; feeLamports: bigint } | { ok: false; code: SignedCode; reason: string };

/** The budget a wallet set, held to the floors the simulation measured and the runtime's ceilings. */
const bounded = (limit: number, loaded: number | undefined, floors: BudgetFloors): Budget | null => {
  if (!Number.isInteger(limit) || limit < Math.max(1, floors.computeUnits) || limit > MAX_COMPUTE_UNITS) return refused('compute-limit-out-of-bounds', 'the wallet set a compute limit out of its bounds');
  if (loaded !== undefined && (!Number.isInteger(loaded) || loaded < Math.max(1, floors.loadedAccountsData) || loaded > LOADED_ACCOUNTS_DATA_LIMIT))
    return refused('loaded-data-limit-out-of-bounds', 'the wallet set a loaded-data limit out of its bounds');
  return null;
};

/**
 * A v1 message's budget, from its header: every field the page set still set, within bounds, nothing
 * else; its priority fee at most `walletPriorityFeeCap` of the fee built (`builtFee`) and of the
 * wallet's own limit. A lower fee and moved limits stay allowed here (Phantom's own budget, docs/architecture.md §5).
 */
const budgetV1 = (mask: number, k: V1TransactionConfig, builtFee: bigint, floors: BudgetFloors): Budget => {
  if ((mask & ~V1_BUDGET_FIELDS) !== 0) return refused('config-changed', 'the wallet set a budget field the swap never sets');
  if (k.computeUnitLimit === undefined || k.loadedAccountsDataSizeLimit === undefined || k.priorityFeeLamports === undefined) return refused('config-changed', 'the wallet dropped a budget field');
  const out = bounded(k.computeUnitLimit, k.loadedAccountsDataSizeLimit, floors);
  if (out) return out;
  if (k.priorityFeeLamports > walletPriorityFeeCap(builtFee, k.computeUnitLimit)) return refused('priority-fee-out-of-bounds', 'the wallet set a priority fee above its bound');
  return { ok: true, feeLamports: k.priorityFeeLamports };
};

/** A v0 message's budget, from its compute budget instructions: one limit, at most one price and one loaded-data limit, within bounds. */
const budgetV0 = (ixs: readonly Instruction[], floors: BudgetFloors): Budget => {
  let limit: number | undefined;
  let price: bigint | undefined;
  let loaded: number | undefined;
  for (const ix of ixs) {
    if (ix.programAddress !== COMPUTE_BUDGET_PROGRAM) continue;
    const d = dataOf(ix);
    if (accountsOf(ix).length !== 0) return refused('config-changed', 'a compute budget instruction names accounts');
    if (d[0] === 2 && d.length === 5 && limit === undefined) limit = u32At(d, 1);
    else if (d[0] === 3 && d.length === 9 && price === undefined) price = u64At(d, 1);
    else if (d[0] === 4 && d.length === 5 && loaded === undefined) loaded = u32At(d, 1);
    else return refused('config-changed', 'a compute budget instruction of another kind, or twice');
  }
  if (limit === undefined) return refused('compute-limit-out-of-bounds', 'the compute limit is gone');
  const out = bounded(limit, loaded, floors);
  if (out) return out;
  if ((price ?? 0n) > MAX_MICRO_LAMPORTS) return refused('priority-fee-out-of-bounds', 'the wallet set a unit price above its bound');
  return { ok: true, feeLamports: ((price ?? 0n) * BigInt(limit) + 999_999n) / 1_000_000n };
};

/**
 * The bytes a wallet returned for a swap under the swap authority T, which the wallet signs first,
 * T's slot empty (docs/architecture.md §5, "After signing"): the order Phantom documents for a
 * transaction with several signers ("have Phantom sign first, then collect the other signatures on
 * the transaction Phantom returns", docs.phantom.com/developer-powertools/domain-and-transaction-warnings).
 * T signs only what this passes, as it is (`signAsAuthority`), so this decides every program that
 * could ever hold T's signature: the instructions the page built and checked, and Lighthouse.
 *
 * Allowed, each alone or together, and nothing else: the blockhash refreshed; the v1 budget (compute
 * limit, loaded-data limit, priority fee) changed within bounds; Lighthouse instructions anywhere,
 * naming any account, the buyer and T included, the built instructions unchanged and in their order;
 * in v0 only, compute budget instructions, within the same bounds. Refused, with its code
 * (`SignedCode`): everything else.
 *
 * `built` is the composition the wallet was handed; `floors` the pre-sign simulation's measure.
 */
export const verifyWalletFirst = async (
  wire: Uint8Array,
  built: { version: 0 | 1; messageBytes: Uint8Array; lookupTables?: LookupTables | null },
  who: { buyer: Address; authority: Address },
  floors: BudgetFloors,
): Promise<WalletFirstVerdict> => {
  let tx;
  try {
    tx = getTransactionDecoder().decode(wire);
  } catch {
    return refused('not-a-transaction', 'the wallet returned bytes that are not a transaction');
  }
  // read back exactly: the bytes are their own encoding, and the message's bytes are the message
  // itself (a v1 transaction reads every byte before its signatures as the message, so a byte
  // appended to it would be signed, and then sent, though nothing here read it)
  let compiled;
  try {
    compiled = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    if (!sameBytes(getTransactionEncoder().encode(tx), wire) || !sameBytes(getCompiledTransactionMessageEncoder().encode(compiled), tx.messageBytes))
      return refused('message-changed', 'the wallet returned bytes its message does not read');
  } catch {
    return refused('message-changed', 'the wallet returned a message that cannot be read back');
  }
  if (compiled.version !== built.version) return refused('version-changed', 'the wallet changed the transaction version');
  // the network's own limits, before anything is signed: 4,096 bytes for v1, 64 accounts, 64 instructions
  const ixCount = 'numInstructions' in compiled ? compiled.numInstructions : compiled.instructions.length;
  const tableAccounts = ((compiled as { addressTableLookups?: { readonlyIndexes: readonly number[]; writableIndexes: readonly number[] }[] }).addressTableLookups ?? []).reduce(
    (n, l) => n + l.readonlyIndexes.length + l.writableIndexes.length,
    0,
  );
  if (!isTransactionWithinSizeLimit(tx) || ixCount > 64 || compiled.staticAccounts.length + tableAccounts > ACCOUNT_LIMIT)
    return refused('over-limits', 'the wallet returned a transaction over the network’s size, account or instruction limits');
  const signers = compiled.staticAccounts.slice(0, compiled.header.numSignerAccounts);
  if (signers[0] !== who.buyer) return refused('fee-payer-changed', 'the wallet changed the fee payer');
  if (signers.length !== 2 || signers[1] !== who.authority) return refused('signers-changed', 'the signers are not the buyer and the swap authority');
  const sig = tx.signatures[who.buyer];
  if (!sig) return refused('buyer-not-signed', 'the wallet did not sign');
  if (!(await verifySignature(await getPublicKeyFromAddress(who.buyer), sig, tx.messageBytes))) return refused('buyer-signature-invalid', 'the signature does not verify');
  // T's slot is the page's, signed after this check: the wallet leaves it empty
  if (tx.signatures[who.authority] !== null) return refused('authority-slot-filled', 'the wallet wrote into the swap authority’s slot');

  const original = getCompiledTransactionMessageDecoder().decode(built.messageBytes);
  const lookups = (m: object) => JSON.stringify((m as { addressTableLookups?: unknown }).addressTableLookups ?? []);
  if (lookups(compiled) !== lookups(original)) return refused('lookup-tables-changed', 'the wallet changed the lookup tables');
  let returned: readonly Instruction[];
  let builtIxs: readonly Instruction[];
  let config: V1TransactionConfig = {};
  let builtFee = 0n;
  try {
    const tables = { addressesByLookupTableAddress: built.lookupTables ?? undefined };
    const msg = decompileTransactionMessage(compiled, tables);
    returned = msg.instructions;
    config = (msg as { config?: V1TransactionConfig }).config ?? {};
    const builtMsg = decompileTransactionMessage(original, tables);
    builtIxs = builtMsg.instructions;
    builtFee = (builtMsg as { config?: V1TransactionConfig }).config?.priorityFeeLamports ?? 0n;
  } catch {
    return refused('message-changed', 'the wallet returned a message that cannot be read back');
  }

  // the floors with the Lighthouse instructions the wallet added: each runs, and its program loads
  const need = walletFloors(floors, returned.filter((ix) => ix.programAddress === LIGHTHOUSE_PROGRAM).length);
  const budget = built.version === 1 ? budgetV1('configMask' in compiled ? compiled.configMask : 0, config, builtFee, need) : budgetV0(returned, need);
  if (!budget.ok) return budget;
  // a Lighthouse instruction naming T is one of its assertions (tags 2 to 17), which only read:
  // its memory instructions (MemoryWrite 0, MemoryClose 1) take their payer as a signer and move
  // its lamports, and an unknown tag is no instruction of it
  const isAssertion = (ix: Instruction) => dataOf(ix).length > 0 && dataOf(ix)[0]! >= 2 && dataOf(ix)[0]! <= 17;
  if (returned.some((ix) => ix.programAddress === LIGHTHOUSE_PROGRAM && accountsOf(ix).some((a) => a.address === who.authority) && !isAssertion(ix)))
    return refused('lighthouse-not-assertion', 'the wallet added a Lighthouse instruction naming the swap authority that is not an assertion');

  // the wallet's own instructions set aside (Lighthouse anywhere; in v0, the compute budget, checked
  // above): what is left is exactly the instructions built, in their order, each as built
  const walletOwn = (ix: Instruction) => ix.programAddress === LIGHTHOUSE_PROGRAM || (built.version === 0 && ix.programAddress === COMPUTE_BUDGET_PROGRAM);
  const expected = builtIxs.filter((ix) => !(built.version === 0 && ix.programAddress === COMPUTE_BUDGET_PROGRAM));
  const kept = returned.filter((ix) => !walletOwn(ix));
  const programs = new Set(expected.map((ix) => ix.programAddress));
  if (kept.some((ix) => !programs.has(ix.programAddress))) return refused('instruction-added', 'the wallet added an instruction of a program the page did not build');
  if (kept.length > expected.length) return refused('instruction-added', 'the wallet added an instruction');
  if (kept.length < expected.length) return refused('instruction-missing', 'an instruction built is missing');
  for (const [i, ix] of kept.entries()) {
    if (identical(ix, expected[i])) continue;
    const b = expected[i];
    if (ix.programAddress === b.programAddress && sameBytes(dataOf(ix), dataOf(b)) && sameAddresses(ix, b)) return refused('writable-changed', 'an account of a built instruction changed its role');
    const left = [...expected];
    const permuted = kept.every((k) => {
      const at = left.findIndex((x) => identical(k, x));
      return at >= 0 && !!left.splice(at, 1);
    });
    return permuted ? refused('instruction-reordered', 'the wallet reordered the instructions built') : refused('instruction-changed', 'the wallet changed an instruction built');
  }

  return {
    ok: true,
    checked: {
      wire,
      messageBytes: new Uint8Array(tx.messageBytes),
      instructions: returned,
      blockhash: compiled.lifetimeToken,
      signature: getBase58Decoder().decode(sig),
      networkFeeLamports: LAMPORTS_PER_SIGNATURE * 2n + budget.feeLamports,
    },
  };
};
