// Token-2022 mints (docs/architecture.md §5 "Token-2022"): what Fade Swap reads of a mint, from the
// chain, and the rule that decides whether a swap may use it. Pure.
//
// A mint's program is its account's owner on chain, never a field of an answer: the legacy SPL Token
// program, or Token-2022. A Token-2022 mint carries extensions after its base (82 bytes, padded to
// 165, then one account-type byte, 1 for a mint, then type-length-value entries: u16 type, u16
// length, the value). Every extension a swap may meet is on an allow list, read value by value
// where it matters; any other type is refused (fail closed):
// - allowed: a transfer hook whose program is unset (no program runs on a transfer), a transfer fee
//   of any rate once the epoch that decides which setting is in force is known (phase 2, 14
//   December 2026: the fee is grossed up, pinned and harvested, docs/architecture.md §5; since 15
//   December 2026 no cap: above `HIGH_TRANSFER_FEE_BPS` the screen warns instead of refusing, D17),
//   a permanent delegate (the issuer's power over holders, not over the swap; the screen says so),
//   pausable while not paused, a default account state of "initialized", confidential
//   transfers (public balances still move normally) and their fee settings, a mint close authority,
//   metadata and its pointer, group and member pointers and their data, interest-bearing and scaled
//   UI amounts (display only: the swap moves raw amounts);
// - refused: a transfer hook with a program (it runs on every transfer and needs accounts of its
//   own), a transfer fee while the epoch is unknown (which setting is in force cannot be told), a
//   transfer fee above `cap` for a route's intermediate token (`MAX_ROUTE_TRANSFER_FEE_BPS`: the
//   buyer never picked it and the screen does not name it), non-transferable, paused, new accounts frozen by default,
//   confidential mint and burn, and every type not named here.
import { address, getAddressDecoder, isAddress, type Address } from '@solana/kit';

export const TOKEN_PROGRAM = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
export const TOKEN_2022_PROGRAM = address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');

/** A legacy SPL token account's size; a Token-2022 account without extensions has the same. */
export const TOKEN_ACCOUNT_SIZE = 165;
const MINT_SIZE = 82;
const ACCOUNT_TYPE_MINT = 1;

/** Token-2022's extension types, by their number in the program (spl-token-2022 `ExtensionType`). */
export const EXTENSION = {
  transferFeeConfig: 1,
  transferFeeAmount: 2,
  mintCloseAuthority: 3,
  confidentialTransferMint: 4,
  confidentialTransferAccount: 5,
  defaultAccountState: 6,
  immutableOwner: 7,
  memoTransfer: 8,
  nonTransferable: 9,
  interestBearingConfig: 10,
  cpiGuard: 11,
  permanentDelegate: 12,
  nonTransferableAccount: 13,
  transferHook: 14,
  transferHookAccount: 15,
  confidentialTransferFeeConfig: 16,
  confidentialTransferFeeAmount: 17,
  metadataPointer: 18,
  tokenMetadata: 19,
  groupPointer: 20,
  tokenGroup: 21,
  groupMemberPointer: 22,
  tokenGroupMember: 23,
  confidentialMintBurn: 24,
  scaledUiAmountConfig: 25,
  pausableConfig: 26,
  pausableAccount: 27,
} as const;
export type ExtensionName = keyof typeof EXTENSION;
const NAME_OF = new Map<number, ExtensionName>(Object.entries(EXTENSION).map(([k, v]) => [v, k as ExtensionName]));

/** Mint extensions a swap may meet, each read further below where its value matters. */
const ALLOWED: ReadonlySet<number> = new Set([
  EXTENSION.transferFeeConfig,
  EXTENSION.mintCloseAuthority,
  EXTENSION.confidentialTransferMint,
  EXTENSION.defaultAccountState,
  EXTENSION.interestBearingConfig,
  EXTENSION.permanentDelegate,
  EXTENSION.transferHook,
  EXTENSION.confidentialTransferFeeConfig,
  EXTENSION.metadataPointer,
  EXTENSION.tokenMetadata,
  EXTENSION.groupPointer,
  EXTENSION.tokenGroup,
  EXTENSION.groupMemberPointer,
  EXTENSION.tokenGroupMember,
  EXTENSION.scaledUiAmountConfig,
  EXTENSION.pausableConfig,
]);

export interface MintExtension {
  type: number;
  /** Null for a type this code does not know. */
  name: ExtensionName | null;
  value: Uint8Array;
}

