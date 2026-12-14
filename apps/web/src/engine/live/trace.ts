// The runtime's instruction trace (agave `MAX_INSTRUCTION_TRACE_LENGTH`, 64 in solana-transaction-context
// 3.1 and 4.x): every top-level instruction and every instruction a program calls (each CPI, at any
// depth) takes one entry; the 65th fails the transaction with `MaxInstructionTraceLengthExceeded`.
// A swap's own trace is its top-level instructions plus the CPIs the pre-sign simulation counted;
// Phantom adds Lighthouse assertions after the page has built it, each one more top-level entry
// (none of them calls another program: 0 inner instructions under Lighthouse on chain). In its full
// mode their number is the message's writable accounts plus one: true of the 8 Fade Swap swaps
// checked on mainnet on 13 December 2026 (trace.test.ts). A complex route costs twice: its CPIs,
// and its writable accounts that each bring one more assertion.
import { getCompiledTransactionMessageDecoder } from '@solana/kit';
import { LIGHTHOUSE_PROGRAM } from '../verify';

/** agave's `MAX_INSTRUCTION_TRACE_LENGTH`: no SIMD raises it. */
export const INSTRUCTION_TRACE_LIMIT = 64;
/** Head room over the prediction for a route whose state moves between the simulation and the send (one more CPI or two). */
export const TRACE_MARGIN = 2;

/** The assertions Phantom adds in its full mode for a message with `writable` writable accounts. */
export const lighthouseFor = (writable: number): number => writable + 1;

/**
 * The writable accounts of a compiled message, as the runtime locks them: its static keys less its
 * read-only signers and read-only non-signers, and the writable keys its lookup tables load (none
 * in v1). The fee payer counts, and so does the swap authority.
 */
export const writableCountOf = (messageBytes: Uint8Array): number => {
  const m = getCompiledTransactionMessageDecoder().decode(messageBytes) as {
    header: { numReadonlySignerAccounts: number; numReadonlyNonSignerAccounts: number };
    staticAccounts: readonly unknown[];
    addressTableLookups?: readonly { writableIndexes: readonly number[] }[];
  };
  const tables = (m.addressTableLookups ?? []).reduce((n, l) => n + l.writableIndexes.length, 0);
  return m.staticAccounts.length - m.header.numReadonlySignerAccounts - m.header.numReadonlyNonSignerAccounts + tables;
};

/** The instructions the simulation saw called inside the top-level ones (the RPC's `innerInstructions`, flattened at every depth). */
export const innerCountOf = (inner: readonly { instructions: readonly unknown[] }[] | null | undefined): number | null =>
  Array.isArray(inner) ? inner.reduce((n, i) => n + (Array.isArray(i?.instructions) ? i.instructions.length : 0), 0) : null;

/**
 * What a buyer's wallet was seen adding to the last swap it signed in this tab: whether Lighthouse
 * assertions were among its instructions, and how many it added beyond those `lighthouseFor`
 * predicts (beyond none, when it added no assertion). The page does not know which wallet signs (a
 * phone wallet answers through Mobile Wallet Adapter under one name), so it learns from what the
 * wallet did.
 */
export interface WalletSeen {
  readonly lighthouse: boolean;
  readonly excess: number;
}

/**
 * The instructions the wallet is predicted to add to a message with `writable` writable accounts:
 * Phantom's full mode (`lighthouseFor`) until this wallet was seen signing without any assertion
 * (Solflare, the Seeker wallet), then none; plus whatever it was last seen adding beyond that. A
 * wallet seen without assertions that adds them after all is caught after signing (`signedTrace`),
 * and seen again.
 */
export const walletAdds = (writable: number, seen?: WalletSeen | null): number => (seen && !seen.lighthouse ? 0 : lighthouseFor(writable)) + (seen?.excess ?? 0);

/** What the wallet added to `built` top-level instructions, from the instructions it `returned`, for a message with `writable` writable accounts. */
export const walletSeenOf = (o: { built: number; returned: readonly { programAddress: string }[]; writable: number }): WalletSeen => {
  const lighthouse = o.returned.some((i) => i.programAddress === LIGHTHOUSE_PROGRAM);
  const added = o.returned.length - o.built;
  return { lighthouse, excess: Math.max(0, added - (lighthouse ? lighthouseFor(o.writable) : 0)) };
};

/** Whether the wallet added any instruction at all: a trace it filled is the wallet's checks, one it did not is the route's own. */
export const walletAdded = (seen: WalletSeen): boolean => seen.lighthouse || seen.excess > 0;

/**
 * The trace the transaction the buyer signs would reach once his wallet adds its assertions, with
 * `TRACE_MARGIN`: its own top-level instructions, the CPIs the simulation of its probe counted (T's
 * closes, return and sweep, which the probe leaves out, call no program), and what the wallet is
 * predicted to add (`walletAdds`: Lighthouse's `lighthouseFor` its writable accounts, unless the
 * wallet was seen doing otherwise).
 */
export const predictedTrace = (o: { topLevel: number; inner: number; writable: number; wallet?: WalletSeen | null }): number =>
  o.topLevel + o.inner + walletAdds(o.writable, o.wallet) + TRACE_MARGIN;

/**
 * The trace of the bytes the wallet returned, before the swap authority signs them: every
 * instruction in them (the wallet's own, Lighthouse and any compute budget, among them; none of
 * those calls another program) plus the CPIs the simulation counted. No margin: over the limit, the
 * transaction would fail for certain.
 */
export const signedTrace = (o: { instructions: number; inner: number }): number => o.instructions + o.inner;

export const overTrace = (trace: number): boolean => trace > INSTRUCTION_TRACE_LIMIT;
