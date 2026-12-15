// What the swap actually moves, read from the unsigned simulation (docs/architecture.md §5), the
// verifier's check that does not depend on Jupiter's undocumented route plan: the state before (one
// read) and after (the simulation's `accounts`) of every account the transaction may write. Pure.
//
// Of the buyer's token accounts (legacy SPL Token or Token-2022 accounts he owns before or after):
// - his USDC account loses at most the swap's amount plus the entry's cost (USDC in), or gains at
//   least the minimum out less the cost (USDC out); with no USDC side, loses at most the cost (paid
//   from held USDC) or gains at least the conversion's minimum out less the cost (paid by conversion);
// - the swap's other side: its source loses at most the amount in (and the conversion's, and a
//   Token-2022 input's transfer fee into the swap authority), its destination gains at least the
//   minimum out (an amount net of any fee withheld on the way: `amount` is what he can spend);
// - every other one loses nothing;
// - none is closed (but his wSOL account, which the verifier holds to closing back to him), changes
//   owner, gains a delegate, a larger delegated amount or a close authority.
// Of his SOL (his lamports plus his wSOL account's, so wrapping and unwrapping are neutral): it falls
// by at most the SOL paid in, the fee bound and the rent of the accounts the transaction creates for
// him or for his entry, plus what Fade's own accounts receive, plus a bounded rent for the per-user
// accounts an AMM creates (new, or System-owned and empty before, now owned by a listed AMM and
// holding at least the rent the Rent sysvar asks for its size: never an exact match, since the
// rent moves and an AMM may fund above it; the 0.01 SOL cap is the bound); SOL out, it rises by at
// least the minimum out less those.
// His wallet stays a plain System account with no data (no assign, no allocate).
// Of every other writable account that is not a token account and existed before (a stake account,
// a nonce account): its lamports do not fall, and its owner and size do not change (but for those
// per-user accounts). This check sees lamports, owners, sizes and token balances, not what an
// account's data means: state the buyer has authority over inside an AMM's own accounts (a
// position, a mint he can mint from) is guarded before the simulation, by `checkHeldState` in
// `live/preflight.ts`, which refuses a route that names any of it.
import { address, getAddressDecoder, type Address } from '@solana/kit';
import { TOKEN_PROGRAM } from '@swapback/fade';
import { TOKEN_2022 } from './jupiterCheck';

export interface AccountState {
  exists: boolean;
  /** The owning program. */
  owner: Address | null;
  lamports: bigint;
  data: Uint8Array;
}

export interface EffectsExpect {
  buyer: Address;
  buyerUsdc: Address;
  wsol: Address;
  /** The swap's source and destination accounts of the buyer. */
  source: Address;
  destination: Address;
  inputIsSol: boolean;
  outputIsSol: boolean;
  /** `none`: no USDC side, the entry paid from held USDC or by the conversion below (D-4). */
  leg: 'usdcIn' | 'usdcOut' | 'none';
  amountIn: bigint;
  minOut: bigint;
  cost: bigint;
  /**
   * A no-USDC pair's conversion: what it spends of the input, on top of the swap's amount, and the
   * least USDC it delivers into the buyer's USDC account, from which the entry is paid.
   */
  conversion?: { amountIn: bigint; minOut: bigint };
  /**
   * The transfer fee the buyer's move into the swap authority withholds (a Token-2022 input with a
   * fee, `AuthorityPlan.moveIn.fee`): it leaves his source on top of what the swaps spend. 0 or absent otherwise.
   */
  sourceFee?: bigint;
  /** The network fee the composition can charge at most: base fee plus its priority fee. */
  maxFeeLamports: bigint;
  /** Accounts whose creation the buyer may pay rent for: his route accounts, his integrator record and his entry. */
  rentAccounts: ReadonlySet<Address>;
  /** Fade's accounts in the entry: lamports they receive are the entry's, not a leak. */
  fadeAccounts: ReadonlySet<Address>;
  /** The AMM programs a route may invoke: the owners of the per-user accounts whose rent is allowed. */
  ammPrograms: ReadonlySet<string>;
  /**
   * The network's rent, from its Rent sysvar read with the state before; null when the sysvar
   * cannot be decoded (a future layout), in which case only the route-rent cap bounds what counts.
   */
  rent: Rent | null;
  /**
   * The ephemeral swap authority, when the swap runs under one: it must end with nothing (no token
   * account; a plain System account whose lamports the preflight sweeps back), no account may be
   * opened that nobody can close, and no route rent is allowed.
   */
  authority?: Address;
}