/** A mint as read from the chain. */
export interface MintInfo {
  mint: Address;
  /** Its owner on chain: the legacy SPL Token program or Token-2022. */
  program: Address;
  decimals: number;
  /** Token-2022 only; empty for a legacy mint or a Token-2022 mint without extensions. */
  extensions: MintExtension[];
}

/**
 * A mint account, read: null when it is not a mint of either token program (another owner, a size
 * that is no mint's, an uninitialized mint, a broken extension list).
 */
export const parseMint = (mint: Address, owner: string, data: Uint8Array): MintInfo | null => {
  if (owner !== TOKEN_PROGRAM && owner !== TOKEN_2022_PROGRAM) return null;
  if (data.length < MINT_SIZE || data[45] !== 1) return null;
  const decimals = data[44];
  if (data.length === MINT_SIZE) return { mint, program: owner as Address, decimals, extensions: [] };
  // only Token-2022 mints carry more than the base, and only after its account-type byte
  if (owner !== TOKEN_2022_PROGRAM || data.length < TOKEN_ACCOUNT_SIZE + 1 || data[TOKEN_ACCOUNT_SIZE] !== ACCOUNT_TYPE_MINT) return null;
  for (let i = MINT_SIZE; i < TOKEN_ACCOUNT_SIZE; i++) if (data[i] !== 0) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const extensions: MintExtension[] = [];
  const seen = new Set<number>();
  let at = TOKEN_ACCOUNT_SIZE + 1;
  while (at + 4 <= data.length) {
    const type = view.getUint16(at, true);
    const length = view.getUint16(at + 2, true);
    // the rest of the account zeroed: the list ends (Token-2022 reads type 0 as uninitialized space)
    if (type === 0) {
      for (let i = at; i < data.length; i++) if (data[i] !== 0) return null;
      break;
    }
    if (at + 4 + length > data.length || seen.has(type)) return null;
    seen.add(type);
    extensions.push({ type, name: NAME_OF.get(type) ?? null, value: data.subarray(at + 4, at + 4 + length) });
    at += 4 + length;
  }
  if (at < data.length && at + 4 > data.length) for (let i = at; i < data.length; i++) if (data[i] !== 0) return null;
  return { mint, program: owner as Address, decimals, extensions };
};

/** Why a mint cannot be swapped here, the first reason found; null when it can. */
export type MintRefusal = 'transferHook' | 'transferFee' | 'nonTransferable' | 'frozenByDefault' | 'paused' | 'unknownExtension';

const ext = (m: Pick<MintInfo, 'extensions'>, name: ExtensionName) => m.extensions.find((e) => e.type === EXTENSION[name]) ?? null;
const zero = (b: Uint8Array) => b.every((x) => x === 0);

/** Transfer fee settings: authority (32), withdraw authority (32), withheld (8), then two of {epoch u64, maximum u64, bps u16}. */
const TRANSFER_FEE_CONFIG_SIZE = 108;
const OLDER_AT = 72;
const NEWER_AT = 90;

/** A transfer fee setting: basis points of the amount moved, rounded up, never above `max` base units. */
export interface TransferFee {
  bps: number;
  max: bigint;
}

/** One of a mint's two fee settings, with the epoch it takes effect from. */
export interface TransferFeeSetting extends TransferFee {
  epoch: bigint;
}

/**
 * From this transfer fee (in force or scheduled), basis points, a token picked by the buyer is
 * swapped with a prominent warning that the fee is the token's own, set by its issuer (founders, 15
 * December 2026; from 14 December to then, the cap above which such a token was refused).
 */
export const HIGH_TRANSFER_FEE_BPS = 500;
/** From this transfer fee, basis points, the screen adds a short line under the reward (founders' default, 14 December 2026). */
export const NOTED_TRANSFER_FEE_BPS = 100;
/**
 * The highest transfer fee, in force or scheduled, of a token a route passes through between the
 * two the buyer picked (an intermediate such as PYUSD): the screen names neither that token nor its
 * fee, so the 14 December 2026 cap stays for it (kept on 15 December 2026 when the cap on the
 * buyer's own tokens was lifted; the founders may lift it too).
 */
