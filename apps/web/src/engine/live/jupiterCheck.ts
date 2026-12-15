// The verifier's check of a Jupiter swap instruction (docs/architecture.md §5), pure but for
// address derivations. Jupiter's answer comes through Fade Swap's Worker and is not trusted: the
// program id is pinned, and only the two instruction layouts recorded from Jupiter's `/swap/v2/build`
// are accepted (`route_v2` for v1 transactions, `shared_accounts_route_v2` for v0), their fixed
// accounts pinned one by one. A layout Jupiter changes is refused until the fixtures are recaptured.
//
// What it holds the swap to: the buyer as the only signer and the transfer authority; the tokens
// leave the buyer's own associated account of the input mint and arrive in his own associated
// account of the output mint, each under its mint's own token program as read on chain (the legacy
// SPL Token program, or Token-2022 for a mint `token2022.ts` allows: no transfer hook program, a
// transfer fee at most its cap; `JupiterExpect.tokenPrograms`), the input and output token program slots pinned to
// those; the amount in is the one quoted; no platform fee; the minimum out the
// slippage allows is at least what the screen promised (and, USDC out, at least the entry's cost);
// none of Fade's accounts is handed to the route. In the route's own accounts: none of the
// programs that must never be there (Stake, Token-2022 but under a swap authority, the loaders,
// Vote, lookup tables, ATA),
// and none of the buyer's associated accounts but those of the swap's two mints and of the
// intermediates the route plan names; a v0 shared route's own accounts are the program
// authority's associated accounts of the two mints. Which programs the route may invoke at all is
// checked by the engine, which reads which route accounts are executable (`live/preflight.ts`,
// against `jupiterPrograms.ts`).
//
// The buyer's signature is not limited by any of this: the runtime merges an instruction's
// duplicate accounts, so the buyer who signs at the fixed slot is a signer for every program
// Jupiter invokes, whatever role his other entries carry (the recorded routes name him again as a
// plain account; PumpSwap's routes name him again as signer and payer). A signer other than the
// buyer is refused anywhere in the instruction; the buyer's own role on a route account is not checked.
// Jupiter's route plan is not documented, so these are a first layer: the engine's simulation
// checks what the swap actually moves (`live/effects.ts`).
import { AccountRole, address, getProgramDerivedAddress, isSignerRole, type Address, type Instruction } from '@solana/kit';
import { SYSTEM_PROGRAM, TOKEN_PROGRAM } from '@swapback/fade';
import { TOKEN_2022_PROGRAM, TOKEN_ACCOUNT_SIZE, feeOf, grossFor, programOf, transferFeeOf, type TokenPrograms } from '../token2022';
import { ASSOCIATED_TOKEN_PROGRAM as ASSOCIATED_TOKEN, createAtaIdempotent, type LegKind } from '../compose';
import { conversionWithinBound } from '../conversion';
import type { EntryContext } from '../verify';
import type { SwapSide } from '../fade/prepare';
import type { ApiBuild } from './api';
import { AUTHORITY_ONLY_ROUTE_PROGRAMS, NEVER_IN_ROUTE } from './jupiterPrograms';
import { rentExempt, type Rent } from './effects';
import { findAta } from '../fade/state';

/** Jupiter's aggregator v6, pinned. */
export const JUPITER_PROGRAM = address('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4');

const anchorDiscriminator = (hex: string) => Uint8Array.from(hex.match(/../g)!.map((b) => parseInt(b, 16)));
/** `route_v2` (v1 builds) and `shared_accounts_route_v2` (v0 builds), as recorded on 30 November 2026. */
export const ROUTE_V2 = anchorDiscriminator('bb64facc31c4af14');
export const SHARED_ACCOUNTS_ROUTE_V2 = anchorDiscriminator('d19853937cfed8e9');

/** The highest slippage Fade Swap asks for; a build above it is refused. */
export const MAX_SLIPPAGE_BPS = 300;

export const jupiterEventAuthority = async () =>
  (await getProgramDerivedAddress({ programAddress: JUPITER_PROGRAM, seeds: [new TextEncoder().encode('__event_authority')] }))[0];

export const jupiterProgramAuthority = async (id: number) =>
  (await getProgramDerivedAddress({ programAddress: JUPITER_PROGRAM, seeds: [new TextEncoder().encode('authority'), new Uint8Array([id])] }))[0];

export interface JupiterExpect {
  buyer: Address;
  inputMint: Address;
  outputMint: Address;
  /** The amount in, in the input token's base units: what the quote shown was for. */
  amountIn: bigint;
  /** The least minimum out the screen allows (and, USDC out, at least the entry's cost). */
  minOut: bigint;
  /** Accounts the route has no business with: Fade's program and its accounts in this transaction. */
  forbidden: ReadonlySet<Address>;
  /** Mints the app knows the buyer may hold: his associated accounts of any but the route's are refused. */
  knownMints?: readonly Address[];
  /** The network's USDC: its buyer account may appear in the route only when USDC is a side. */
  usdcMint?: Address;
  /** The intermediate mints the route plan names. */
  intermediates?: readonly Address[];
  /**
   * With an ephemeral swap authority (`buyer` above is then that authority): the account the
   * output must reach, the buyer's own (`destinationTokenAccount`), and the buyer, whom the swap
   * may not name at all, nor any of his accounts but that destination.
   */
  destination?: Address;
  owner?: Address;
  /**
   * The swap's Token-2022 mints as read on chain (`token2022.ts`): each side's token program slot
   * must be its mint's program, its accounts derived under it. A mint absent is a legacy SPL Token
   * mint: a Token-2022 mint the engine did not read is refused at its slot.
   */
  tokenPrograms?: TokenPrograms;
}

