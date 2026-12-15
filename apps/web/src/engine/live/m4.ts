// M4 (docs/m4-measurements.md): Jupiter's build answers recorded read-only on mainnet
// (`scripts/m4-record.ts`, fixtures/m4), composed offline with a Fade commit-reveal `open_entry` for
// Fade's mainnet program exactly as the live engine composes them (the ephemeral authority's probe,
// then its final shape with T's closes and sweep), and sized. Tests only.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  getTransactionMessageSize,
  getTransactionMessageSizeLimit,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type Instruction,
  type TransactionMessage,
} from '@solana/kit';
import { isOpenEntry } from '@swapback/fade';
import { ACCOUNT_LIMIT, LOADED_ACCOUNTS_DATA_LIMIT, MEMO_PROGRAM, accountsNamed, compose, type ComposeInput } from '../compose';
import { ACCOUNT_HEADROOM } from '../verify';
import { isRouteTooLarge } from './api';
import { ROUTE_TOO_LARGE_DETAIL, finalAuthorityComposition } from './engine';
import { readJupiterSwap } from './jupiterCheck';
import { unknownRouteProgram } from './preflight';
import { KNOWN_MINTS, MAINNET_RENT, RECORDED_TOKEN_PROGRAMS, USDC, authorityScenario, recorded } from './testing';
import type { TokenPrograms } from '../token2022';

/** Fade's mainnet program (docs/mainnet-values.md). */
export const MAINNET_PROGRAM = address('FADEsAofZtCHdBX1t1szM9RmUZjCRaTi7JEU8M91wpMv');
/** The most accounts a composed transaction may name: the format's 64 less the verifier's headroom. */
export const FIT_ACCOUNTS = ACCOUNT_LIMIT - ACCOUNT_HEADROOM;
const DIR = new URL('./fixtures/m4/', import.meta.url);
/**
 * Where a set of recordings lives: `m4`, the first measurement (7 December 2026), and `m4t22`, the
 * Token-2022 pairs recorded for the Token-2022 study (14 December 2026).
 */
export type M4Set = 'm4' | 'm4t22';
const dirOf = (set: M4Set) => (set === 'm4' ? DIR : new URL('./fixtures/m4t22/', import.meta.url));

export interface M4Recording {
  recordedAt: string;
  request: string;
  status: number;
  body: Record<string, unknown>;
}

export const m4Names = (set: M4Set = 'm4'): string[] =>
  readdirSync(dirOf(set))
    .filter((f) => f.endsWith('.json') && !['prices.json', 'table.json', 'executable.json'].includes(f))
    .map((f) => f.replace(/\.json$/, ''))
    .sort();

export const m4Recording = (name: string, set: M4Set = 'm4'): M4Recording => JSON.parse(readFileSync(new URL(`${name}.json`, dirOf(set)), 'utf8')) as M4Recording;

/** What one recorded build gives once composed: its size, or why it is refused. */
export interface M4Row {
  name: string;
  pair: string;
  usd: number;
  maxAccounts: number;
  version: 0 | 1;
  /** Jupiter's venues, in route order. */
  venues: string[];
  /** Accounts Jupiter's own instructions name (setup, swap, cleanup), programs included. */
  route: number | null;
  /** Account entries in Jupiter's swap instruction, repeats included (the API caps them at 64). */
  metas: number | null;
  /** The probe the pre-sign simulation runs. */
  probe: { accounts: number; bytes: number } | null;
  /** The transaction signed: the probe plus T's closes and sweep. */
  final: { accounts: number; bytes: number; byteLimit: number } | null;
  fits: boolean;
  /** Why it does not fit, or is refused (null when it fits). */
  reason: string | null;
}

type RawIx = { programId: string; accounts: { pubkey: string }[] };
/** Accounts Jupiter's raw answer names in its setup, swap and cleanup, programs included. */
const rawRouteAccounts = (body: Record<string, unknown>) => {
  const ixs = [...((body.setupInstructions as RawIx[]) ?? []), body.swapInstruction as RawIx, ...(body.cleanupInstruction ? [body.cleanupInstruction as RawIx] : [])];
  const keys = new Set<string>();
  for (const ix of ixs) {
    keys.add(ix.programId);
    for (const a of ix.accounts) keys.add(a.pubkey);
  }
  return keys.size;
};
/** Account entries in Jupiter's swap instruction, repeats included. */
const rawSwapMetas = (body: Record<string, unknown>) => (body.swapInstruction as RawIx).accounts.length;
/** The route accounts that are programs, read on mainnet (scripts/m4-programs.ts). */
const EXECUTABLE: ReadonlySet<string> = existsSync(new URL('executable.json', DIR))
  ? new Set((JSON.parse(readFileSync(new URL('executable.json', DIR), 'utf8')) as { executable: string[] }).executable)
  : new Set();