export const MAX_ROUTE_TRANSFER_FEE_BPS = 500;
/** Token-2022's highest fee rate (spl-token-2022 `MAX_FEE_BASIS_POINTS`): 100 %. */
export const MAX_FEE_BPS = 10_000;
/** The largest amount a token instruction carries (u64). */
export const U64_MAX = (1n << 64n) - 1n;

/**
 * The transfer fee settings, older and newer (spl-token-2022 `TransferFeeConfig`): null without the
 * extension, undefined when unreadable.
 */
export const transferFeeSettings = (m: Pick<MintInfo, 'extensions'>): { older: TransferFeeSetting; newer: TransferFeeSetting } | null | undefined => {
  const e = ext(m, 'transferFeeConfig');
  if (!e) return null;
  if (e.value.length !== TRANSFER_FEE_CONFIG_SIZE) return undefined;
  const v = new DataView(e.value.buffer, e.value.byteOffset, e.value.byteLength);
  const at = (o: number): TransferFeeSetting => ({ epoch: v.getBigUint64(o, true), max: v.getBigUint64(o + 8, true), bps: v.getUint16(o + 16, true) });
  return { older: at(OLDER_AT), newer: at(NEWER_AT) };
};

/** The transfer fee settings' basis points, older and newer (either may be the one in force), or null when unreadable. */
export const transferFeeBps = (m: MintInfo): { older: number; newer: number } | null => {
  const s = transferFeeSettings(m);
  if (s === undefined) return null;
  return s ? { older: s.older.bps, newer: s.newer.bps } : { older: 0, newer: 0 };
};

/**
 * The fee in force at `epoch` (spl-token-2022 `get_epoch_fee`: the newer setting from its epoch on,
 * the older before): 0 without the extension; null when unreadable.
 */
export const transferFeeAt = (m: Pick<MintInfo, 'extensions'>, epoch: bigint): TransferFee | null => {
  const s = transferFeeSettings(m);
  if (s === undefined) return null;
  if (s === null) return { bps: 0, max: 0n };
  const f = epoch >= s.newer.epoch ? s.newer : s.older;
  return { bps: f.bps, max: f.max };
};

/**
 * Whether no one can change the transfer fee any more: the config's authority (its first 32 bytes,
 * an optional key, all zero for none) is unset. False without the extension or when unreadable.
 */
export const transferFeeFixed = (m: Pick<MintInfo, 'extensions'>): boolean => {
  const e = ext(m, 'transferFeeConfig');
  return !!e && e.value.length === TRANSFER_FEE_CONFIG_SIZE && zero(e.value.subarray(0, 32));
};

/** The setting that takes over after `epoch` (the newer one, while its epoch is still ahead), with that epoch; null when none is scheduled or unreadable. */
export const transferFeeNext = (m: Pick<MintInfo, 'extensions'>, epoch: bigint): TransferFeeSetting | null => {
  const s = transferFeeSettings(m);
  return s && epoch < s.newer.epoch ? s.newer : null;
};

/**
 * A scheduled fee as the swap compares it with the quote's: its rate when it is above
 * `HIGH_TRANSFER_FEE_BPS` (the screen warns of it), else none. A setting scheduled above 5 % since
 * the quote shown, or changed, makes the screen quote again, so the warning is never missed.
 */
export const scheduledFeeKey = (m: Pick<MintInfo, 'extensions'> | null | undefined, epoch: bigint | null): string => {
  const next = m && epoch !== null ? transferFeeNext(m, epoch) : null;
  return next && next.bps > HIGH_TRANSFER_FEE_BPS ? `${next.bps}` : 'none';
};

/** The fee Token-2022 withholds on a transfer of `amount` (spl-token-2022 `calculate_fee`): ⌈amount · bps / 10,000⌉, at most `max`; 0 for no amount or no rate. */
export const feeOf = (amount: bigint, f: TransferFee): bigint => {
  if (amount === 0n || f.bps === 0) return 0n;
  const fee = (amount * BigInt(f.bps) + 9_999n) / 10_000n;
  return fee > f.max ? f.max : fee;
};

/** What arrives of a transfer of `gross`: the amount less its fee. */
export const netOf = (gross: bigint, f: TransferFee): bigint => gross - feeOf(gross, f);

