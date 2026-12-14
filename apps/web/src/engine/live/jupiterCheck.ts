// The verifier's check of a Jupiter swap instruction (docs/architecture.md §5), pure but for
// address derivations. Jupiter's answer comes through Fade Swap's Worker and is not trusted: the
// program id is pinned, and only the two instruction layouts recorded from Jupiter's `/swap/v2/build`
// are accepted (`route_v2` for v1 transactions, `shared_accounts_route_v2` for v0), their fixed
// accounts pinned one by one. A layout Jupiter changes is refused until the fixtures are recaptured.
//
// What it holds the swap to: the buyer as the only signer and the transfer authority; the tokens
// leave the buyer's own associated account of the input mint and arrive in his own associated
// account of the output mint, both under the legacy SPL Token program (no Token-2022: a transfer
// hook could run anything); the amount in is the one quoted; no platform fee; the minimum out the
// slippage allows is at least what the screen promised (and, USDC out, at least the entry's cost);
// none of Fade's accounts is handed to the route. In the route's own accounts: none of the
// programs that must never be there (Stake, Token-2022, the loaders, Vote, lookup tables, ATA),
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
}

export const TOKEN_2022 = address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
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
  const source = await findAta(x.buyer, x.inputMint);
  const userDestination = await findAta(x.buyer, x.outputMint);
  // the output's account: the buyer's own through `destinationTokenAccount`, or the user's
  const destination = x.destination ?? userDestination;
  const eventAuthority = await jupiterEventAuthority();
  // the fixed accounts of each layout, by position
  const fixed: (Address | null)[] =
    s.layout === 'route_v2'
      ? // authority, source, destination, input mint, output mint, input and output token programs,
        // destination override (none: the program id), event authority, program
        [x.buyer, source, userDestination, x.inputMint, x.outputMint, TOKEN_PROGRAM, TOKEN_PROGRAM, x.destination ?? JUPITER_PROGRAM, eventAuthority, JUPITER_PROGRAM]
      : // program authority, buyer, source, program source, program destination, destination,
        // input mint, output mint, input and output token programs, event authority, program
        [
          await jupiterProgramAuthority(data[8]),
          x.buyer,
          source,
          await findAta(await jupiterProgramAuthority(data[8]), x.inputMint),
          await findAta(await jupiterProgramAuthority(data[8]), x.outputMint),
          destination,
          x.inputMint,
          x.outputMint,
          TOKEN_PROGRAM,
          TOKEN_PROGRAM,
          eventAuthority,
          JUPITER_PROGRAM,
        ];
  if (a.length < fixed.length) return 'the swap has an unexpected shape';
  const signerAt = s.layout === 'route_v2' ? 0 : 1;
  if (!isSignerRole(a[signerAt].role)) return 'the swap is not signed by the buyer';
  // the token programs first: a Token-2022 mint's accounts are not the buyer's legacy ones either
  for (const [i, want] of fixed.entries()) if (want === TOKEN_PROGRAM && a[i].address !== TOKEN_PROGRAM) return 'the swap moves a token outside the SPL Token program';
  for (const [i, want] of fixed.entries()) {
    if (want === null) continue;
    if (a[i].address === want) continue;
    if (want === TOKEN_PROGRAM) return 'the swap moves a token outside the SPL Token program';
    if (want === source) return 'the swap spends from an account that is not the buyer’s own';
    if (want === destination || want === userDestination) return 'the swap delivers to an account that is not the buyer’s own';
    return 'the swap has an unexpected shape';
  }
  // an ephemeral authority: the buyer's signature is out of the route's reach only if the swap
  // never names him, and none of his accounts but the destination the output goes to
  if (x.owner) {
    const owner = x.owner;
    const mints = [...new Set([x.inputMint, x.outputMint, x.usdcMint ?? USDC_MINT, SOL_MINT, ...(x.intermediates ?? []), ...(x.knownMints ?? [])])];
    const his = new Set(await Promise.all(mints.map((m) => findAta(owner, m))));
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
  const others = new Set(await Promise.all(foreign.map((m) => findAta(x.buyer, m))));
  for (const m of a.slice(fixed.length)) {
    if (NEVER_IN_ROUTE.includes(m.address) && !(x.owner && AUTHORITY_ONLY_ROUTE_PROGRAMS.includes(m.address))) return 'the route names a program no swap needs';
    if (others.has(m.address)) return 'the route names another of the buyer’s token accounts';
  }
  if (s.amountIn !== x.amountIn) return 'the swap’s amount differs from the one shown';
  if (s.slippageBps > MAX_SLIPPAGE_BPS) return 'the swap’s slippage is above its bound';
  if (belowShownMinimum(s, x.minOut)) return 'the swap’s minimum out is below the one shown';
  return null;
};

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
 * What the buyer sends his swap authority, per token account it opens: the rent-exempt minimum of
 * a token account (165 bytes) by the Rent sysvar read with the quote, plus a quarter as a margin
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
export const fundPerAccount = (rent: Rent | null): bigint => {
  if (!rent) return FUND_PER_ACCOUNT;
  const sized = (rentExempt(165, rent) * 5n) / 4n;
  return sized < FUND_PER_ACCOUNT ? sized : FUND_PER_ACCOUNT;
};
const TOKEN_TRANSFER = 3;
const TOKEN_CLOSE = 9;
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
export const closeAccount = (account: Address, to: Address, authority: Address): Instruction => ({
  programAddress: TOKEN_PROGRAM,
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
  /** The buyer's tokens moved to the authority's input account (none when SOL is paid in). */
  moveIn: { from: Address; to: Address; amount: bigint } | null;
  /** What the authority sweeps back to the buyer at the end: its rest, from the simulation. */
  sweepLamports: bigint;
  /**
   * The composition the pre-sign simulation runs: without T's closes, the return and the sweep,
   * whose amounts it measures. Never signed: the final composition carries them and is checked whole.
   */
  probe: boolean;
  /** T's token accounts the final composition closes to the buyer. */
  closes: Address[];
}

/**
 * Jupiter's build for an ephemeral swap authority T (docs/architecture.md §5): Jupiter's user is T,
 * the output goes straight to the buyer's own account (`destinationTokenAccount`), and around
 * Jupiter's instructions come the buyer's own fixed ones:
 * - before: his destination account created when missing (SOL out: his wSOL account); his SOL to T
 *   for what T opens (and the SOL paid in); after Jupiter's setup, T's input account if Jupiter did
 *   not open it and his tokens moved to it;
 * - after: T's accounts closed to him, his wSOL account closed to him (SOL out), T's rest swept to him.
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
  const destination = await findAta(o.buyer, o.outputMint);
  const buyerUsdc = await findAta(o.buyer, o.usdcMint);
  const intermediates = intermediatesOf(build, o);
  const convIntermediates = conv ? intermediatesOf(conv.build, { inputMint: o.inputMint, outputMint: o.usdcMint }) : [];
  const mints = routeMints(o.inputMint, o.outputMint, o.usdcMint, [...new Set([...intermediates, ...convIntermediates])]);
  // both routes' setup and cleanup, the conversion's after the swap's: an account creation or a
  // close that both carry (T's wSOL, T's input account) kept once, the first; nothing else merged
  const setups = mergeRepeats([...build.setup, ...(conv?.build.setup ?? [])]);
  const cleanups = mergeRepeats([...build.cleanup, ...(conv?.build.cleanup ?? [])]);
  // the accounts Jupiter opens for T, and T's input account
  const opened = [...new Set(setups.filter((i) => i.programAddress === ASSOCIATED_TOKEN && i.accounts?.[2]?.address === T).map((i) => i.accounts![1].address))];
  const tIn = solIn ? null : await findAta(T, o.inputMint);
  const openIn = tIn && !opened.includes(tIn) ? [createAtaIdempotent(T, tIn, T, o.inputMint)] : [];
  const tWsol = await findAta(T, SOL_MINT);
  const closedByJupiter = cleanups.some((i) => i.programAddress === TOKEN_PROGRAM && i.data?.[0] === TOKEN_CLOSE && i.accounts?.[0]?.address === tWsol);
  const toClose = [...new Set([...opened, ...(tIn ? [tIn] : [])])].filter((a) => !(a === tWsol && closedByJupiter));
  // what T spends: the swap's amount, and the conversion's
  const spent = o.amountIn + (conv?.amountIn ?? 0n);
  const fundLamports = (solIn ? spent : 0n) + fundPerAccount(o.rent ?? null) * BigInt(opened.length + openIn.length);
  const moveIn = tIn ? { from: await findAta(o.buyer, o.inputMint), to: tIn, amount: spent } : null;
  const plan: AuthorityPlan = { address: T, fundLamports, moveIn, sweepLamports: o.sweepLamports ?? 0n, probe: !!o.probe, closes: toClose };
  const setup = [systemTransfer(o.buyer, T, fundLamports), ...setups, ...openIn, ...(moveIn ? [tokenTransfer(moveIn.from, moveIn.to, o.buyer, moveIn.amount)] : [])];
  const buyerWsolClose = solOut ? [closeAccount(destination, o.buyer, o.buyer)] : [];
  const cleanup = plan.probe
    ? [...cleanups, ...buyerWsolClose]
    : [...cleanups, ...toClose.map((a) => closeAccount(a, o.buyer, T)), ...buyerWsolClose, systemTransfer(T, o.buyer, plan.sweepLamports)];
  // the buyer's destination exists before the swap (his USDC account is the entry's, created by prepareOpen)
  const createAccounts = o.outputMint === o.usdcMint ? [] : [createAtaIdempotent(o.buyer, destination, o.buyer, o.outputMint)];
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
    const mergeable = (i.programAddress === ASSOCIATED_TOKEN && i.data?.length === 1 && i.data[0] === 1) || (i.programAddress === TOKEN_PROGRAM && i.data?.length === 1 && i.data[0] === TOKEN_CLOSE);
    if (!mergeable) return true;
    const key = `${i.programAddress}|${i.data![0]}|${(i.accounts ?? []).map((a) => a.address).join(',')}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};
