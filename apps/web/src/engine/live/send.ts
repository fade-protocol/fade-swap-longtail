// A swap's first send (docs/architecture.md §5, §8): the bytes the wallet signed first and the swap
// authority after, sent with the RPC's preflight on, as Phantom's recipe sends what the wallet
// returns ("submits the transaction Phantom returns with preflight enabled",
// docs.phantom.com/recipes/transactions/send-solana-v1-transaction.md). The RPC then runs the very
// bytes to send, both signatures verified, on the blockhash they carry (the wallet's, when it
// refreshed the one built), and forwards them only when they would land: a refusal forwarded
// nothing, so the swap reads as not sent, in the words of the pre-sign simulation's refusals, and
// its fee is not spent on a transaction that fails. The resends (`sendChecked`, fade/results.ts)
// send the same bytes again without it.
import {
  SOLANA_ERROR__JSON_RPC__INVALID_PARAMS,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_TRANSACTION_SIGNATURE_VERIFICATION_FAILURE,
  SOLANA_ERROR__TRANSACTION_ERROR__ALREADY_PROCESSED,
  SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND,
  SOLANA_ERROR__TRANSACTION_ERROR__INSUFFICIENT_FUNDS_FOR_FEE,
  SOLANA_ERROR__TRANSACTION_ERROR__INSUFFICIENT_FUNDS_FOR_RENT,
  SOLANA_ERROR__TRANSACTION_ERROR__SIGNATURE_FAILURE,
  getBase64Decoder,
  isSolanaError,
  type Address,
  type Base64EncodedWireTransaction,
  type Instruction,
  type Rpc,
  type SendTransactionApi,
} from '@solana/kit';
import { TOKEN_PROGRAM, isOpenEntry, parseOpenEntry } from '@swapback/fade';
import { ASSOCIATED_TOKEN_PROGRAM, COMPUTE_BUDGET_PROGRAM, MEMO_PROGRAM } from '../compose';
import { SwapRefused } from '../fade/results';
import { AUTHORITY_FAILED, NONCE_MOVED, NOT_ENOUGH_SOL, NOT_ENOUGH_SOL_TO_SWAP, NOT_ENOUGH_USDC, OFFLINE, PRICE_MOVED_WHILE_APPROVING, SEND_EXPIRED, TOO_MANY_STEPS, WOULD_FAIL, fadeErrorOf, fadeRefusal, solShortOf } from '../states';
import { LIGHTHOUSE_PROGRAM } from '../verify';
import { SYSTEM_PROGRAM } from './effects';
import { JUPITER_PROGRAM, TOKEN_2022 } from './jupiterCheck';
import { runtimeErrorOf, type RuntimeError } from './rpcErrorNames';

/**
 * A blockhash the RPC does not know yet (the wallet's own, refreshed from an RPC a slot or two
 * ahead of this one) is asked about once more after this pause: the preflight that refused it
 * forwarded nothing, so sending the same bytes again cannot make a second swap.
 */
export const BLOCKHASH_RETRY_MS = 1_000;
export const BLOCKHASH_RETRIES = 1;
/**
 * A node the preflight's health check finds behind (-32005) is asked once more after the same
 * pause, on a count of its own: a node just behind is the one most likely not to know the wallet's
 * blockhash yet, so that refusal keeps its own second ask. At most 1 + BLOCKHASH_RETRIES +
 * UNHEALTHY_RETRIES + INVALID_RETRIES first sends, every one before anything is forwarded.
 */
export const UNHEALTHY_RETRIES = 1;
/**
 * Bytes the RPC did not take as a transaction (-32602) are sent once more after the same pause, on
 * a count of their own: the RPC answers it before anything is forwarded, so a second send cannot
 * make a second swap, and a provider node that reads them otherwise (another version's decoder)
 * may be the only cause.
 */
export const INVALID_RETRIES = 1;

/**
 * Jupiter's own error codes that mean the route's output fell below the minimum the quote set
 * (Jupiter v6 IDL: 6001 `SlippageToleranceExceeded`): the price moved since the wallet signed.
 */
export const JUPITER_SLIPPAGE_CODES: ReadonlySet<number> = new Set([6001]);