/** The Rent sysvar's terms. */
export interface Rent {
  lamportsPerByteYear: bigint;
  exemptionThreshold: number;
}

export const RENT_SYSVAR = address('SysvarRent111111111111111111111111111111111');
export const SYSTEM_PROGRAM = address('11111111111111111111111111111111');

/**
 * The Rent sysvar's data in today's layout: lamports per byte-year (u64), exemption threshold (f64),
 * burn percent (u8), 17 bytes. Anything else (a future rent design) reads as null: unknown terms.
 */
export const decodeRent = (data: Uint8Array): Rent | null => {
  if (data.length !== 17) return null;
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const exemptionThreshold = v.getFloat64(8, true);
  if (!Number.isFinite(exemptionThreshold) || exemptionThreshold <= 0 || exemptionThreshold > 100) return null;
  if (v.getBigUint64(0, true) === 0n) return null;
  return { lamportsPerByteYear: v.getBigUint64(0, true), exemptionThreshold };
};

/** The most rent a route's own per-user accounts may take from the buyer, lamports (0.01 SOL). */
export const MAX_ROUTE_RENT_LAMPORTS = 10_000_000n;
/**
 * The rent-exempt balance of an account of `size` bytes, as the runtime computes it: (128 + size)
 * bytes at the sysvar's lamports per byte-year, times its threshold in years. Read, never assumed:
 * mainnet's terms moved from 3,480 lamports and 2 years to 5,080 and 1 (fixtures/rent-sysvar.json).
 */
export const rentExempt = (size: number, rent: Rent): bigint => {
  const yearly = BigInt(128 + size) * rent.lamportsPerByteYear;
  return Number.isInteger(rent.exemptionThreshold) ? yearly * BigInt(rent.exemptionThreshold) : BigInt(Math.floor(Number(yearly) * rent.exemptionThreshold));
};

const decoder = getAddressDecoder();

interface TokenAccount {
  owner: Address;
  /** What its owner can spend: a fee withheld in it is not counted here (`withheld`). */
  amount: bigint;
  /** A Token-2022 account's transfer fee withheld (`TransferFeeAmount`), 0 without one. */
  withheld: bigint;
  delegate: Address | null;
  delegatedAmount: bigint;
  closeAuthority: Address | null;
}

/** A token account (legacy or Token-2022), or null. */
export const tokenAccountOf = (s: AccountState | undefined): TokenAccount | null => {
  if (!s?.exists || (s.owner !== TOKEN_PROGRAM && s.owner !== TOKEN_2022) || s.data.length < 165) return null;
  // a Token-2022 account with extensions says so in its account-type byte (2); a mint with extensions (1) is no token account
  if (s.data.length > 165 && (s.owner !== TOKEN_2022 || s.data[165] !== 2)) return null;
  const v = new DataView(s.data.buffer, s.data.byteOffset, s.data.byteLength);
  const opt = (at: number) => (v.getUint32(at, true) === 1 ? decoder.decode(s.data.subarray(at + 4, at + 36)) : null);
  return {
    owner: decoder.decode(s.data.subarray(32, 64)),
    amount: v.getBigUint64(64, true),
    delegate: opt(72),
    delegatedAmount: v.getBigUint64(121, true),
    closeAuthority: opt(129),
    withheld: withheldOf(s.data),
  };
};

/** The fee withheld in a Token-2022 account's `TransferFeeAmount` extension (type 2, a u64), 0 without it or unreadable. */
export const withheldOf = (data: Uint8Array): bigint => {
  if (data.length <= 166 || data[165] !== 2) return 0n;
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let at = 166; at + 4 <= data.length; ) {
    const type = v.getUint16(at, true);
    const length = v.getUint16(at + 2, true);
    if (type === 0) break;
    if (type === 2 && length === 8 && at + 12 <= data.length) return v.getBigUint64(at + 4, true);
    at += 4 + length;
  }
  return 0n;
};

const lamportsOf = (s: AccountState | undefined) => (s?.exists ? s.lamports : 0n);