export const TOKEN_2022 = TOKEN_2022_PROGRAM;

/**
 * An owner's associated accounts of a mint under both token programs: what the checks that keep the
 * buyer's other accounts out of a route compare against, whatever the mint's program.
 */
export const bothAtas = (owner: Address, mint: Address): Promise<Address[]> => {
  const key = `${owner}|${mint}`;
  let hit = derived.get(key);
  if (!hit) {
    // a derivation is pure: kept, so the several checks of one swap (prepare, final, the main route
    // and the conversion) derive each pair once, not under both programs each time
    if (derived.size >= DERIVED_MAX) derived.clear();
    hit = Promise.all([findAta(owner, mint, TOKEN_PROGRAM), findAta(owner, mint, TOKEN_2022_PROGRAM)]);
    hit.catch(() => derived.delete(key));
    derived.set(key, hit);
  }
  return hit;
};
/** Derived pairs kept (`bothAtas`), cleared whole when full: a swap's checks name a few hundred at most. */
const DERIVED_MAX = 4096;
const derived = new Map<string, Promise<Address[]>>();
export const USDC_MINT = address('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
/** The most intermediate mints a route may name: each may cost the buyer an account's rent. */
export const MAX_INTERMEDIATES = 2;
/**
 * The mints a swap may create or name the buyer's associated accounts of: its two sides, USDC
 * (the entry's) and the intermediates its route plan names (`ApiBuild.routeMints`).
 */
export const routeMints = (inputMint: Address, outputMint: Address, usdcMint: Address, intermediates: readonly Address[] = []): Address[] => [
  ...new Set([inputMint, outputMint, usdcMint, ...intermediates]),
];
const MAX_ROUTE_STEPS = 16;

/** What a Jupiter swap instruction says, read through its pinned layout. */
export interface JupiterSwap {
  layout: 'route_v2' | 'shared_accounts_route_v2';
  amountIn: bigint;
  quotedOut: bigint;
  slippageBps: number;
  /**
   * The least the swap lets the buyer receive, rounded as Jupiter rounds its `otherAmountThreshold`:
   * ⌈quoted · (10,000 − slippage) / 10,000⌉ (`minOutOf`).
   */
  minOut: bigint;
}

/**
 * The minimum out of a quoted amount at a slippage, rounded up as Jupiter's `otherAmountThreshold`
 * is: every one of the 23 builds recorded (fixtures, and the mainnet fork's of 3 December 2026)
 * carries ⌈quoted · (10,000 − slippage) / 10,000⌉ and never the floor where the two differ. The
 * screen shows the quote's `otherAmountThreshold`, so a build is compared with it on the same
 * rounding: with the floor, a build at exactly the price shown read one unit worse and was refused
 * as "the price moved" (B4 of the fork run). Jupiter does not publish how its program rounds the
 * bound it enforces; were it the floor, the buyer could receive one base unit less than shown.
 */
export const minOutOf = (quotedOut: bigint, slippageBps: number): bigint => {
  const keep = BigInt(10_000 - Math.min(Math.max(slippageBps, 0), 10_000));
  return (quotedOut * keep + 9_999n) / 10_000n;
};

/**
 * How far below the quote's own minimum (Jupiter's `otherAmountThreshold`) the minimum shown on the
 * screen sits, in basis points of that minimum: 10, a tenth of a percent. Jupiter's build, asked a
 * few seconds after the quote with the swap authority as taker, re-quotes the route, and its
 * minimum out is then a few units of a basis point under the quote's even when nothing moved
 * (0.003 % in the diagnosis of 9 December 2026), and 2 to 3 basis points under it for USDC to SOL
 * at 10 USD as SOL moves (2.4 and 3.1 measured read-only on mainnet that day): held to the quote's
 * own minimum, 5 swaps in 7 were refused as "the price moved" before any simulation. The screen
 * therefore shows, as "Minimum received", the quote's minimum less this margin (`shownMinimumOf`),
 * and that is the promise every check holds the build to (`belowShownMinimum`, the verifier, the
 * effects check): nothing below what was shown is ever accepted, and a build beyond the margin is
 * still refused as "the price moved", the screen quoting again (docs/architecture.md, "the price
 * moved"). It is a tenth of the 0.5 % slippage the quote already carries; the Fade entry does not
 * depend on it (its cost is sized on the amount in, or on USDC out on this same minimum shown).
 */
export const MIN_OUT_TOLERANCE_BPS = 10;

/** The minimum shown with a quote: the quote's own minimum less `MIN_OUT_TOLERANCE_BPS`, rounded up (never below). */
export const shownMinimumOf = (quoteMinOut: bigint): bigint => (quoteMinOut * BigInt(10_000 - MIN_OUT_TOLERANCE_BPS) + 9_999n) / 10_000n;

/**
 * Whether a build breaks the promise of the quote shown: its minimum out, the least the swap
 * guarantees the buyer, below the minimum shown with the quote (`shownMinimumOf`, the quote's own
 * less the margin). Only then is the swap refused as "the price moved"; a build that quotes less
 * than the quote but still guarantees at least the minimum shown goes ahead.
 */
export const belowShownMinimum = (build: Pick<JupiterSwap, 'minOut'>, shownMinOut: bigint): boolean => build.minOut < shownMinOut;

const startsWith = (data: Uint8Array, prefix: Uint8Array) => data.length >= prefix.length && prefix.every((b, i) => data[i] === b);

/** The layout's fixed fields; null when the data is not one of the two pinned layouts. */
export const readJupiterSwap = (data: Uint8Array): JupiterSwap | null => {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  // disc, [id u8], in_amount u64, quoted_out_amount u64, slippage_bps u16, then 4 bytes of fees
  // (platform fee and positive slippage, both 0 in every build asked for), then the route plan
  const layout = startsWith(data, ROUTE_V2) ? 'route_v2' : startsWith(data, SHARED_ACCOUNTS_ROUTE_V2) ? 'shared_accounts_route_v2' : null;
  if (!layout) return null;
  const at = layout === 'route_v2' ? 8 : 9;
  if (data.length < at + 22 + 4) return null;
  const steps = view.getUint32(at + 22, true);
  if (steps === 0 || steps > MAX_ROUTE_STEPS || data.length < at + 26 + 5 * steps) return null;
  const amountIn = view.getBigUint64(at, true);
  const quotedOut = view.getBigUint64(at + 8, true);
  const slippageBps = view.getUint16(at + 16, true);
  if (view.getUint32(at + 18, true) !== 0) return null;
  return { layout, amountIn, quotedOut, slippageBps, minOut: minOutOf(quotedOut, slippageBps) };
};

export const checkJupiterSwap = async (ix: Instruction, x: JupiterExpect): Promise<string | null> => {
  if (ix.programAddress !== JUPITER_PROGRAM) return 'the swap is not Jupiter’s';
  const data = new Uint8Array(ix.data ?? []);
  const s = readJupiterSwap(data);
  if (!s) return 'a Jupiter instruction other than the swap Fade Swap asks for, or one with a fee';
  const a = ix.accounts ?? [];
  if (a.length > 64) return 'the swap names too many accounts';
  for (const m of a) {
    if (isSignerRole(m.role) && m.address !== x.buyer) return 'the swap asks a signature from someone other than the buyer';
    if (x.forbidden.has(m.address)) return 'the swap names one of Fade’s accounts';
  }
  const inProgram = programOf(x.tokenPrograms, x.inputMint);
  const outProgram = programOf(x.tokenPrograms, x.outputMint);
  const source = await findAta(x.buyer, x.inputMint, inProgram);
  const userDestination = await findAta(x.buyer, x.outputMint, outProgram);
  // the output's account: the buyer's own through `destinationTokenAccount`, or the user's
  const destination = x.destination ?? userDestination;
  const eventAuthority = await jupiterEventAuthority();
  // the fixed accounts of each layout, by position
  const fixed: (Address | null)[] =
    s.layout === 'route_v2'
      ? // authority, source, destination, input mint, output mint, input and output token programs,
        // destination override (none: the program id), event authority, program
        [x.buyer, source, userDestination, x.inputMint, x.outputMint, inProgram, outProgram, x.destination ?? JUPITER_PROGRAM, eventAuthority, JUPITER_PROGRAM]
      : // program authority, buyer, source, program source, program destination, destination,
        // input mint, output mint, input and output token programs, event authority, program
        [
          await jupiterProgramAuthority(data[8]),
          x.buyer,
          source,
          await findAta(await jupiterProgramAuthority(data[8]), x.inputMint, inProgram),
          await findAta(await jupiterProgramAuthority(data[8]), x.outputMint, outProgram),
          destination,
          x.inputMint,
          x.outputMint,
          inProgram,
          outProgram,
          eventAuthority,
          JUPITER_PROGRAM,
        ];
  if (a.length < fixed.length) return 'the swap has an unexpected shape';
  const signerAt = s.layout === 'route_v2' ? 0 : 1;
  if (!isSignerRole(a[signerAt].role)) return 'the swap is not signed by the buyer';
  // the token programs first: a mint's accounts under the other program are other addresses
  const programSlots = s.layout === 'route_v2' ? [5, 6] : [8, 9];
  for (const i of programSlots) if (a[i].address !== fixed[i]) return programRefusal(fixed[i]!);
  for (const [i, want] of fixed.entries()) {
    if (want === null) continue;
    if (a[i].address === want) continue;
    // the shared route's program destination may be the destination itself: the route's last step
    // then delivers straight into it, and Jupiter moves nothing after (recorded 14 December 2026,
    // USDC to PYUSD at 50 USD); never the buyer's source or any other account
    if (s.layout === 'shared_accounts_route_v2' && i === 4 && a[i].address === destination) continue;
    // and its program source may be the source itself: the route's first step then spends straight
    // from it, and Jupiter moves nothing into an account of its own first (recorded 14 December
    // 2026, SI to USDC at 50 USD, v1, SI a token with a 1 % transfer fee: one fee into the pool
    // instead of two; simulated on mainnet state with the composer's final shape, the buyer debited
    // exactly the grossed-up amount); never the destination or any other account
    if (s.layout === 'shared_accounts_route_v2' && i === 3 && a[i].address === source) continue;
    if (want === source) return 'the swap spends from an account that is not the buyer’s own';
    if (want === destination || want === userDestination) return 'the swap delivers to an account that is not the buyer’s own';
    return 'the swap has an unexpected shape';
  }
  // an ephemeral authority: the buyer's signature is out of the route's reach only if the swap
  // never names him, and none of his accounts but the destination the output goes to
  if (x.owner) {
    const owner = x.owner;
    const mints = [...new Set([x.inputMint, x.outputMint, x.usdcMint ?? USDC_MINT, SOL_MINT, ...(x.intermediates ?? []), ...(x.knownMints ?? [])])];
    const his = new Set((await Promise.all(mints.map((m) => bothAtas(owner, m)))).flat());
    for (const m of a) {
      if (m.address === owner) return 'the swap names the buyer';
      if (his.has(m.address) && m.address !== x.destination) return 'the swap names one of the buyer’s accounts';
    }
  }
  // the route's own accounts
  const usdc = x.usdcMint ?? USDC_MINT;
  const allowed = routeMints(x.inputMint, x.outputMint, usdc, x.intermediates);
  const foreign = (x.knownMints ?? []).filter((m) => !allowed.includes(m));
  if (x.inputMint !== usdc && x.outputMint !== usdc) foreign.push(usdc);
  const others = new Set((await Promise.all(foreign.map((m) => bothAtas(x.buyer, m)))).flat());
  for (const m of a.slice(fixed.length)) {
    if (NEVER_IN_ROUTE.includes(m.address) && !(x.owner && AUTHORITY_ONLY_ROUTE_PROGRAMS.includes(m.address))) return 'the route names a program no swap needs';
    if (others.has(m.address)) return 'the route names another of the buyer’s token accounts';
  }
  if (s.amountIn !== x.amountIn) return 'the swap’s amount differs from the one shown';
  if (s.slippageBps > MAX_SLIPPAGE_BPS) return 'the swap’s slippage is above its bound';
  if (belowShownMinimum(s, x.minOut)) return 'the swap’s minimum out is below the one shown';
  return null;
};

/** The refusal of a token program slot that is not its mint's program. */
const programRefusal = (want: Address) =>
  want === TOKEN_PROGRAM ? 'the swap moves a token outside the SPL Token program' : 'the swap moves a Token-2022 token under another program than its mint’s';

/** Native SOL's mint: SOL paid in is wrapped into the user's own wSOL account first. */
const SOL_MINT = address('So11111111111111111111111111111111111111112');

/**
 * Jupiter's build as the swap side the composer and the verifier take: its setup, swap and
 * cleanup in place, its swap held to `checkJupiterSwap` with the entry's cost (USDC out, the
 * minimum out covers it) and Fade's accounts, SOL paid in allowed to wrap exactly the amount in.
 * The buyer is Jupiter's user here: the devnet-shaped side, kept for the tests of the swap check.
 * The live engine always swaps through an ephemeral authority (`authoritySide`).
 */
export const jupiterSide = (
  build: Pick<ApiBuild, 'setup' | 'swap' | 'cleanup' | 'routeMints'>,
  o: { leg: 'usdcIn' | 'usdcOut'; inputMint: Address; outputMint: Address; amountIn: bigint; shownMinOut: bigint; usdcMint: Address; knownMints?: readonly Address[] },
): SwapSide => ({
  leg: o.leg,
  build: async () => ({ swap: { setup: build.setup, swap: build.swap, cleanup: build.cleanup }, createAccounts: [] }),
  programs: [JUPITER_PROGRAM],
  check: (ix, buyer, entry) =>
    checkJupiterSwap(ix, {
      buyer,
      inputMint: o.inputMint,
      outputMint: o.outputMint,
      amountIn: o.amountIn,
      minOut: o.leg === 'usdcOut' && entry.cost > o.shownMinOut ? entry.cost : o.shownMinOut,
      forbidden: entry.fadeAccounts,
      knownMints: o.knownMints,
      usdcMint: o.usdcMint,
      intermediates: intermediatesOf(build, o),
    }),
  wrapLamports: o.inputMint === SOL_MINT ? o.amountIn : 0n,
  ataMints: routeMints(o.inputMint, o.outputMint, o.usdcMint, intermediatesOf(build, o)),
});

/** The route plan's mints other than the swap's two sides. */
export const intermediatesOf = (build: Pick<ApiBuild, 'routeMints'>, o: { inputMint: Address; outputMint: Address }): Address[] =>
  build.routeMints.filter((m) => m !== o.inputMint && m !== o.outputMint);

/**
 * The mints Jupiter's setups open an account of for `authority` under Token-2022, as the builds
 * name them (a claim only: the engine reads each mint from the chain before it counts as one).
 */
export const token2022OpenedFor = (builds: readonly Pick<ApiBuild, 'setup'>[], authority: Address): Address[] => [
  ...new Set(
    builds.flatMap((b) =>
      b.setup.filter((i) => i.programAddress === ASSOCIATED_TOKEN && i.accounts?.[2]?.address === authority && i.accounts?.[5]?.address === TOKEN_2022_PROGRAM && !!i.accounts?.[3]).map((i) => i.accounts![3].address),
    ),
  ),
];

/**
 * What the buyer sends his swap authority, per token account it opens: the rent-exempt minimum of
 * a token account (165 bytes, or a Token-2022 account's size, `tokenAccountSize`) by the Rent
 * sysvar read with the quote, plus a quarter as a margin
 * against a rent change before the swap lands, never more than the fixed amount below; without a
 * readable sysvar, that fixed amount, above any rent mainnet has had (2,039,280 lamports at the old
 * terms). All of it comes back: the
 * accounts are closed to the buyer and the authority's rest is swept to him. Too little only makes
 * the transaction fail before anything moves.
 *
 * The fixed amount is also the ceiling. The sysvar comes from the RPC, and an RPC that answered a
 * huge rent, with a simulation to match, would otherwise size a funding the chain never takes back:
 * at the real rent the closes return less, and the rest stays with an authority whose key is gone.
 * Capped, such a lie strands at most this amount per account; an honest rent above it would only
 * make the swap fail before anything moves.
 */
export const FUND_PER_ACCOUNT = 3_000_000n;
export const fundPerAccount = (rent: Rent | null, size: number = TOKEN_ACCOUNT_SIZE): bigint => {
  if (!rent) return FUND_PER_ACCOUNT;
  const sized = (rentExempt(size, rent) * 5n) / 4n;
  return sized < FUND_PER_ACCOUNT ? sized : FUND_PER_ACCOUNT;
};
const TOKEN_TRANSFER = 3;
const TOKEN_CLOSE = 9;
const TOKEN_TRANSFER_CHECKED = 12;
/** Token-2022's transfer fee instructions (`TransferFeeExtension`, 26) and the two the swap uses: 1 `TransferCheckedWithFee`, 4 `HarvestWithheldTokensToMint`. */
export const TOKEN_TRANSFER_FEE_EXTENSION = 26;
export const TRANSFER_CHECKED_WITH_FEE = 1;
export const HARVEST_WITHHELD_TO_MINT = 4;
const u64le = (v: bigint) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, v, true);
  return b;
};

