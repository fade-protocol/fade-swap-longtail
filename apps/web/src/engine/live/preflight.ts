// The live engine's preflight (docs/architecture.md §5), before the wallet sees the transaction:
// one read of every account it may write and of which route accounts are programs, then the
// unsigned simulation with those accounts' state after. It refuses a route that hands Jupiter a
// program outside `jupiterPrograms.ts`, a simulation that fails, and any effect `checkEffects`
// refuses. Its read set and its expectations are built here, in one place, so that the engine and
// its tests run the same wiring.
import {
  address,
  fetchEncodedAccounts,
  getAddressDecoder,
  getAddressEncoder,
  getBase64Decoder,
  isWritableRole,
  type Address,
  type Base64EncodedWireTransaction,
  type GetMultipleAccountsApi,
  type Instruction,
  type Rpc,
  type SimulateTransactionApi,
} from '@solana/kit';
import { TOKEN_PROGRAM, getEntrySize, getIntegratorSize, isOpenEntry, parseOpenEntry } from '@swapback/fade';
import { ASSOCIATED_TOKEN_PROGRAM, type Composed } from '../compose';
import { findAta } from '../fade/state';
import { fadeErrorOf, solShortOf } from '../states';
import { networkFeeOf } from '../verify';
import { RENT_SYSVAR, SYSTEM_PROGRAM as SYSTEM_PROGRAM_ADDRESS, checkEffects, decodeRent, isClosedInSimulation, rentExempt, statesOf, tokenAccountOf, type EffectsExpect, type Rent } from './effects';
import { JUPITER_PROGRAM, TOKEN_2022, fundPerAccount, routeMints } from './jupiterCheck';
import { innerCountOf } from './trace';
import { TOKEN_2022_PROGRAM, programOf, type TokenPrograms } from '../token2022';
import { AUTHORITY_ONLY_ROUTE_PROGRAMS, JUPITER_AMMS, RECORDED_ROUTE_PROGRAMS, ROUTE_PROGRAMS } from './jupiterPrograms';

const SOL_MINT = address('So11111111111111111111111111111111111111112');

/** Every account the instructions may write, the buyer first: what the simulation reports on. */
/** The refusal when the route would leave part of the input with the swap authority. */
export const UNSPENT = 'the route leaves part of the input unspent';
const WSOL = address('So11111111111111111111111111111111111111112');

export const writableAccounts = (buyer: Address, ixs: readonly Instruction[]): Address[] => {
  const out = new Set<Address>([buyer]);
  for (const i of ixs) for (const a of i.accounts ?? []) if (isWritableRole(a.role)) out.add(a.address);
  return [...out];
};

/** The entry's own accounts (its program's PDAs it names), whose creation or credit the entry pays for. */
export const fadeAccountsOf = (ixs: readonly Instruction[], program: Address): Address[] => {
  const open = ixs.find((i) => isOpenEntry(i, program));
  if (!open) return [];
  const p = parseOpenEntry(open);
  return [
    p.declared.vault,
    p.declared.integrator,
    p.declared.vaultUsdc,
    p.declared.entry,
    p.declared.protocolTreasury,
    ...(['revealerState', 'chain', 'nextChain'] as const).map((r) => p.tail[r]).filter((a): a is Address => !!a),
  ];
};

/** SPL Token's account size: each associated account the buyer pays to open, but a Token-2022 one (`accountSizeOf`). */
const TOKEN_ACCOUNT_SIZE = 165;
/** The most a Token-2022 associated account of a mint not read here may take: the size `fundPerAccount` caps at, in rent. */
const TOKEN_2022_ACCOUNT_CEILING = 300;

/** The size of the buyer's new associated account of `mint` under `program`: 165, or the Token-2022 size of a mint read on chain. */
export const accountSizeOf = (programs: TokenPrograms | undefined, mint: Address | undefined, program: Address | undefined): number =>
  program !== TOKEN_2022_PROGRAM ? TOKEN_ACCOUNT_SIZE : ((mint && programs?.get(mint)?.accountSize) ?? TOKEN_2022_ACCOUNT_CEILING);
const SYSTEM_TRANSFER = 2;

/**
 * The SOL the transaction takes from the buyer's wallet before anything comes back to it, lamports:
 * the associated accounts he pays to open that do not exist
 * yet (his output account, his wSOL account), Fade's entry account and, at his first entry, his
 * Fade record, the reveal fee Fade takes, what he sends by System transfer (the swap authority's
 * funding: the SOL paid in and its accounts' rent), and the network fee. Rent from the sysvar.
 */