/** The first program among the swap's accounts that the preflight refuses (`unknownRouteProgram`, under T). */
export const unlistedProgram = (body: Record<string, unknown>): string | null => {
  const accounts = (body.swapInstruction as RawIx).accounts.map((a) => address(a.pubkey));
  return unknownRouteProgram(accounts, accounts.map((a) => EXECUTABLE.has(a)), true);
};

/**
 * The worst case for the entry's accounts: a buyer's first entry (Fade Swap's share account in the
 * tail) with the queued chain named (`nextChainId` set), so 17 accounts in `open_entry`.
 */
const worstEntry = (input: ComposeInput): ComposeInput => ({ ...input, programAddress: MAINNET_PROGRAM, nextChainId: input.activeChainId + 1n });

/** The live engine's options for the authority side of a recorded build. */
const optionsOf = (s: Awaited<ReturnType<typeof authorityScenario>>, buyer: Address, T: Address, body: Record<string, unknown>, tokenPrograms?: TokenPrograms) => ({
  leg: s.input.leg as 'usdcIn' | 'usdcOut',
  buyer,
  authority: T,
  inputMint: body.inputMint as Address,
  outputMint: body.outputMint as Address,
  amountIn: BigInt(body.inAmount as string),
  shownMinOut: readJupiterSwap(new Uint8Array(s.build.swap.data!))!.minOut,
  usdcMint: USDC,
  knownMints: KNOWN_MINTS,
  rent: MAINNET_RENT,
  ...(tokenPrograms?.size ? { tokenPrograms } : {}),
});

/**
 * The swap's Token-2022 mints among the recorded ones (fixtures/token2022/mints.json), as the live
 * engine reads them on chain: none for a legacy pair.
 */
const sidePrograms = (body: Record<string, unknown>): TokenPrograms => new Map([...RECORDED_TOKEN_PROGRAMS].filter(([m]) => m === body.inputMint || m === body.outputMint));

export const m4Composition = async (name: string, buyer: Address, T: Address, set: M4Set = 'm4') => {
  const body = recorded(`${set}/${name}`);
  const tokenPrograms = sidePrograms(body);
  const s = await authorityScenario(`${set}/${name}`, buyer, T, { probe: true, tokenPrograms });
  const input = worstEntry(s.input);
  const probe = await compose(input);
  const p = { input, plan: { odds: s.expected.odds } } as unknown as Parameters<typeof finalAuthorityComposition>[2];
  const final = await finalAuthorityComposition(s.build, optionsOf(s, buyer, T, body, tokenPrograms), p, { unitsConsumed: 300_000n, sweepLamports: 1n });
  return { s, body, input, probe, final };
};