export const systemTransfer = (from: Address, to: Address, lamports: bigint): Instruction => ({
  programAddress: SYSTEM_PROGRAM,
  accounts: [
    { address: from, role: AccountRole.WRITABLE_SIGNER },
    { address: to, role: AccountRole.WRITABLE },
  ],
  data: new Uint8Array([2, 0, 0, 0, ...u64le(lamports)]),
});
export const tokenTransfer = (from: Address, to: Address, authority: Address, amount: bigint): Instruction => ({
  programAddress: TOKEN_PROGRAM,
  accounts: [
    { address: from, role: AccountRole.WRITABLE },
    { address: to, role: AccountRole.WRITABLE },
    { address: authority, role: AccountRole.READONLY_SIGNER },
  ],
  data: new Uint8Array([TOKEN_TRANSFER, ...u64le(amount)]),
});
/**
 * Token-2022's `TransferChecked`, the only transfer it takes for every mint (a plain `Transfer` is
 * refused once a mint carries a fee or a hook): the mint and its decimals named.
 */
export const tokenTransferChecked = (program: Address, from: Address, mint: Address, to: Address, authority: Address, amount: bigint, decimals: number): Instruction => ({
  programAddress: program,
  accounts: [
    { address: from, role: AccountRole.WRITABLE },
    { address: mint, role: AccountRole.READONLY },
    { address: to, role: AccountRole.WRITABLE },
    { address: authority, role: AccountRole.READONLY_SIGNER },
  ],
  data: new Uint8Array([TOKEN_TRANSFER_CHECKED, ...u64le(amount), decimals]),
});
/**
 * Token-2022's `TransferCheckedWithFee`: a `TransferChecked` that also names the fee the transfer
 * must withhold, so a fee raised since it was computed fails the transfer (`FeeMismatch`) and
 * nothing moves.
 */