export const checkEffects = (addresses: readonly Address[], pre: readonly AccountState[], post: readonly AccountState[], x: EffectsExpect): string | null => {
  if (pre.length !== addresses.length || post.length !== addresses.length) return 'the preflight did not return every account';
  const at = new Map(addresses.map((a, i) => [a, i]));
  if (!at.has(x.buyer) || !at.has(x.destination)) return 'the preflight did not return the buyer’s accounts';
  let rent = 0n;
  let routeRent = 0n;
  const T = x.authority ?? null;
  for (const [i, a] of addresses.entries()) {
    const before = tokenAccountOf(pre[i]);
    const after = tokenAccountOf(post[i]);
    const created = !pre[i].exists && post[i].exists;
    if (T) {
      if (a === T && post[i].exists && (post[i].owner !== SYSTEM_PROGRAM || post[i].data.length !== 0 || post[i].lamports !== 0n))
        return 'the swap authority keeps lamports that cannot come back to the buyer';
      if (after?.owner === T) return 'the swap leaves a token account of the swap authority behind';
      // an account the route opens and nobody closes: with no authority of the buyer's in the route,
      // nothing of it could ever come back
      const opened = created || (pre[i].exists && pre[i].owner === SYSTEM_PROGRAM && pre[i].data.length === 0 && post[i].owner !== SYSTEM_PROGRAM);
      if (opened && a !== T && a !== x.buyer && !after && !x.fadeAccounts.has(a) && !x.rentAccounts.has(a)) return 'the route opens an account that nobody can close';
    }
    // an account the route makes for the buyer: new, or System-owned and empty before (anyone can
    // pre-fund a public PDA), now a listed AMM's at or above its rent; the buyer pays what it gained
    const routeMade =
      a !== x.buyer &&
      (created || (pre[i].exists && pre[i].owner === SYSTEM_PROGRAM && pre[i].data.length === 0)) &&
      post[i].exists &&
      !after &&
      !!post[i].owner &&
      x.ammPrograms.has(post[i].owner!) &&
      // at least rent-exempt, never an exact match: the rent can change between this read and the
      // AMM's own, or between simulation and landing, and an AMM may fund above the minimum
      post[i].lamports >= lamportsOf(pre[i]) &&
      (x.rent === null || post[i].lamports >= rentExempt(post[i].data.length, x.rent));
    // the buyer's own new accounts: created, or a pre-funded address (System-owned, empty) that
    // createIdempotent tops up, ending as his token account; he pays what it gained
    const ownMade =
      a !== x.wsol &&
      x.rentAccounts.has(a) &&
      (created || (pre[i].exists && pre[i].owner === SYSTEM_PROGRAM && pre[i].data.length === 0)) &&
      after?.owner === x.buyer;
    if (ownMade) rent += post[i].lamports - lamportsOf(pre[i]);
    else if (created && x.rentAccounts.has(a) && a !== x.wsol) rent += post[i].lamports;
    else if (x.fadeAccounts.has(a) && lamportsOf(post[i]) > lamportsOf(pre[i])) rent += lamportsOf(post[i]) - lamportsOf(pre[i]);
    else if (routeMade && !T) routeRent += post[i].lamports - lamportsOf(pre[i]);
    // the buyer's wallet stays a plain System account: no program may assign or allocate it
    if (a === x.buyer && (!post[i].exists || post[i].owner !== SYSTEM_PROGRAM || post[i].data.length !== 0))
      return 'the swap changes the buyer’s wallet account';
    // every other account that existed and holds no token keeps its owner and its size
    if (!before && !after && pre[i].exists && post[i].exists && !x.fadeAccounts.has(a) && !routeMade && !ownMade && (post[i].owner !== pre[i].owner || post[i].data.length !== pre[i].data.length))
      return 'the swap changes the owner or the size of an account it does not create';
    // an account that is not a token account and is not the buyer's SOL or Fade's: its lamports never fall
    if (!before && !after && pre[i].exists && a !== x.buyer && a !== x.wsol && !x.fadeAccounts.has(a) && lamportsOf(post[i]) < pre[i].lamports)
      return 'the swap takes lamports from an account that holds no token';
    // the destination (not SOL) must read, after the swap, as his token account: otherwise the
    // minimum out below is never checked, so an account that does not parse is refused, not skipped
    if (a === x.destination && !x.outputIsSol && after?.owner !== x.buyer) return 'the swap’s destination is not the buyer’s token account after it';
    const his = before?.owner === x.buyer || after?.owner === x.buyer;
    if (!his) continue;
    if (before?.owner === x.buyer && !after && a !== x.wsol) return 'the swap closes one of the buyer’s token accounts';
    if (before?.owner === x.buyer && after && after.owner !== x.buyer) return 'the swap hands one of the buyer’s token accounts to someone else';
    if (after && after.delegate !== null && (after.delegate !== before?.delegate || after.delegatedAmount > (before?.delegatedAmount ?? 0n)))
      return 'the swap sets a delegate on one of the buyer’s token accounts';
    if (after && after.closeAuthority !== null && after.closeAuthority !== before?.closeAuthority) return 'the swap sets a close authority on one of the buyer’s token accounts';
    if (a === x.wsol) continue;
    const delta = (after?.amount ?? 0n) - (before?.amount ?? 0n);
    if (a === x.buyerUsdc) {
      // no USDC side: down by at most the cost (held USDC), or up by at least the conversion's minimum less the cost
      const floor = x.leg === 'usdcIn' ? -(x.amountIn + x.cost) : x.leg === 'usdcOut' ? x.minOut - x.cost : (x.conversion?.minOut ?? 0n) - x.cost;
      if (delta < floor) return 'the swap moves more of the buyer’s USDC than the swap and its entry';
    } else if (a === x.source && !x.inputIsSol) {
      if (delta < -(x.amountIn + (x.conversion?.amountIn ?? 0n) + (x.sourceFee ?? 0n))) return 'the swap spends more than the amount shown';
    } else if (a === x.destination && !x.outputIsSol) {
      if (delta < x.minOut) return 'the swap delivers less than the minimum shown';
    } else if (delta < 0n) return 'the swap spends from another of the buyer’s token accounts';
  }
  // the buyer's SOL, wrapped or not
  const sol = (s: readonly AccountState[]) => lamportsOf(s[at.get(x.buyer)!]) + (at.has(x.wsol) ? lamportsOf(s[at.get(x.wsol)!]) : 0n);
  const delta = sol(post) - sol(pre);
  const spent = x.maxFeeLamports + rent + (routeRent < MAX_ROUTE_RENT_LAMPORTS ? routeRent : MAX_ROUTE_RENT_LAMPORTS);
  if (x.outputIsSol) {
    if (delta < x.minOut - spent) return 'the swap delivers less SOL than the minimum shown';
  } else if (delta < -(spent + (x.inputIsSol ? x.amountIn + (x.conversion?.amountIn ?? 0n) : 0n))) return 'the swap spends more of the buyer’s SOL than the swap, its fee and rent';
  return null;
};