/**
 * Lighthouse's own code for an assertion that no longer holds (its `LighthouseError`: 6001
 * `AssertionFailed`): the accounts moved from the state the wallet's preview saw. Its other codes
 * (bad instruction data, missing accounts, a failed deserialization) and the runtime's errors at a
 * Lighthouse instruction (compute exhausted, among them) say nothing of the price.
 */
export const LIGHTHOUSE_ASSERTION_CODES: ReadonlySet<number> = new Set([6001]);

/**
 * Why the first send forwarded nothing, as the code shown behind the error's "Details":
 * `send-would-fail` (the preflight's run of the bytes failed: the price moved past the minimum, a
 * Lighthouse assertion the wallet added no longer holds, Fade refused the entry, the wallet lacks
 * the SOL), `send-blockhash-not-found` (the RPC does not know the blockhash the bytes carry, asked
 * twice), `send-signature-invalid` (a signature did not verify: never expected, both are checked;
 * -32003 before Agave 3.1, the preflight's `SignatureFailure` since), `send-node-unhealthy` (the
 * preflight's health check found the node behind, asked twice), `send-invalid-transaction` (the RPC
 * could not read the bytes as a transaction it takes, -32602: answered before anything is
 * forwarded, asked twice; the verifier's own limits make it unexpected). A `send-would-fail` names after it,
 * in brackets, the program of the failing instruction and its error (`send-would-fail (jupiter
 * 6001)`), and a `send-invalid-transaction` the RPC's message, cleaned (`sanitized`).
 */
export type SendCode = 'send-would-fail' | 'send-blockhash-not-found' | 'send-signature-invalid' | 'send-node-unhealthy' | 'send-invalid-transaction';

/**
 * The program of the instruction a preflight failure points at, in the message the wallet returned
 * (its own instructions counted), as named behind "Details": never an address. `tx-level`: an error
 * of the transaction as a whole (its fee, its loaded data, its accounts), no instruction's.
 */
export type FailedAt = 'jupiter' | 'lighthouse' | 'compute-budget' | 'token' | 'system' | 'ata' | 'memo' | 'fade' | 'other' | 'tx-level';

/** Where a preflight refusal failed and with what: a custom code's number, or the runtime's name for the error. */
export interface SendFailure {
  at: FailedAt;
  /** The failing instruction's index in the message returned; null at the transaction's level. */
  index: number | null;
  /** The program's own code, when the error is a custom one. */
  custom: number | null;
  /** What "Details" shows after the program: the custom code's number, or the error's name. */
  error: string;
}

export type FirstSend =
  | { sent: true }
  | {
      sent: false;
      code: SendCode;
      fadeError: number | null;
      solShort: boolean;
      /** A `send-would-fail`'s failing instruction and error, when the RPC said. */
      failure?: SendFailure | null;
      /** A `send-invalid-transaction`'s server message, reduced to words and numbers. */
      note?: string | null;
      /** A code below Fade's own, raised by a program Fade's instruction or the swap calls, that has its words (`lowCodeOf`). */
      low?: LowCode | null;
      /** The failure is Jupiter's slippage check or a Lighthouse assertion, raised by that program itself (`priceMoved`). */
      moved?: boolean;
    };

/**
 * Codes below 6000 that have their own words: `entry-in-use`, the System program's 0
 * (`AccountAlreadyInUse`) creating Fade's entry account inside Fade's instruction, which another
 * entry at the same nonce opened first; `usdc-short-at-fade`, the token program's 1
 * (`InsufficientFunds`) inside Fade's instruction, paying the entry's cost from the buyer's USDC;
 * `token-short`, the token program's 1 at a token instruction of the message, the buyer funding the
 * swap authority with his input.
 */
export type LowCode = 'entry-in-use' | 'usdc-short-at-fade' | 'token-short';

const SYSTEM_IN_USE_LOG = `Program ${SYSTEM_PROGRAM} failed: custom program error: 0x0`;
const TOKEN_SHORT_LOGS = [TOKEN_PROGRAM, TOKEN_2022].map((t) => `Program ${t} failed: custom program error: 0x1`);