export const tokenTransferCheckedWithFee = (from: Address, mint: Address, to: Address, authority: Address, amount: bigint, decimals: number, fee: bigint): Instruction => ({
  programAddress: TOKEN_2022_PROGRAM,
  accounts: [
    { address: from, role: AccountRole.WRITABLE },
    { address: mint, role: AccountRole.READONLY },
    { address: to, role: AccountRole.WRITABLE },
    { address: authority, role: AccountRole.READONLY_SIGNER },
  ],
  data: new Uint8Array([TOKEN_TRANSFER_FEE_EXTENSION, TRANSFER_CHECKED_WITH_FEE, ...u64le(amount), decimals, ...u64le(fee)]),
});
/**
 * Token-2022's `HarvestWithheldTokensToMint`: the fees withheld in `accounts` (all of `mint`) moved
 * to the mint, where only the token's withdraw authority can take them. Permissionless, no
 * signer: a Token-2022 account with a withheld fee cannot be closed until it is harvested.
 */
export const harvestWithheld = (mint: Address, accounts: readonly Address[]): Instruction => ({
  programAddress: TOKEN_2022_PROGRAM,
  accounts: [{ address: mint, role: AccountRole.WRITABLE }, ...accounts.map((a) => ({ address: a, role: AccountRole.WRITABLE }))],
  data: new Uint8Array([TOKEN_TRANSFER_FEE_EXTENSION, HARVEST_WITHHELD_TO_MINT]),
});
export const closeAccount = (account: Address, to: Address, authority: Address, program: Address = TOKEN_PROGRAM): Instruction => ({
  programAddress: program,
  accounts: [
    { address: account, role: AccountRole.WRITABLE },
    { address: to, role: AccountRole.WRITABLE },
    { address: authority, role: AccountRole.READONLY_SIGNER },
  ],
  data: new Uint8Array([TOKEN_CLOSE]),
});