/**
 * The least amount whose transfer delivers exactly `net` (`netOf(g) = net`). One always exists:
 * `netOf` never falls and rises by 0 or 1 a unit. Exact, so the swap authority's input account is
 * left with exactly nothing once the swap spends `net`: a Token-2022 account with a balance or a
 * withheld fee cannot be closed. At a rate of 100 % the fee is its cap on any amount from the cap
 * on, so the gross is the net plus the cap. The result may pass `U64_MAX`: the engine refuses such a
 * swap (`grossTooLarge`), no instruction can carry it.
 */
export const grossFor = (net: bigint, f: TransferFee): bigint => {
  if (net === 0n || f.bps === 0) return net;
  if (f.bps >= MAX_FEE_BPS) return net + f.max;
  let g = (net * 10_000n + BigInt(10_000 - f.bps) - 1n) / BigInt(10_000 - f.bps);
  if (g - net > f.max) g = net + f.max;
  while (netOf(g, f) > net) g--;
  while (netOf(g, f) < net) g++;
  while (g > 0n && netOf(g - 1n, f) === net) g--;
  return g;
};

/** Whether moving `net` takes more than one instruction can carry once its fee is added (a fee near 100 % on a large amount). */
export const grossTooLarge = (net: bigint, f: TransferFee | null): boolean => (f ? grossFor(net, f) : net) > U64_MAX;

/** The Clock sysvar: its epoch (u64 at offset 16) decides which transfer fee is in force. */
export const CLOCK_SYSVAR = address('SysvarC1ock11111111111111111111111111111111');
/** The epoch in the Clock sysvar's data; null when it is not the Clock's layout. */
export const epochOfClock = (data: Uint8Array | null | undefined): bigint | null =>
  data && data.length === 40 ? new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(16, true) : null;

/** Whether the mint has a permanent delegate: an authority its issuer set that can move or burn the token in any account. */
export const hasPermanentDelegate = (m: Pick<MintInfo, 'extensions'>): boolean => !!ext(m, 'permanentDelegate');

/** The transfer hook's program, null when unset; undefined when the extension is unreadable. */
export const transferHookProgram = (m: MintInfo): Address | null | undefined => {
  const e = ext(m, 'transferHook');
  if (!e) return null;
  if (e.value.length !== 64) return undefined;
  const program = e.value.subarray(32, 64);
  return zero(program) ? null : getAddressDecoder().decode(program);
};

/**
 * Why a mint cannot be swapped, at `epoch` (the Clock's, read with the mint). A transfer fee of any
 * rate is allowed (founders, 15 December 2026: the screen warns from `HIGH_TRANSFER_FEE_BPS`), but
 * with `cap` given (a route's intermediate token, `MAX_ROUTE_TRANSFER_FEE_BPS`), the fee in force
 * and the next one while its epoch is ahead are held to it. With the epoch unknown (null), a fee
 * setting other than 0 is refused: which one is in force cannot be told.
 */
export const mintPolicy = (m: MintInfo, epoch: bigint | null, cap: number | null = null): MintRefusal | null => {
  if (m.program === TOKEN_PROGRAM) return m.extensions.length === 0 ? null : 'unknownExtension';
  for (const e of m.extensions) {
    if (e.type === EXTENSION.nonTransferable) return 'nonTransferable';
    if (!ALLOWED.has(e.type)) return 'unknownExtension';
  }
  const hook = transferHookProgram(m);
  if (hook === undefined) return 'unknownExtension';
  if (hook !== null) return 'transferHook';
  const fee = transferFeeBps(m);
  if (fee === null) return 'unknownExtension';
  if (epoch === null) {
    if (fee.older !== 0 || fee.newer !== 0) return 'transferFee';
  } else if (cap !== null) {
    const now = transferFeeAt(m, epoch)!;
    const next = transferFeeNext(m, epoch);
    if (now.bps > cap || (next !== null && next.bps > cap)) return 'transferFee';
  }
  const state = ext(m, 'defaultAccountState');
  if (state) {
    if (state.value.length !== 1) return 'unknownExtension';
    // 1 initialized; 2 frozen (and 0 uninitialized, which no mint may set)
    if (state.value[0] !== 1) return 'frozenByDefault';
  }
  const pause = ext(m, 'pausableConfig');
  if (pause) {
    if (pause.value.length !== 33) return 'unknownExtension';
    if (pause.value[32] !== 0) return 'paused';
  }
  return null;
};

/**
 * The size of an associated token account of this mint, as Token-2022 sizes it: the base, its
 * account-type byte, `ImmutableOwner` (the associated token program always sets it) and the account
 * extensions the mint's own require (a transfer fee's withheld amount, a transfer hook's flag, a
 * pause's marker, non-transferable's marker). 165 for a legacy mint.
 */
