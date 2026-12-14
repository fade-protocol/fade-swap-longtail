// The names of the runtime's errors, as the RPC spells them, for the code shown behind a refused
// send's "Details" (live/send.ts). @solana/kit turns the RPC's `InstructionError` and transaction
// errors into numbered SolanaErrors, and a production build keeps only the number: these lists
// give the name back. Their order is @solana/errors' own (8.6.0, `instruction-error.ts` and
// `transaction-error.ts`, synced with the runtime's), each name's code its base plus its place;
// `rpcErrorNames.test.ts` holds every one to the constant kit exports for it.
import { isSolanaError, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM } from '@solana/kit';

/** SOLANA_ERROR__INSTRUCTION_ERROR__UNKNOWN; the first name is one above it. */
export const INSTRUCTION_ERROR_BASE = 4_615_000;
/** SOLANA_ERROR__TRANSACTION_ERROR__UNKNOWN; the first name is one above it. */
export const TRANSACTION_ERROR_BASE = 7_050_000;

export const INSTRUCTION_ERROR_NAMES: readonly string[] = [
  'GenericError',
  'InvalidArgument',
  'InvalidInstructionData',
  'InvalidAccountData',
  'AccountDataTooSmall',
  'InsufficientFunds',
  'IncorrectProgramId',
  'MissingRequiredSignature',
  'AccountAlreadyInitialized',
  'UninitializedAccount',
  'UnbalancedInstruction',
  'ModifiedProgramId',
  'ExternalAccountLamportSpend',
  'ExternalAccountDataModified',
  'ReadonlyLamportChange',
  'ReadonlyDataModified',
  'DuplicateAccountIndex',
  'ExecutableModified',
  'RentEpochModified',
  'NotEnoughAccountKeys',
  'AccountDataSizeChanged',
  'AccountNotExecutable',
  'AccountBorrowFailed',
  'AccountBorrowOutstanding',
  'DuplicateAccountOutOfSync',
  'Custom',
  'InvalidError',
  'ExecutableDataModified',
  'ExecutableLamportChange',
  'ExecutableAccountNotRentExempt',
  'UnsupportedProgramId',
  'CallDepth',
  'MissingAccount',
  'ReentrancyNotAllowed',
  'MaxSeedLengthExceeded',
  'InvalidSeeds',
  'InvalidRealloc',
  'ComputationalBudgetExceeded',
  'PrivilegeEscalation',
  'ProgramEnvironmentSetupFailure',
  'ProgramFailedToComplete',
  'ProgramFailedToCompile',
  'Immutable',
  'IncorrectAuthority',
  'BorshIoError',
  'AccountNotRentExempt',
  'InvalidAccountOwner',
  'ArithmeticOverflow',
  'UnsupportedSysvar',
  'IllegalOwner',
  'MaxAccountsDataAllocationsExceeded',
  'MaxAccountsExceeded',
  'MaxInstructionTraceLengthExceeded',
  'BuiltinProgramsMustConsumeComputeUnits',
];

export const TRANSACTION_ERROR_NAMES: readonly string[] = [
  'AccountInUse',
  'AccountLoadedTwice',
  'AccountNotFound',
  'ProgramAccountNotFound',
  'InsufficientFundsForFee',
  'InvalidAccountForFee',
  'AlreadyProcessed',
  'BlockhashNotFound',
  'CallChainTooDeep',
  'MissingSignatureForFee',
  'InvalidAccountIndex',
  'SignatureFailure',
  'InvalidProgramForExecution',
  'SanitizeFailure',
  'ClusterMaintenance',
  'AccountBorrowOutstanding',
  'WouldExceedMaxBlockCostLimit',
  'UnsupportedVersion',
  'InvalidWritableAccount',
  'WouldExceedMaxAccountCostLimit',
  'WouldExceedAccountDataBlockLimit',
  'TooManyAccountLocks',
  'AddressLookupTableNotFound',
  'InvalidAddressLookupTableOwner',
  'InvalidAddressLookupTableData',
  'InvalidAddressLookupTableIndex',
  'InvalidRentPayingAccount',
  'WouldExceedMaxVoteCostLimit',
  'WouldExceedAccountDataTotalLimit',
  'DuplicateInstruction',
  'InsufficientFundsForRent',
  'MaxLoadedAccountsDataSizeExceeded',
  'InvalidLoadedAccountsDataSizeLimit',
  'ResanitizationNeeded',
  'ProgramExecutionTemporarilyRestricted',
  'UnbalancedTransaction',
];

/** A name the RPC sent that kit did not know (its UNKNOWN errors), kept only as a plain identifier. */
const plainName = (v: unknown): string => (typeof v === 'string' && /^[A-Za-z][A-Za-z0-9]{0,47}$/.test(v) ? v : 'Unknown');

/**
 * A preflight's error, from the SolanaError kit gives as its cause: an instruction's (its index in
 * the message sent, and its custom code or its name) or the transaction's own (its name). Null for
 * anything else.
 */
export type RuntimeError = { index: number; custom: number | null; name: string } | { index: null; custom: null; name: string };

export const runtimeErrorOf = (cause: unknown): RuntimeError | null => {
  if (isSolanaError(cause, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM)) return { index: cause.context.index, custom: cause.context.code, name: 'Custom' };
  if (!isSolanaError(cause)) return null;
  const ctx = cause.context as { __code: number; index?: unknown; errorName?: unknown };
  const code = Number(ctx.__code);
  const i = code - INSTRUCTION_ERROR_BASE;
  if (i >= 0 && i <= INSTRUCTION_ERROR_NAMES.length) {
    const index = Number(ctx.index);
    if (!Number.isInteger(index) || index < 0) return null;
    return { index, custom: null, name: i === 0 ? plainName(ctx.errorName) : INSTRUCTION_ERROR_NAMES[i - 1]! };
  }
  const t = code - TRANSACTION_ERROR_BASE;
  if (t >= 0 && t <= TRANSACTION_ERROR_NAMES.length) return { index: null, custom: null, name: t === 0 ? plainName(ctx.errorName) : TRANSACTION_ERROR_NAMES[t - 1]! };
  return null;
};