/** The swap authority's part of the transaction: what the buyer sends it and what comes back. */
export interface AuthorityPlan {
  address: Address;
  /** Lamports the buyer sends the authority: the SOL paid in, and the rent of the accounts it opens. */
  fundLamports: bigint;
  /**
   * The buyer's tokens moved to the authority's input account (none when SOL is paid in): a legacy
   * `Transfer`, or under Token-2022 (`program`) a `TransferChecked` of `mint` at `decimals`. `net` is
   * what the swaps spend (the swap's amount and the conversion's); `amount` what leaves the buyer:
   * `net`, or for a mint with a transfer fee (`fee` set) the least amount that delivers exactly `net`
   * (token2022.ts `grossFor`), moved by `TransferCheckedWithFee` carrying `fee`.
   */
  moveIn: { from: Address; to: Address; amount: bigint; net?: bigint; fee?: bigint; program?: Address; mint?: Address; decimals?: number } | null;
  /** What the authority sweeps back to the buyer at the end: its rest, from the simulation. */
  sweepLamports: bigint;
  /**
   * The composition the pre-sign simulation runs: without T's closes, the return and the sweep,
   * whose amounts it measures. Never signed: the final composition carries them and is checked whole.
   */
  probe: boolean;
  /** T's token accounts the final composition closes to the buyer. */
  closes: Address[];
  /** T's Token-2022 accounts, opened and closed under that program; every other one of T's is a legacy account. */
  token2022Accounts?: readonly Address[];
  /**
   * T's accounts of a mint with a transfer fee, by mint: harvested (`HarvestWithheldTokensToMint`)
   * after the swap and before their closes, in the probe and the final composition alike.
   */
  harvests?: readonly { mint: Address; accounts: readonly Address[] }[];
}