/**
 * An account closed in the transaction, as the simulation answers it: no lamports, owned by the
 * System program, no data. The runtime stores no account without lamports, so it is gone once the
 * transaction lands, but the simulation answers the account as execution left it, not null (agave
 * `rpc/src/rpc.rs` `simulate_transaction` reads the post-execution accounts through
 * `rpc/src/rpc/account_resolver.rs`, zero-lamport ones included). Jupiter's `wrapAndUnwrapSol`
 * creates T's wSOL account in its setup and closes it in its cleanup: read as it is, every route
 * with SOL in or out was refused as opening an account nobody can close (mainnet fork, 3 December
 * 2026). It reads as absent, so as closed, not opened. Only this exact shape: an account left
 * without lamports but still owned by a program, or holding data, reads as it is. Nothing hides
 * there: with no lamports it holds nothing that could be lost, and every lamport the buyer or T
 * had is counted where it went.
 */
export const isClosedInSimulation = (a: { data: readonly [string, string] | string[]; owner: string; lamports: bigint | number }) =>
  BigInt(a.lamports) === 0n && a.owner === SYSTEM_PROGRAM && a.data[0] === '';

/** The simulation's account answer (base64), as states: an account it closed (`isClosedInSimulation`) as absent. */
export const statesOf = (accounts: readonly ({ data: readonly [string, string] | string[]; owner: string; lamports: bigint | number } | null)[]): AccountState[] =>
  accounts.map((a) =>
    a && !isClosedInSimulation(a)
      ? { exists: true, owner: a.owner as Address, lamports: BigInt(a.lamports), data: Uint8Array.from(atob(a.data[0]), (c) => c.charCodeAt(0)) }
      : { exists: false, owner: null, lamports: 0n, data: new Uint8Array() },
  );