/** The low code a preflight failure carries, read from where it failed and the program logs that say who raised it; null otherwise. */
export const lowCodeOf = (f: SendFailure | null, logs: readonly string[] | null | undefined, instructions: readonly Instruction[], program: string): LowCode | null => {
  if (!f || f.index === null || f.custom === null) return null;
  const lines = logs ?? [];
  if (f.at === 'fade' && f.custom === 0 && lines.includes(SYSTEM_IN_USE_LOG)) {
    const open = instructions[f.index];
    if (!open || !isOpenEntry(open, program as Address)) return null;
    const entry = parseOpenEntry(open).declared.entry;
    return lines.some((l) => l.includes('already in use') && l.includes(entry)) ? 'entry-in-use' : null;
  }
  if (f.custom === 1 && lines.some((l) => TOKEN_SHORT_LOGS.includes(l))) {
    if (f.at === 'fade') return 'usdc-short-at-fade';
    if (f.at === 'token') return 'token-short';
  }
  return null;
};

/** The program an instruction of the message returned belongs to, as "Details" names it. */
export const programKind = (programAddress: string | undefined, program: string): Exclude<FailedAt, 'tx-level'> => {
  switch (programAddress) {
    case undefined:
      return 'other';
    case program:
      return 'fade';
    case JUPITER_PROGRAM:
      return 'jupiter';
    case LIGHTHOUSE_PROGRAM:
      return 'lighthouse';
    case COMPUTE_BUDGET_PROGRAM:
      return 'compute-budget';
    case TOKEN_PROGRAM:
    case TOKEN_2022:
      return 'token';
    case SYSTEM_PROGRAM:
      return 'system';
    case ASSOCIATED_TOKEN_PROGRAM:
      return 'ata';
    case MEMO_PROGRAM:
      return 'memo';
    default:
      return 'other';
  }
};

/** A preflight's error, placed: the program of the instruction it points at, and its code or name. */
export const failureOf = (e: RuntimeError, instructions: readonly { programAddress: string }[], program: string): SendFailure =>
  e.index === null
    ? { at: 'tx-level', index: null, custom: null, error: e.name }
    : { at: programKind(instructions[e.index]?.programAddress, program), index: e.index, custom: e.custom, error: e.custom !== null ? String(e.custom) : e.name };

const BASE58_RUN = /[1-9A-HJ-NP-Za-km-z]{32,}/g;
const URL_RUN = /[a-z][a-z0-9+.-]*:\/\/\S+/gi;

/**
 * A server message or a log line with nothing in it that names a wallet, a transaction or a host:
 * URLs and every base58 run of 32 characters or more (an address, a signature, a blockhash) taken
 * out, known programs first named by their kind. Kept to `max` characters.
 */
export const sanitized = (text: string, program: string | null = null, max = 160): string => {
  let out = text.replace(URL_RUN, '<url>');
  out = out.replace(BASE58_RUN, (run) => {
    const kind = programKind(run, program ?? '');
    return kind === 'other' ? '<address>' : kind;
  });
  out = out.replace(/[^\x20-\x7e]/g, ' ').replace(/\s+/g, ' ').trim();
  return out.length > max ? `${out.slice(0, max - 3)}...` : out;
};

/** How many of the preflight's last log lines a refused send writes to the console. */
export const LOG_TAIL_LINES = 12;

/** Log lines whose payload is a program's own bytes, base64 (an event an AMM emits, a return value): they can encode account addresses. */
const PAYLOAD_LINE = /^(Program (?:data|return):).*$/;

/**
 * The preflight's last log lines, sanitized: what the console shows of a refused first send. A
 * `Program data:` or `Program return:` line keeps its prefix only (`<data>` for its payload): base64
 * escapes the base58 filter, and an event can name the buyer's accounts.
 */
export const logTail = (logs: readonly string[] | null | undefined, program: string): string[] =>
  (logs ?? []).slice(-LOG_TAIL_LINES).map((l) => sanitized(l.trimStart().replace(PAYLOAD_LINE, '$1 <data>'), program, 200));

/** A failure as "Details" shows it after the code, e.g. `jupiter 6001` or `tx-level MaxLoadedAccountsDataSizeExceeded`. */
export const failureText = (f: SendFailure): string => `${f.at} ${f.error}`;