export const lamportsUpFront = (
  buyer: Address,
  instructions: readonly Instruction[],
  program: Address,
  exists: (a: Address) => boolean,
  rent: Rent,
  feeLamports: bigint,
  programs?: TokenPrograms,
): bigint => {
  let total = feeLamports;
  const opened = new Set<Address>();
  for (const i of instructions) {
    const a = i.accounts ?? [];
    const d = i.data;
    if (i.programAddress === ASSOCIATED_TOKEN_PROGRAM && a[0]?.address === buyer && a[1] && !exists(a[1].address) && !opened.has(a[1].address)) {
      opened.add(a[1].address);
      total += rentExempt(accountSizeOf(programs, a[3]?.address, a[5]?.address), rent);
    } else if (i.programAddress === SYSTEM_PROGRAM_ADDRESS && a[0]?.address === buyer && d && d.length === 12 && d[0] === SYSTEM_TRANSFER && !d[1] && !d[2] && !d[3]) {
      total += new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(4, true);
    } else if (isOpenEntry(i, program)) {
      const open = parseOpenEntry(i);
      total += rentExempt(getEntrySize(), rent) + BigInt(open.data.maxCrankLamports);
      if (!exists(open.declared.integrator)) total += rentExempt(getIntegratorSize(), rent);
    }
  }
  return total;
};

/** The swap authority's accounts a quote counts T's funding for: its input account and its output (or wSOL) account. */
export const QUOTE_AUTHORITY_ACCOUNTS = 2n;

/**
 * The sizes of the accounts a quote counts (a Token-2022 mint's accounts are larger than 165 bytes,
 * engine/token2022.ts `tokenAccountSize`): the buyer's output account, T's input and output accounts.
 */
export interface QuoteAccountSizes {
  output: number;
  authorityIn: number;
  authorityOut: number;
}

/**
 * The SOL a swap needs in the wallet, estimated when quoting (before any build): the buyer's output
 * account (counted as new), the swap authority's funding for two accounts (back in the same
 * transaction), the entry account and its reveal fee, his Fade record at his first entry, the
 * network fee and the wallet's own rent-exempt balance, rent from the sysvar read with the quote.
 * The amount the pre-sign check holds the wallet to is `lamportsUpFront`, on the transaction itself.
 */
export const solNeededAtQuote = (o: { rent: Rent; crankLamports: bigint; hasRecord: boolean; networkFeeLamports: bigint; sizes?: QuoteAccountSizes }): bigint =>
  rentExempt(o.sizes?.output ?? TOKEN_ACCOUNT_SIZE, o.rent) +
  (o.sizes ? fundPerAccount(o.rent, o.sizes.authorityIn) + fundPerAccount(o.rent, o.sizes.authorityOut) : fundPerAccount(o.rent) * QUOTE_AUTHORITY_ACCOUNTS) +
  rentExempt(getEntrySize(), o.rent) +
  o.crankLamports +
  (o.hasRecord ? 0n : rentExempt(getIntegratorSize(), o.rent)) +
  o.networkFeeLamports +
  rentExempt(0, o.rent);

/** A route account that is a program outside the lists, or null. */
export const unknownRouteProgram = (accounts: readonly Address[], executable: readonly boolean[], underAuthority = false): Address | null =>
  accounts.find((a, i) => executable[i] && !ROUTE_PROGRAMS.has(a) && !(underAuthority && AUTHORITY_ONLY_ROUTE_PROGRAMS.includes(a))) ?? null;

const TOKEN_PROGRAMS: readonly string[] = [TOKEN_PROGRAM, TOKEN_2022];

/** An account as the preflight sees it before the simulation: its owner, size and first bytes. */
export interface SeenAccount {
  address: Address;
  owner: string | null;
  /** The account's full size (the RPC's `space`). */
  space: number;
  /** Its data, or the first bytes of it (166 for a read-only route account). */
  data: Uint8Array;
  writable: boolean;
}

/**
 * Per-user accounts an AMM keeps for the buyer that name him and hold nothing of his but a counter,
 * by owner and Anchor discriminator (sha256("account:<Name>")[..8]): PumpSwap's and Pump.fun's
 * `UserVolumeAccumulator`.
 */