export const tokenAccountSize = (m: Pick<MintInfo, 'program' | 'extensions'>): number => {
  if (m.program !== TOKEN_2022_PROGRAM) return TOKEN_ACCOUNT_SIZE;
  let size = TOKEN_ACCOUNT_SIZE + 1 + 4; // account type, ImmutableOwner (no data)
  for (const e of m.extensions) {
    if (e.type === EXTENSION.transferFeeConfig) size += 4 + 8;
    else if (e.type === EXTENSION.transferHook) size += 4 + 1;
    else if (e.type === EXTENSION.pausableConfig) size += 4;
    else if (e.type === EXTENSION.nonTransferable) size += 4;
  }
  return size;
};

const SECONDS_PER_YEAR = 60 * 60 * 24 * 365.24;

/**
 * What one raw unit is worth in the amount wallets show: the scaled UI amount's multiplier (its new
 * one once in force), or the interest-bearing rate compounded since the mint's start, as Token-2022's
 * own `amount_to_ui_amount` computes them; 1 otherwise or when unreadable. Display only: the swap,
 * its checks and its minimum move raw amounts.
 */
export const uiMultiplier = (m: Pick<MintInfo, 'extensions'>, nowSeconds: number): number => {
  const scaled = m.extensions.find((e) => e.type === EXTENSION.scaledUiAmountConfig);
  if (scaled && scaled.value.length === 56) {
    const v = new DataView(scaled.value.buffer, scaled.value.byteOffset, 56);
    const current = v.getFloat64(32, true);
    const at = Number(v.getBigInt64(40, true));
    const next = v.getFloat64(48, true);
    const k = nowSeconds >= at ? next : current;
    return Number.isFinite(k) && k > 0 ? k : 1;
  }
  const interest = m.extensions.find((e) => e.type === EXTENSION.interestBearingConfig);
  if (interest && interest.value.length === 52) {
    const v = new DataView(interest.value.buffer, interest.value.byteOffset, 52);
    const start = Number(v.getBigInt64(32, true));
    const preRate = v.getInt16(40, true);
    const lastUpdate = Number(v.getBigInt64(42, true));
    const rate = v.getInt16(50, true);
    const pre = Math.exp((preRate * (lastUpdate - start)) / SECONDS_PER_YEAR / 10_000);
    const post = Math.exp((rate * Math.max(0, nowSeconds - lastUpdate)) / SECONDS_PER_YEAR / 10_000);
    const k = pre * post;
    return Number.isFinite(k) && k > 0 ? k : 1;
  }
  return 1;
};

/**
 * What the Worker serves of a Token-2022 mint with the token list (display only: the picker's
 * reason and the amounts shown; the swap reads the mint again from the chain and decides on that).
 */
export interface ExtensionSummary {
  /** The extension names, unknown ones as `unknown`. */
  names: string[];
  /** The transfer hook's program, null when unset or absent. */
  hookProgram: string | null;
  /** The transfer fee in force when read, basis points (0 without a fee). */
  transferFeeBps: number;
  /** The fee setting that takes over at a later epoch, basis points, while it is still ahead; null when none is scheduled. */
  transferFeeNextBps: number | null;
  paused: boolean;
  defaultFrozen: boolean;
  permanentDelegate: boolean;
  /** The scaled or interest-bearing multiplier at the time read, 1 without one. */
  uiMultiplier: number;
  /** The mint policy's refusal, as the Worker read it. */
  refusal: MintRefusal | null;
}

/** The summary at `epoch` (the Clock's): the fee in force, never the higher of the two settings. */
export const summaryOf = (m: MintInfo, nowSeconds: number, epoch: bigint | null): ExtensionSummary => {
  const fee = transferFeeBps(m);
  const settings = transferFeeSettings(m);
  const hook = transferHookProgram(m);
  const state = ext(m, 'defaultAccountState');
  const pause = ext(m, 'pausableConfig');
  const now = epoch === null ? null : transferFeeAt(m, epoch);
  const next = epoch === null ? null : transferFeeNext(m, epoch);
  return {
    names: m.extensions.map((e) => e.name ?? 'unknown'),
    hookProgram: hook ?? null,
    // the epoch unknown: the higher setting, the most it may be
    transferFeeBps: now ? now.bps : fee ? Math.max(fee.older, fee.newer) : 0,
    transferFeeNextBps: settings && next && next.bps !== now?.bps ? next.bps : null,
    paused: !!pause && pause.value.length === 33 && pause.value[32] !== 0,
    defaultFrozen: !!state && state.value[0] === 2,
    permanentDelegate: !!ext(m, 'permanentDelegate'),
    uiMultiplier: uiMultiplier(m, nowSeconds),
    refusal: mintPolicy(m, epoch),
  };
};