/** The RPC's transaction error, in the RPC's own shape (engine/states.ts reads that). */
const rpcErrorOf = (cause: unknown, e: RuntimeError | null): unknown => {
  if (isSolanaError(cause, SOLANA_ERROR__TRANSACTION_ERROR__INSUFFICIENT_FUNDS_FOR_FEE)) return 'InsufficientFundsForFee';
  if (isSolanaError(cause, SOLANA_ERROR__TRANSACTION_ERROR__INSUFFICIENT_FUNDS_FOR_RENT)) return { InsufficientFundsForRent: { account_index: cause.context.accountIndex } };
  if (e && e.index !== null && e.custom !== null) return { InstructionError: [e.index, { Custom: e.custom }] };
  return null;
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Sends the swap's bytes the first time, preflight on, at `confirmed`. `instructions` are the
 * message's own, the wallet's among them: where a failure's index points. Forwarded (or already
 * processed: the same bytes landed): `sent`. Refused by the preflight or the signature check:
 * not sent, and why. Any other failure is thrown as it came: the proxy's busy or kill switch
 * answer forwarded nothing, but the send may have reached the network otherwise.
 */
export const sendFirst = async (
  rpc: Rpc<SendTransactionApi>,
  signed: Uint8Array,
  o: { instructions: readonly Instruction[]; program: string },
  wait: (ms: number) => Promise<void> = sleep,
): Promise<FirstSend> => {
  const wire = getBase64Decoder().decode(signed) as Base64EncodedWireTransaction;
  let unhealthyTries = 0;
  let blockhashTries = 0;
  let invalidTries = 0;
  for (;;) {
    try {
      await rpc.sendTransaction(wire, { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed' }).send();
      return { sent: true };
    } catch (e) {
      if (isSolanaError(e, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_TRANSACTION_SIGNATURE_VERIFICATION_FAILURE)) return { sent: false, code: 'send-signature-invalid', fadeError: null, solShort: false };
      // bytes the RPC does not take as a transaction (too large, not decodable): refused as it reads them
      if (isSolanaError(e, SOLANA_ERROR__JSON_RPC__INVALID_PARAMS)) {
        if (invalidTries++ < INVALID_RETRIES) {
          await wait(BLOCKHASH_RETRY_MS);
          continue;
        }
        const server = (e.context as { __serverMessage?: unknown }).__serverMessage;
        return { sent: false, code: 'send-invalid-transaction', fadeError: null, solShort: false, note: typeof server === 'string' && server ? sanitized(server) : null };
      }
      // the node behind the cluster, or its health unknown: Agave answers it from the preflight's
      // health check, before anything is forwarded; asked once more a second later
      if (isSolanaError(e, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY)) {
        if (unhealthyTries++ < UNHEALTHY_RETRIES) {
          await wait(BLOCKHASH_RETRY_MS);
          continue;
        }
        return { sent: false, code: 'send-node-unhealthy', fadeError: null, solShort: false };
      }
      if (!isSolanaError(e, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE)) throw e;
      const cause = (e as { cause?: unknown }).cause;
      if (isSolanaError(cause, SOLANA_ERROR__TRANSACTION_ERROR__ALREADY_PROCESSED)) return { sent: true };
      // Agave 3.1 and later verify the signatures inside the preflight's simulation: -32002 then
      if (isSolanaError(cause, SOLANA_ERROR__TRANSACTION_ERROR__SIGNATURE_FAILURE)) return { sent: false, code: 'send-signature-invalid', fadeError: null, solShort: false };
      if (isSolanaError(cause, SOLANA_ERROR__TRANSACTION_ERROR__BLOCKHASH_NOT_FOUND)) {
        if (blockhashTries++ < BLOCKHASH_RETRIES) {
          await wait(BLOCKHASH_RETRY_MS);
          continue;
        }
        return { sent: false, code: 'send-blockhash-not-found', fadeError: null, solShort: false };
      }
      const runtime = runtimeErrorOf(cause);
      const err = rpcErrorOf(cause, runtime);
      const failure = runtime ? failureOf(runtime, o.instructions, o.program) : null;
      // what the preflight logged last, for whoever opens the console: programs by kind, no address
      console.warn(`Fade Swap: the first send was refused by the preflight (${failure ? failureText(failure) : 'no error given'}), nothing was sent. Its last log lines:\n${logTail(e.context.logs, o.program).join('\n')}`);
      const solShort = solShortOf(err, e.context.logs);
      return {
        sent: false,
        code: 'send-would-fail',
        fadeError: fadeErrorOf(err, o.instructions, o.program),
        solShort,
        failure,
        low: solShort ? null : lowCodeOf(failure, e.context.logs, o.instructions, o.program),
        moved: failure ? priceMoved(failure, e.context.logs) : false,
      };
    }
  }
};

const FAILED_LINE = /^Program \S+ failed: /;

/**
 * A preflight failure that says the market moved while the wallet held the swap: Jupiter's slippage
 * check (`JUPITER_SLIPPAGE_CODES`), or an assertion the wallet added that no longer holds
 * (`LIGHTHOUSE_ASSERTION_CODES`: Lighthouse holds the accounts to the state its preview saw). The
 * runtime reports a code raised by a program an instruction calls at that instruction's index, so
 * the code counts only when the first program the logs show failing is the instruction's own (an
 * AMM inside Jupiter's route raising its own 6001 fails first, and is not Jupiter's slippage
 * check). No such line in the logs: not read as the price.
 */
export const priceMoved = (f: SendFailure, logs: readonly string[] | null | undefined): boolean => {
  if (f.custom === null) return false;
  const codes = f.at === 'jupiter' ? JUPITER_SLIPPAGE_CODES : f.at === 'lighthouse' ? LIGHTHOUSE_ASSERTION_CODES : null;
  if (!codes?.has(f.custom)) return false;
  const first = (logs ?? []).find((l) => FAILED_LINE.test(l));
  const own = f.at === 'jupiter' ? JUPITER_PROGRAM : LIGHTHOUSE_PROGRAM;
  return first === `Program ${own} failed: custom program error: 0x${f.custom.toString(16)}`;
};

/**
 * A preflight that ran out of instruction trace (the runtime's `MaxInstructionTraceLengthExceeded`,
 * at whichever instruction made the 65th entry: usually one of the Lighthouse assertions the wallet
 * put last): the route too long once the wallet's checks were added (live/trace.ts).
 */
export const traceFull = (r: Extract<FirstSend, { sent: false }>): boolean => r.code === 'send-would-fail' && r.failure?.error === 'MaxInstructionTraceLengthExceeded';

/**
 * A first send that forwarded nothing, as the screen shows it: nothing was sent, why, and its code
 * behind "Details". A send refused for its trace (`traceFull`) reads as `traceMessage`: the engine
 * picks it from what the wallet added and whether a simpler route is left (live/engine.ts
 * `traceOverMessage`); by default the route's own length, which blames no wallet and promises nothing.
 */
export const sendRefusal = (r: Extract<FirstSend, { sent: false }>, solIn: boolean, usdcIn = false, traceMessage: string = TOO_MANY_STEPS): SwapRefused => {
  const message =
    r.code === 'send-signature-invalid'
      ? AUTHORITY_FAILED
      : r.code === 'send-blockhash-not-found'
        ? SEND_EXPIRED
        : r.code === 'send-node-unhealthy'
          ? OFFLINE
          : traceFull(r)
            ? traceMessage
            : r.solShort
              ? solIn
                ? NOT_ENOUGH_SOL_TO_SWAP
                : NOT_ENOUGH_SOL
              : r.fadeError !== null
                ? fadeRefusal(r.fadeError)
                : r.moved
                  ? PRICE_MOVED_WHILE_APPROVING
                  : r.low === 'entry-in-use'
                    ? NONCE_MOVED
                    : r.low === 'usdc-short-at-fade' || (r.low === 'token-short' && usdcIn)
                      ? NOT_ENOUGH_USDC
                      : r.low === 'token-short' && solIn
                        ? NOT_ENOUGH_SOL_TO_SWAP
                        : WOULD_FAIL;
  const more = r.failure ? failureText(r.failure) : r.note;
  return new SwapRefused(message, 'refused', null, null, more ? `${r.code} (${more})` : r.code);
};