export const PER_USER_LAYOUTS: readonly { owner: string; discriminator: readonly number[]; name: string }[] = [
  { owner: 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA', discriminator: [86, 255, 112, 14, 102, 53, 154, 250], name: 'PumpSwap UserVolumeAccumulator' },
  { owner: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', discriminator: [86, 255, 112, 14, 102, 53, 154, 250], name: 'Pump.fun UserVolumeAccumulator' },
];

const tokenKind = (s: SeenAccount): 'account' | 'mint' | null => {
  if (!s.owner || !TOKEN_PROGRAMS.includes(s.owner)) return null;
  if (s.space === 165) return 'account';
  if (s.space === 82) return 'mint';
  // Token-2022 with extensions: the account type byte after the base account
  if (s.owner === TOKEN_2022 && s.space > 165 && s.data.length > 165) return s.data[165] === 2 ? 'account' : s.data[165] === 1 ? 'mint' : null;
  return null;
};
const keyAt = (data: Uint8Array, at: number) => (data.length >= at + 32 ? getAddressDecoder().decode(data.subarray(at, at + 32)) : null);
const containsKey = (data: Uint8Array, key: Uint8Array) => {
  outer: for (let i = 0; i + 32 <= data.length; i++) {
    for (let j = 0; j < 32; j++) if (data[i + j] !== key[j]) continue outer;
    return true;
  }
  return false;
};

/**
 * What the buyer holds in the accounts a route names, which the effects check cannot read (it sees
 * lamports, owners, sizes and token balances, not what data means). Refused:
 * - a token account of his, whatever its role, other than his associated accounts of the route's
 *   mints: a position's NFT account (Whirlpool, Raydium CLMM, Meteora DAMM v2) is the authority
 *   that lets a program empty the position;
 * - a writable mint whose mint or freeze authority is he;
 * - a writable account that holds no token, existed before and names him in its data (a DLMM
 *   position, an open-orders or deposit record), unless it is one of `PER_USER_LAYOUTS`; not under
 *   an ephemeral swap authority, where no route holds his signature and the effects check guards
 *   such an account's lamports, owner and size, and a pool that merely records him as its creator
 *   (Raydium CLMM and CPMM, Meteora DAMM v2 and DBC, Raydium Launchlab) must not refuse his route.
 * Fade's accounts (his integrator record, his entries) are left out: they are the entry's.
 */
export const checkHeldState = (
  buyer: Address,
  accounts: readonly SeenAccount[],
  allowedAtas: ReadonlySet<Address>,
  fade: ReadonlySet<Address>,
  underAuthority = false,
): string | null => {
  const key = getAddressEncoder().encode(buyer) as Uint8Array;
  for (const s of accounts) {
    if (s.address === buyer || fade.has(s.address)) continue;
    const kind = tokenKind(s);
    if (kind === 'account') {
      if (keyAt(s.data, 32) === buyer && !allowedAtas.has(s.address)) return 'the route names a token account of the buyer’s that the swap does not use';
    } else if (kind === 'mint') {
      if (!s.writable) continue;
      const mintAuthority = s.data.length >= 36 && new DataView(s.data.buffer, s.data.byteOffset).getUint32(0, true) === 1 ? keyAt(s.data, 4) : null;
      const freezeAuthority = s.data.length >= 82 && new DataView(s.data.buffer, s.data.byteOffset).getUint32(46, true) === 1 ? keyAt(s.data, 50) : null;
      if (mintAuthority === buyer || freezeAuthority === buyer) return 'the route hands over a mint the buyer has authority over';
    } else if (!underAuthority && s.writable && s.space > 0 && containsKey(s.data, key)) {
      const known = PER_USER_LAYOUTS.some((l) => l.owner === s.owner && l.discriminator.every((b, i) => s.data[i] === b));
      if (!known) return 'the route hands over an account that names the buyer';
    }
  }
  return null;
};

interface PreflightBase {
  buyer: Address;
  program: Address;
  usdcMint: Address;
  buyerUsdc: Address;
  composed: Pick<Composed, 'wire' | 'instructions' | 'version' | 'config' | 'messageBytes'>;
  leg: 'usdcIn' | 'usdcOut' | 'none';
  inputMint: Address;
  outputMint: Address;
  /** The route plan's intermediate mints. */
  intermediates: readonly Address[];
  amountIn: bigint;
  minOut: bigint;
  cost: bigint;
  /** A no-USDC pair paid by conversion (D-4): what the conversion spends and the least USDC it delivers. */
  conversion?: { amountIn: bigint; minOut: bigint };
  /** The swap's Token-2022 mints, read on chain: the buyer's accounts of them are derived under that program. */
  tokenPrograms?: TokenPrograms;
  /** A Token-2022 input's transfer fee into the swap authority, on top of the amount (`EffectsExpect.sourceFee`). */
  sourceFee?: bigint;
}

/**
 * Under an ephemeral swap authority all three are required: T, whose rest the final transaction
 * sweeps back to the buyer (the composition simulated is the probe, without T's closes and sweep,
 * and the effects are checked as the final one leaves them); what the buyer sends T, which fixes
 * T's rest; and T's token accounts the final composition closes, any other one left being refused.
 */
export type PreflightInput = PreflightBase &
  ({ authority?: undefined; authorityFund?: undefined; authorityCloses?: undefined } | { authority: Address; authorityFund: bigint; authorityCloses: readonly Address[] });

export type PreflightRpc = Rpc<GetMultipleAccountsApi & SimulateTransactionApi>;

/** The effects check's expectations for one composition. */
export const effectsExpect = async (o: PreflightInput): Promise<Omit<EffectsExpect, 'rent'>> => {
  const fade = fadeAccountsOf(o.composed.instructions, o.program);
  return {
    buyer: o.buyer,
    buyerUsdc: o.buyerUsdc,
    wsol: await findAta(o.buyer, SOL_MINT),
    source: await findAta(o.buyer, o.inputMint, programOf(o.tokenPrograms, o.inputMint)),
    destination: await findAta(o.buyer, o.outputMint, programOf(o.tokenPrograms, o.outputMint)),
    inputIsSol: o.inputMint === SOL_MINT,
    outputIsSol: o.outputMint === SOL_MINT,
    leg: o.leg,
    amountIn: o.amountIn,
    minOut: o.minOut,
    cost: o.cost,
    ...(o.conversion ? { conversion: o.conversion } : {}),
    ...(o.sourceFee ? { sourceFee: o.sourceFee } : {}),
    maxFeeLamports: networkFeeOf(o.composed),
    rentAccounts: new Set([...(await Promise.all(routeMints(o.inputMint, o.outputMint, o.usdcMint, o.intermediates).map((m) => findAta(o.buyer, m, programOf(o.tokenPrograms, m))))), ...fade]),
    fadeAccounts: new Set(fade),
    ammPrograms: new Set([...Object.keys(JUPITER_AMMS), ...RECORDED_ROUTE_PROGRAMS]),
  };
};

export type Preflight =
  | {
      ok: true;
      unitsConsumed: bigint;
      /** The account data the simulation loaded, bytes; null when the RPC does not report it. */
      loadedAccountsDataSize: number | null;
      /**
       * The instructions the simulation saw called inside the top-level ones, at every depth: the
       * CPIs that count against the instruction trace (live/trace.ts); null when the RPC does not report them.
       */
      innerInstructions: number | null;
      writable: Address[];
      expect: EffectsExpect;
      sweepLamports: bigint;
    }
  /**
   * `fadeError`: Fade's error code when the simulation failed in Fade's own instruction with one of
   * its codes; `solShort`: it failed for the wallet's SOL; `solNeeded`: refused before simulating,
   * the wallet holding less than the SOL the swap takes up front; `solIn`: with either, the swap
   * pays in SOL, so the amount swapped is part of that SOL (engine/states.ts).
   */
  | { ok: false; reason: string; fadeError?: number | null; solShort?: boolean; solNeeded?: bigint; solIn?: boolean };

export const preflight = async (rpc: PreflightRpc, o: PreflightInput): Promise<Preflight> => {
  if (o.authority && (o.authorityFund === undefined || !o.authorityCloses)) return { ok: false, reason: 'the swap authority’s funding or closes are not known' };
  const b64 = getBase64Decoder();
  const writable = writableAccounts(o.buyer, o.composed.instructions);
  // every Jupiter instruction: the swap, and a no-USDC pair's conversion
  const swaps = o.composed.instructions.filter((i) => i.programAddress === JUPITER_PROGRAM);
  const all = [...new Set(swaps.flatMap((s) => (s.accounts ?? []).map((a) => a.address)))];
  // the readonly ones: only whether they are programs; the writable ones come with the state read
  const route = all.filter((a) => !writable.includes(a));
  const [read, flags] = await Promise.all([
    // the Rent sysvar rides along: route rent is checked against the network's own terms
    fetchEncodedAccounts(rpc, [...writable, RENT_SYSVAR]),
    // their owner, size and first 166 bytes: whether they are programs, and what the buyer holds in them
    route.length
      ? rpc.getMultipleAccounts(route, { encoding: 'base64', dataSlice: { offset: 0, length: 166 } }).send()
      : Promise.resolve({ value: [] as ({ executable: boolean; owner: string; space: bigint | number; data: readonly [string, string] } | null)[] }),
  ]);
  const pre = read.slice(0, writable.length);
  const rentAccount = read[writable.length];
  // a sysvar this code cannot decode (a future rent design) only drops the "at least rent-exempt"
  // check: the route-rent cap still bounds what counts, and no honest route is refused for it
  const rent = rentAccount.exists ? decodeRent(new Uint8Array(rentAccount.data)) : null;
  // every account the swap names, writable ones included: a program only has to be among them to
  // be invoked, whatever its role (round 3: an unknown program passed writable escaped the check of
  // the read-only ones). A program in a writable slot is held to the same lists as a read-only one:
  // Anchor passes an absent optional account as the program's own id, and Meteora DLMM marks its
  // optional bitmap extension `mut`, so Jupiter's real DLMM builds name DLMM writable (recorded on a
  // mainnet fork, 3 December 2026). Such a slot gives nothing over the program. The message demotes
  // a writable key only when a top-level instruction invokes it (solana-message 4.4.1
  // `demote_program_id`: Jupiter's own id), not an AMM Jupiter invokes; but whatever its role, only
  // an account's owner may change its data or take its lamports (agave `transaction-context`
  // `BorrowedAccount::can_data_be_changed` and `set_lamports`), a program's owner is a loader, and
  // no loader may be among a route's accounts (`NEVER_IN_ROUTE`, and none is on the lists).
  // Lamports credited to it are the effects check's, like any account's.
  const writableProgram = unknownRouteProgram(
    pre.map((a) => a.address),
    pre.map((a) => a.exists && a.executable),
    !!o.authority,
  );
  if (writableProgram) return { ok: false, reason: `the route hands over a program Fade Swap does not know as a writable account (${writableProgram})` };
  const unknown = unknownRouteProgram(route, flags.value.map((a) => !!a?.executable), !!o.authority);
  if (unknown) return { ok: false, reason: `the route invokes a program Fade Swap does not know (${unknown})` };
  const seen: SeenAccount[] = [
    ...pre.filter((a) => a.exists).map((a) => ({ address: a.address, owner: a.exists ? a.programAddress : null, space: a.exists ? a.data.length : 0, data: a.exists ? new Uint8Array(a.data) : new Uint8Array(), writable: true })),
    ...route.flatMap((address, i) => {
      const a = flags.value[i];
      return a ? [{ address, owner: a.owner, space: Number(a.space), data: Uint8Array.from(atob(a.data[0]), (c) => c.charCodeAt(0)), writable: false }] : [];
    }),
  ];
  const allowedAtas = new Set(await Promise.all(routeMints(o.inputMint, o.outputMint, o.usdcMint, o.intermediates).map((m) => findAta(o.buyer, m, programOf(o.tokenPrograms, m)))));
  const held = checkHeldState(o.buyer, seen, allowedAtas, new Set(fadeAccountsOf(o.composed.instructions, o.program)), !!o.authority);
  if (held) return { ok: false, reason: held };
  const before = statesOf(pre.map((a) => (a.exists ? { data: [b64.decode(a.data), 'base64'], owner: a.programAddress, lamports: a.lamports } : null)));
  // a wallet with too little SOL for what the swap takes up front, refused in plain words with the
  // amount, before the simulation would fail somewhere inside it (in Fade's instruction when the
  // entry's rent is the first thing it cannot pay). The amount asked adds the wallet's own
  // rent-exempt balance, which it keeps unless it ends at exactly 0: a wallet within that margin is
  // the simulation's to refuse (engine/states.ts `solShortOf`). Unknown rent terms leave it all there.
  if (rent) {
    const existing = new Set(pre.filter((a) => a.exists).map((a) => a.address));
    const upFront = lamportsUpFront(o.buyer, o.composed.instructions, o.program, (a) => existing.has(a), rent, networkFeeOf(o.composed), o.tokenPrograms);
    const wallet = pre[writable.indexOf(o.buyer)];
    if ((wallet?.exists ? wallet.lamports : 0n) < upFront)
      return { ok: false, reason: 'the wallet holds too little SOL for the swap', solNeeded: upFront + rentExempt(0, rent), ...(o.inputMint === SOL_MINT ? { solIn: true } : {}) };
  }
  const sim = await rpc
    .simulateTransaction(b64.decode(o.composed.wire) as Base64EncodedWireTransaction, {
      encoding: 'base64',
      commitment: 'confirmed',
      sigVerify: false,
      replaceRecentBlockhash: false,
      accounts: { addresses: writable, encoding: 'base64' },
      // the CPIs the route makes: what the instruction trace counts besides the top-level ones (live/trace.ts)
      innerInstructions: true,
    })
    .send();
  if (sim.value.err || sim.value.unitsConsumed === undefined || !sim.value.accounts)
    return {
      ok: false,
      reason: 'the swap would fail on chain',
      fadeError: fadeErrorOf(sim.value.err, o.composed.instructions, o.program),
      ...(solShortOf(sim.value.err, sim.value.logs) ? { solShort: true, ...(o.inputMint === SOL_MINT ? { solIn: true } : {}) } : {}),
    };
  const expect: EffectsExpect = { ...(await effectsExpect(o)), rent, authority: o.authority };
  const after = statesOf(sim.value.accounts);
  // the buyer's wallet is never an account the route closes: one the probe leaves at exactly 0
  // lamports (it pays the probe's highest fee and gets no sweep) is still his System wallet
  const buyerAt = writable.indexOf(o.buyer);
  const buyerAfter = sim.value.accounts[buyerAt];
  if (buyerAfter && isClosedInSimulation(buyerAfter)) after[buyerAt] = { exists: true, owner: SYSTEM_PROGRAM_ADDRESS, lamports: 0n, data: new Uint8Array() };
  // the swap authority's rest goes back to the buyer: the final transaction sweeps exactly what this
  // simulation leaves it (simulated with a sweep of 0), so its effects are checked with that sweep
  let sweepLamports = 0n;
  if (o.authority) {
    const t = writable.indexOf(o.authority);
    const b = writable.indexOf(o.buyer);
    if (t < 0) return { ok: false, reason: 'the swap authority is not in the transaction' };
    // T's token accounts, as the final composition closes them to the buyer: their rent to him. Each
    // must hold nothing: input an order book leaves there (whole lots) moves with the book until the
    // swap lands, so the closes fixed at signing would fail; refused, to try again
    let closed = 0n;
    for (const [i, a] of writable.entries()) {
      const tok = tokenAccountOf(after[i]);
      if (!tok || tok.owner !== o.authority) continue;
      if (!(o.authorityCloses ?? []).includes(a)) return { ok: false, reason: 'the swap leaves a token account of the swap authority behind' };
      if (tok.amount > 0n) return { ok: false, reason: UNSPENT };
      // a fee withheld in it (a token with a transfer fee) fails its close: the harvest runs before
      if (tok.withheld > 0n) return { ok: false, reason: 'the swap leaves a fee withheld in an account of the swap authority' };
      closed += after[i].lamports;
      after[i] = { exists: false, owner: null, lamports: 0n, data: new Uint8Array() };
    }
    // T's own rest is fixed: its funding, less the SOL paid in, less the rent of its accounts still
    // open; more means wrapped input came back unspent (T's wSOL closed to it), which also moves
    // (less is the effects check's: an account opened, or SOL taken)
    if (after[t].exists) {
      const expected = o.authorityFund - (o.inputMint === WSOL ? o.amountIn + (o.conversion?.amountIn ?? 0n) : 0n) - closed;
      if (after[t].lamports > expected) return { ok: false, reason: UNSPENT };
    }
    after[b] = { ...after[b], lamports: after[b].lamports + closed };
    const ts = after[t];
    if (ts.exists && ts.owner === SYSTEM_PROGRAM_ADDRESS && ts.data.length === 0) {
      sweepLamports = ts.lamports;
      after[t] = { exists: false, owner: null, lamports: 0n, data: new Uint8Array() };
      after[b] = { ...after[b], lamports: after[b].lamports + sweepLamports };
    }
  }
  const moved = checkEffects(writable, before, after, expect);
  if (moved) return { ok: false, reason: moved };
  const loaded = sim.value.loadedAccountsDataSize;
  return {
    ok: true,
    unitsConsumed: sim.value.unitsConsumed,
    loadedAccountsDataSize: typeof loaded === 'number' && loaded > 0 ? loaded : null,
    innerInstructions: innerCountOf((sim.value as { innerInstructions?: readonly { instructions: readonly unknown[] }[] | null }).innerInstructions),
    writable,
    expect,
    sweepLamports,
  };
};