/** A token program the swap may use for a mint, read on chain: its program, its decimals (a `TransferChecked`'s), its accounts' size. */
export interface MintProgram {
  program: Address;
  decimals: number;
  accountSize: number;
  /**
   * Its transfer fee in force at the epoch read with it; absent when the mint has no
   * `TransferFeeConfig` (a fee of 0 is kept, with bps 0). Only a mint with it is ever grossed up,
   * moved by `TransferCheckedWithFee` and harvested.
   */
  transferFee?: TransferFee;
}

/** The swap's Token-2022 mints, by mint, as read on chain; a mint absent from it is a legacy SPL Token mint. */
export type TokenPrograms = ReadonlyMap<Address, MintProgram>;

export const programOf = (programs: TokenPrograms | undefined, mint: Address): Address => programs?.get(mint)?.program ?? TOKEN_PROGRAM;

/** The transfer fee of `mint` in force, as read with the swap's mints; null for a mint without the extension. */
export const transferFeeOf = (programs: TokenPrograms | undefined, mint: Address): TransferFee | null => programs?.get(mint)?.transferFee ?? null;

/**
 * The swap's token programs, from the mints read at `epoch`: Token-2022 mints the policy allows only
 * (held to `cap` for a route's intermediates, as `mintPolicy`). A mint the policy refuses is left
 * out, so the verifier holds it to SPL Token and refuses its accounts and its move, whatever path
 * built the swap (the engine refuses it earlier, with its reason).
 */
export const tokenProgramsOf = (mints: readonly MintInfo[], epoch: bigint | null, cap: number | null = null): Map<Address, MintProgram> =>
  new Map(
    mints
      .filter((m) => m.program === TOKEN_2022_PROGRAM && mintPolicy(m, epoch, cap) === null)
      .map((m) => {
        const fee = transferFeeSettings(m) && epoch !== null ? transferFeeAt(m, epoch) : null;
        return [m.mint, { program: m.program, decimals: m.decimals, accountSize: tokenAccountSize(m), ...(fee ? { transferFee: fee } : {}) }];
      }),
  );

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const MINT_REFUSALS: readonly MintRefusal[] = ['transferHook', 'transferFee', 'nonTransferable', 'frozenByDefault', 'paused', 'unknownExtension'];

/** The Worker's extension summary, held to its shape; null when absent or malformed (the picker then decides on the program alone). */
export const extensionSummary = (v: unknown): ExtensionSummary | null => {
  if (!isRecord(v)) return null;
  const names = Array.isArray(v.names) ? v.names.filter((n): n is string => typeof n === 'string' && /^[A-Za-z0-9]{1,40}$/.test(n)).slice(0, 32) : null;
  const bps = v.transferFeeBps;
  const k = v.uiMultiplier;
  if (!names || typeof bps !== 'number' || !Number.isInteger(bps) || bps < 0 || bps > 10_000) return null;
  if (typeof k !== 'number' || !Number.isFinite(k) || k <= 0 || k > 1e6) return null;
  if (v.refusal !== null && !MINT_REFUSALS.includes(v.refusal as MintRefusal)) return null;
  // absent from an older Worker's answer: none scheduled
  const next = v.transferFeeNextBps;
  if (next !== undefined && next !== null && (typeof next !== 'number' || !Number.isInteger(next) || next < 0 || next > 10_000)) return null;
  return {
    names,
    hookProgram: typeof v.hookProgram === 'string' && isAddress(v.hookProgram) ? v.hookProgram : null,
    transferFeeBps: bps,
    transferFeeNextBps: typeof next === 'number' ? next : null,
    paused: v.paused === true,
    defaultFrozen: v.defaultFrozen === true,
    permanentDelegate: v.permanentDelegate === true,
    uiMultiplier: k,
    refusal: (v.refusal as MintRefusal | null) ?? null,
  };
};