export const measure = async (name: string, set: M4Set = 'm4'): Promise<M4Row> => {
  const rec = m4Recording(name, set);
  const [, inSym, outSym, usd, ma] = /^([a-z0-9]+)-([a-z0-9]+)-([0-9.]+)-ma(\d+)/.exec(name)!;
  const version = name.endsWith('-v0') ? 0 : 1;
  const row: M4Row = {
    name,
    pair: `${inSym.toUpperCase()} to ${outSym.toUpperCase()}`,
    usd: Number(usd),
    maxAccounts: Number(ma),
    version,
    venues: [],
    route: null,
    metas: null,
    probe: null,
    final: null,
    fits: false,
    reason: null,
  };
  if (rec.status !== 200) {
    row.reason = `Jupiter answered ${rec.status}: ${String(rec.body.error ?? rec.body.errorCode ?? 'no route').slice(0, 120)}`;
    return row;
  }
  row.venues = ((rec.body.routePlan as { swapInfo: { label: string } }[]) ?? []).map((r) => r.swapInfo.label);
  row.route = rawRouteAccounts(rec.body);
  row.metas = rawSwapMetas(rec.body);
  const buyer = (await generateKeyPairSigner()).address;
  const T = (await generateKeyPairSigner()).address;
  try {
    const { s, probe, final } = await m4Composition(name, buyer, T, set);
    row.probe = { accounts: probe.accounts, bytes: probe.bytes };
    const unlisted = unlistedProgram(rec.body);
    if (final.ok && unlisted) {
      row.final = { accounts: final.composed.accounts, bytes: final.composed.bytes, byteLimit: final.composed.byteLimit };
      row.reason = `the route invokes a program Fade Swap does not know (${unlisted})`;
    } else if (final.ok) {
      row.final = { accounts: final.composed.accounts, bytes: final.composed.bytes, byteLimit: final.composed.byteLimit };
      row.fits = true;
    } else {
      row.reason = final.detail;
      // its size, for the table, even when refused
      const c = await compose({ ...s.input, programAddress: MAINNET_PROGRAM, nextChainId: s.input.activeChainId + 1n });
      row.final = { accounts: c.accounts, bytes: c.bytes, byteLimit: c.byteLimit };
    }
  } catch (e) {
    // refused for its size alone, before the composer: the engine retries it lower (prepareWithinLimits)
    row.reason = isRouteTooLarge(e) ? `${ROUTE_TOO_LARGE_DETAIL} (${row.metas})` : e instanceof Error ? e.message : String(e);
  }
  return row;
};

/**
 * The no-USDC leg (docs/architecture.md §3, D-4): the main route X to Y under T, and beside it a
 * second route converting part of X to USDC into the buyer's own account, then the entry paid
 * from it. Both legs' final instructions (each with its own wrappers, closes and sweep, Fade's one
 * `open_entry` and the memo kept once) in one v1 message: an upper bound, since the two legs'
 * duplicate wrappers (T's funding, its sweep) would merge in a real composer.
 */
export const twoLegs = async (main: string, fee: string) => {
  const buyer = (await generateKeyPairSigner()).address;
  const T = (await generateKeyPairSigner()).address;
  const a = await m4Composition(main, buyer, T);
  const b = await m4Composition(fee, buyer, T);
  const ixsOf = (c: Awaited<ReturnType<typeof m4Composition>>) => {
    if (c.final.ok) return c.final.composed.instructions;
    return null;
  };
  const A = ixsOf(a);
  const B = ixsOf(b);
  // a leg that alone is over the limit is over it with the other too
  if (!A || !B) return { accounts: null, bytes: null, byteLimit: null, fits: false, reason: `a leg alone does not fit (${!A ? main : fee})` };
  const notEntryOrMemo = (i: Instruction) => !isOpenEntry(i, MAINNET_PROGRAM) && i.programAddress !== MEMO_PROGRAM;
  // leg A's body without its entry and memo, then leg B whole (USDC out: its entry after its swap)
  const instructions = [...A.filter(notEntryOrMemo), ...B];
  const accounts = accountsNamed(buyer, instructions);
  // over the format's 64, no message can even be compiled
  if (accounts > ACCOUNT_LIMIT) return { accounts, bytes: null, byteLimit: null, fits: false, reason: `${accounts} accounts, over ${FIT_ACCOUNTS}` };
  const message = pipe(
    createTransactionMessage({ version: 1 }) as TransactionMessage,
    (m) => setTransactionMessageFeePayer(buyer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: '4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM' as Blockhash, lastValidBlockHeight: 100n }, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const v1 = setTransactionMessageConfig({ computeUnitLimit: 600_000, loadedAccountsDataSizeLimit: LOADED_ACCOUNTS_DATA_LIMIT, priorityFeeLamports: 6_000n }, message as typeof message & { version: 1 });
  compileTransaction(v1);
  const bytes = getTransactionMessageSize(v1);
  const byteLimit = getTransactionMessageSizeLimit(v1);
  const fits = accounts <= FIT_ACCOUNTS && bytes <= byteLimit;
  return { accounts, bytes, byteLimit, fits, reason: fits ? null : accounts > FIT_ACCOUNTS ? `${accounts} accounts, over ${FIT_ACCOUNTS}` : `${bytes} bytes, over ${byteLimit}` };
};