/**
 * Jupiter's build for an ephemeral swap authority T (docs/architecture.md §5): Jupiter's user is T,
 * the output goes straight to the buyer's own account (`destinationTokenAccount`), and around
 * Jupiter's instructions come the buyer's own fixed ones:
 * - before: his destination account created when missing (SOL out: his wSOL account); his SOL to T
 *   for what T opens (and the SOL paid in); after Jupiter's setup, T's input account if Jupiter did
 *   not open it and his tokens moved to it;
 * - after: the fees withheld in T's accounts of a mint with a transfer fee harvested to its mint, T's
 *   accounts closed to him, his wSOL account closed to him (SOL out), T's rest swept to him.
 * A Token-2022 input with a transfer fee is moved grossed up (`AuthorityPlan.moveIn`), by
 * `TransferCheckedWithFee`: the fee into T is the one the buyer pays on top of a direct swap.
 * T is the only user authority the route sees; the verifier refuses a swap that names the buyer.
 */
export const authoritySide = async (
  build: Pick<ApiBuild, 'setup' | 'swap' | 'cleanup' | 'routeMints'>,
  o: {
    leg: LegKind;
    buyer: Address;
    authority: Address;
    inputMint: Address;
    outputMint: Address;
    amountIn: bigint;
    shownMinOut: bigint;
    usdcMint: Address;
    knownMints?: readonly Address[];
    sweepLamports?: bigint;
    /** Whether this is the probe the pre-sign simulation runs (no closes of T's accounts, no sweep). */
    probe?: boolean;
    /** The network's rent, from the sysvar read with the quote; null when unknown. */
    rent?: Rent | null;
    /** The swap's Token-2022 mints, read on chain (`token2022.ts`); absent: both sides legacy SPL Token. */
    tokenPrograms?: TokenPrograms;
    /**
     * A no-USDC pair whose entry the buyer pays by conversion (D-4): Jupiter's second build, the
     * input mint to USDC under the same T, delivered to the buyer's own USDC account; its amount
     * in and the least USDC the quote shown for it promised.
     */
    conversion?: { build: Pick<ApiBuild, 'setup' | 'swap' | 'cleanup' | 'routeMints'>; amountIn: bigint; shownMinOut: bigint };
  },
): Promise<SwapSide> => {
  const T = o.authority;
  const conv = o.conversion ?? null;
  if (conv && (o.leg !== 'none' || o.inputMint === o.usdcMint || o.outputMint === o.usdcMint)) throw new Error('a conversion only pays the entry of a swap with no USDC side');
  if (!conv && o.leg === 'none' && o.inputMint === o.usdcMint) throw new Error('not a swap with no USDC side');
  if (conv && !conversionWithinBound(conv.amountIn, o.amountIn)) throw new Error('the conversion is larger than the entry needs');
  const solIn = o.inputMint === SOL_MINT;
  const solOut = o.outputMint === SOL_MINT;
  const tp = o.tokenPrograms;
  const inProgram = programOf(tp, o.inputMint);
  const outProgram = programOf(tp, o.outputMint);
  const destination = await findAta(o.buyer, o.outputMint, outProgram);
  const buyerUsdc = await findAta(o.buyer, o.usdcMint);
  const intermediates = intermediatesOf(build, o);
  const convIntermediates = conv ? intermediatesOf(conv.build, { inputMint: o.inputMint, outputMint: o.usdcMint }) : [];
  const mints = routeMints(o.inputMint, o.outputMint, o.usdcMint, [...new Set([...intermediates, ...convIntermediates])]);
  // both routes' setup and cleanup, the conversion's after the swap's: an account creation or a
  // close that both carry (T's wSOL, T's input account) kept once, the first; nothing else merged
  const setups = mergeRepeats([...build.setup, ...(conv?.build.setup ?? [])]);
  const cleanups = mergeRepeats([...build.cleanup, ...(conv?.build.cleanup ?? [])]);
  // the accounts Jupiter opens for T, and T's input account
  // the accounts Jupiter opens for T (each under the program its creation names), and T's input account
  const openedBy = new Map<Address, { program: Address; mint: Address }>();
  for (const i of setups)
    if (i.programAddress === ASSOCIATED_TOKEN && i.accounts?.[2]?.address === T && !openedBy.has(i.accounts[1].address))
      openedBy.set(i.accounts[1].address, { program: i.accounts[5]?.address ?? TOKEN_PROGRAM, mint: i.accounts[3].address });
  const opened = [...openedBy.keys()];
  const tIn = solIn ? null : await findAta(T, o.inputMint, inProgram);
  const openIn = tIn && !opened.includes(tIn) ? [createAtaIdempotent(T, tIn, T, o.inputMint, inProgram)] : [];
  if (tIn && !openedBy.has(tIn)) openedBy.set(tIn, { program: inProgram, mint: o.inputMint });
  const tWsol = await findAta(T, SOL_MINT);
  const closedByJupiter = cleanups.some((i) => i.programAddress === TOKEN_PROGRAM && i.data?.[0] === TOKEN_CLOSE && i.accounts?.[0]?.address === tWsol);
  const toClose = [...new Set([...opened, ...(tIn ? [tIn] : [])])].filter((a) => !(a === tWsol && closedByJupiter));
  // what T spends: the swap's amount, and the conversion's
  const spent = o.amountIn + (conv?.amountIn ?? 0n);
  // each account's rent at its own size: a Token-2022 account of a mint read on chain (a side's or
  // an intermediate's, engine.ts) at that mint's size; a Token-2022 account of a mint not read is
  // refused by the verifier, and funded at the ceiling only so this plan never under-funds
  const fundOf = (a: Address) => {
    const at = openedBy.get(a)!;
    if (at.program !== TOKEN_2022_PROGRAM) return fundPerAccount(o.rent ?? null);
    const size = tp?.get(at.mint)?.accountSize;
    return size === undefined ? FUND_PER_ACCOUNT : fundPerAccount(o.rent ?? null, size);
  };
  const fundLamports = (solIn ? spent : 0n) + [...opened, ...(openIn.length ? [tIn!] : [])].reduce((n, a) => n + fundOf(a), 0n);
  const inDecimals = tp?.get(o.inputMint)?.decimals;
  // a Token-2022 input with a transfer fee: the buyer moves the least amount that delivers exactly
  // what the swaps spend, its fee pinned in the instruction (token2022.ts `grossFor`)
  const inFee = inProgram === TOKEN_2022_PROGRAM ? transferFeeOf(tp, o.inputMint) : null;
  const gross = inFee ? grossFor(spent, inFee) : spent;
  const moveIn = tIn
    ? {
        from: await findAta(o.buyer, o.inputMint, inProgram),
        to: tIn,
        amount: gross,
        net: spent,
        ...(inFee ? { fee: feeOf(gross, inFee) } : {}),
        ...(inProgram === TOKEN_2022_PROGRAM ? { program: inProgram, mint: o.inputMint, decimals: inDecimals! } : {}),
      }
    : null;
  const token2022Accounts = [...openedBy.entries()].filter(([, v]) => v.program === TOKEN_2022_PROGRAM).map(([a]) => a);
  // T's accounts of each mint with a transfer fee (its input's, an intermediate's, its output's),
  // one harvest per mint: a withheld fee left in one would fail its close
  const harvestOf = new Map<Address, Address[]>();
  for (const [a, v] of openedBy) if (v.program === TOKEN_2022_PROGRAM && transferFeeOf(tp, v.mint) !== null) harvestOf.set(v.mint, [...(harvestOf.get(v.mint) ?? []), a]);
  const harvests = [...harvestOf].map(([mint, accounts]) => ({ mint, accounts }));
  const plan: AuthorityPlan = {
    address: T,
    fundLamports,
    moveIn,
    sweepLamports: o.sweepLamports ?? 0n,
    probe: !!o.probe,
    closes: toClose,
    ...(token2022Accounts.length ? { token2022Accounts } : {}),
    ...(harvests.length ? { harvests } : {}),
  };
  const moveInIx = !moveIn
    ? []
    : moveIn.fee !== undefined
      ? [tokenTransferCheckedWithFee(moveIn.from, moveIn.mint!, moveIn.to, o.buyer, moveIn.amount, moveIn.decimals!, moveIn.fee)]
      : moveIn.program === TOKEN_2022_PROGRAM
        ? [tokenTransferChecked(moveIn.program, moveIn.from, moveIn.mint!, moveIn.to, o.buyer, moveIn.amount, moveIn.decimals!)]
        : [tokenTransfer(moveIn.from, moveIn.to, o.buyer, moveIn.amount)];
  const setup = [systemTransfer(o.buyer, T, fundLamports), ...setups, ...openIn, ...moveInIx];
  const buyerWsolClose = solOut ? [closeAccount(destination, o.buyer, o.buyer)] : [];
  // the harvests after Jupiter's cleanup and before T's closes, in the probe too: the simulation runs them
  const harvestIxs = harvests.map((h) => harvestWithheld(h.mint, h.accounts));
  const cleanup = plan.probe
    ? [...cleanups, ...harvestIxs, ...buyerWsolClose]
    : [...cleanups, ...harvestIxs, ...toClose.map((a) => closeAccount(a, o.buyer, T, openedBy.get(a)?.program ?? TOKEN_PROGRAM)), ...buyerWsolClose, systemTransfer(T, o.buyer, plan.sweepLamports)];
  // the buyer's destination exists before the swap (his USDC account is the entry's, created by prepareOpen)
  const createAccounts = o.outputMint === o.usdcMint ? [] : [createAtaIdempotent(o.buyer, destination, o.buyer, o.outputMint, outProgram)];
  const mainCheck = (ix: Instruction, buyer: Address, entry: EntryContext) =>
    checkJupiterSwap(ix, {
      buyer: T,
      owner: buyer,
      destination,
      inputMint: o.inputMint,
      outputMint: o.outputMint,
      amountIn: o.amountIn,
      minOut: o.leg === 'usdcOut' && entry.cost > o.shownMinOut ? entry.cost : o.shownMinOut,
      forbidden: entry.fadeAccounts,
      knownMints: o.knownMints,
      usdcMint: o.usdcMint,
      intermediates,
      tokenPrograms: tp,
    });
  // the conversion: the input mint to USDC, under T, into the buyer's own USDC account (the one the
  // entry pays from), its amount the planned one, at most 1.05 % of the swap's, its minimum out
  // covering the entry's cost
  const conversionCheck = async (ix: Instruction, buyer: Address, entry: EntryContext): Promise<string | null> => {
    if (!conv) return 'more swaps than the swap';
    const s = readJupiterSwap(new Uint8Array(ix.data ?? []));
    if (s && !conversionWithinBound(s.amountIn, o.amountIn)) return 'the conversion spends more than the entry needs';
    const why = await checkJupiterSwap(ix, {
      buyer: T,
      owner: buyer,
      destination: buyerUsdc,
      inputMint: o.inputMint,
      outputMint: o.usdcMint,
      amountIn: conv.amountIn,
      minOut: entry.cost > conv.shownMinOut ? entry.cost : conv.shownMinOut,
      forbidden: entry.fadeAccounts,
      knownMints: o.knownMints,
      usdcMint: o.usdcMint,
      intermediates: convIntermediates,
      tokenPrograms: tp,
    });
    return why ? why.replace(/the swap/g, 'the conversion') : null;
  };
  return {
    leg: o.leg,
    build: async () => ({ swap: { setup, swap: build.swap, ...(conv ? { conversion: conv.build.swap } : {}), cleanup }, createAccounts }),
    programs: [JUPITER_PROGRAM],
    check: (ix, buyer, entry, index) => (index === 0 ? mainCheck(ix, buyer, entry) : index === 1 ? conversionCheck(ix, buyer, entry) : 'more swaps than the swap and its conversion'),
    swaps: conv ? 2 : 1,
    wrapLamports: solIn ? spent : 0n,
    ataMints: mints,
    authority: plan,
    ...(tp && tp.size ? { tokenPrograms: tp } : {}),
  };
};

/**
 * Two routes' setup or cleanup in one list: an account creation (`createIdempotent`) or a token
 * close repeated exactly (same accounts, same data) kept once, at its first place. Every other
 * instruction stays, repeats included: the wraps of SOL paid in, one per route, are distinct moves.
 */
export const mergeRepeats = (ixs: readonly Instruction[]): Instruction[] => {
  const seen = new Set<string>();
  return ixs.filter((i) => {
    const mergeable =
      (i.programAddress === ASSOCIATED_TOKEN && i.data?.length === 1 && i.data[0] === 1) ||
      ((i.programAddress === TOKEN_PROGRAM || i.programAddress === TOKEN_2022_PROGRAM) && i.data?.length === 1 && i.data[0] === TOKEN_CLOSE);
    if (!mergeable) return true;
    const key = `${i.programAddress}|${i.data![0]}|${(i.accounts ?? []).map((a) => a.address).join(',')}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};
