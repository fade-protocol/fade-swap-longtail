// What the token lists say of a Token-2022 mint's extensions (docs/architecture.md §5 "Token-2022"),
// for display only: the picker shows why a token is refused before any quote, and the amount a
// scaled token shows. The browser reads every Token-2022 mint again from the chain at the quote and
// at the swap and decides on that (apps/web src/engine/token2022.ts, whose rule this mirrors); a
// summary missing here only means the picker lists the token and the quote decides.
//
// A transfer fee is summarised as the one in force at the epoch read with the mints (the Clock
// sysvar, in the same call), never the higher of its two settings, with the one scheduled for a
// later epoch; a fee of any rate is allowed, as the browser allows it (since 15 December 2026, the
// screen warns from 5 % instead of refusing: D17), but with the epoch unknown a non-zero fee is
// refused, which setting is in force cannot be told.
//
// One getMultipleAccounts of the listed Token-2022 mints not read within the token cache's life,
// through the RPC proxy's own upstream (never named in an answer or a log), counted against its caps
// as one read, with a short deadline; any failure leaves the summaries out, never the list.
import type { Env } from './config';
import { base58Encode } from './encode';
import { readRpcConfig } from './rpcConfig';
import type { BoundedCache } from './cache';

export const SPL_TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
/** The Worker's read of the mints: a token list is not held back longer than this for it. */
export const MINT_READ_DEADLINE_MS = 1_500;
/** The most accounts one read asks (getMultipleAccounts' own cap): the mints and the Clock. */
export const MAX_MINTS_READ = 100;
/** The Clock sysvar, read with the mints: its epoch decides which transfer fee is in force. */
export const CLOCK_SYSVAR = 'SysvarC1ock11111111111111111111111111111111';

const NAMES: Record<number, string> = {
  1: 'transferFeeConfig',
  2: 'transferFeeAmount',
  3: 'mintCloseAuthority',
  4: 'confidentialTransferMint',
  5: 'confidentialTransferAccount',
  6: 'defaultAccountState',
  7: 'immutableOwner',
  8: 'memoTransfer',
  9: 'nonTransferable',
  10: 'interestBearingConfig',
  11: 'cpiGuard',
  12: 'permanentDelegate',
  13: 'nonTransferableAccount',
  14: 'transferHook',
  15: 'transferHookAccount',
  16: 'confidentialTransferFeeConfig',
  17: 'confidentialTransferFeeAmount',
  18: 'metadataPointer',
  19: 'tokenMetadata',
  20: 'groupPointer',
  21: 'tokenGroup',
  22: 'groupMemberPointer',
  23: 'tokenGroupMember',
  24: 'confidentialMintBurn',
  25: 'scaledUiAmountConfig',
  26: 'pausableConfig',
  27: 'pausableAccount',
};
/** The mint extensions the browser's policy allows, each read further where its value matters. */
const ALLOWED = new Set([1, 3, 4, 6, 10, 12, 14, 16, 18, 19, 20, 21, 22, 23, 25, 26]);

export type MintRefusal = 'transferHook' | 'transferFee' | 'nonTransferable' | 'frozenByDefault' | 'paused' | 'unknownExtension';

export interface ExtensionSummary {
  names: string[];
  hookProgram: string | null;
  /** The transfer fee in force at the epoch read (the higher setting when the epoch is unknown), basis points. */
  transferFeeBps: number;
  /** The setting that takes over at a later epoch, while still ahead; null when none is. */
  transferFeeNextBps: number | null;
  paused: boolean;
  defaultFrozen: boolean;
  permanentDelegate: boolean;
  uiMultiplier: number;
  refusal: MintRefusal | null;
}

/** A Token-2022 mint's extensions, by type; null when the account is no Token-2022 mint or its list is broken. */
export const readExtensions = (owner: string, data: Uint8Array): Map<number, Uint8Array> | null => {
  if (owner !== TOKEN_2022_PROGRAM || data.length < 82 || data[45] !== 1) return null;
  const out = new Map<number, Uint8Array>();
  if (data.length === 82) return out;
  if (data.length < 166 || data[165] !== 1) return null;
  for (let i = 82; i < 165; i++) if (data[i] !== 0) return null;
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let at = 166;
  while (at + 4 <= data.length) {
    const type = v.getUint16(at, true);
    const length = v.getUint16(at + 2, true);
    if (type === 0) {
      for (let i = at; i < data.length; i++) if (data[i] !== 0) return null;
      return out;
    }
    if (at + 4 + length > data.length || out.has(type)) return null;
    out.set(type, data.subarray(at + 4, at + 4 + length));
    at += 4 + length;
  }
  for (let i = at; i < data.length; i++) if (data[i] !== 0) return null;
  return out;
};

const u16 = (b: Uint8Array, at: number) => b[at]! | (b[at + 1]! << 8);
const u64 = (b: Uint8Array, at: number) => new DataView(b.buffer, b.byteOffset + at, 8).getBigUint64(0, true);

/** The Clock's epoch (a u64 at offset 16), null when the account is not one. */
export const epochOfClock = (data: Uint8Array | null): bigint | null => (data && data.length >= 40 ? u64(data, 16) : null);

/** The summary of a Token-2022 mint, the browser's policy verdict included; null when it is no Token-2022 mint. */
export const summarize = (owner: string, data: Uint8Array, nowSeconds: number, epoch: bigint | null): ExtensionSummary | null => {
  const ext = readExtensions(owner, data);
  if (!ext) return null;
  let refusal: MintRefusal | null = null;
  const refuse = (r: MintRefusal) => (refusal ??= r);
  for (const t of ext.keys()) {
    if (t === 9) refuse('nonTransferable');
    else if (!ALLOWED.has(t)) refuse('unknownExtension');
  }
  const hook = ext.get(14);
  let hookProgram: string | null = null;
  if (hook) {
    if (hook.length !== 64) refuse('unknownExtension');
    else if (hook.subarray(32).some((b) => b !== 0)) {
      hookProgram = base58Encode(hook.subarray(32));
      refuse('transferHook');
    }
  }
  const fee = ext.get(1);
  let transferFeeBps = 0;
  let transferFeeNextBps: number | null = null;
  if (fee) {
    if (fee.length !== 108) refuse('unknownExtension');
    else {
      // older at 72 (epoch, max, bps), newer at 90: the newer is in force from its epoch on
      const older = u16(fee, 88);
      const newer = u16(fee, 106);
      if (epoch === null) {
        transferFeeBps = Math.max(older, newer);
        if (transferFeeBps !== 0) refuse('transferFee');
      } else {
        const newerInForce = epoch >= u64(fee, 90);
        transferFeeBps = newerInForce ? newer : older;
        if (!newerInForce) transferFeeNextBps = newer;
      }
    }
  }
  const state = ext.get(6);
  const defaultFrozen = !!state && state[0] === 2;
  if (state && (state.length !== 1 || state[0] !== 1)) refuse(state.length !== 1 ? 'unknownExtension' : 'frozenByDefault');
  const pause = ext.get(26);
  const paused = !!pause && pause.length === 33 && pause[32] !== 0;
  if (pause && pause.length !== 33) refuse('unknownExtension');
  else if (paused) refuse('paused');
  return {
    names: [...ext.keys()].map((t) => NAMES[t] ?? 'unknown'),
    hookProgram,
    transferFeeBps,
    transferFeeNextBps,
    paused,
    defaultFrozen,
    permanentDelegate: ext.has(12),
    uiMultiplier: multiplier(ext, nowSeconds),
    refusal,
  };
};

const SECONDS_PER_YEAR = 60 * 60 * 24 * 365.24;
const multiplier = (ext: Map<number, Uint8Array>, now: number): number => {
  const scaled = ext.get(25);
  if (scaled && scaled.length === 56) {
    const v = new DataView(scaled.buffer, scaled.byteOffset, 56);
    const k = now >= Number(v.getBigInt64(40, true)) ? v.getFloat64(48, true) : v.getFloat64(32, true);
    return Number.isFinite(k) && k > 0 ? k : 1;
  }
  const interest = ext.get(10);
  if (interest && interest.length === 52) {
    const v = new DataView(interest.buffer, interest.byteOffset, 52);
    const start = Number(v.getBigInt64(32, true));
    const last = Number(v.getBigInt64(42, true));
    const k = Math.exp((v.getInt16(40, true) * (last - start)) / SECONDS_PER_YEAR / 10_000) * Math.exp((v.getInt16(50, true) * Math.max(0, now - last)) / SECONDS_PER_YEAR / 10_000);
    return Number.isFinite(k) && k > 0 ? k : 1;
  }
  return 1;
};

const cacheKey = (mint: string) => `mint-extensions:${mint}`;
const failedKey = (mint: string) => `mint-extensions-failed:${mint}`;
/**
 * A read that failed (caps refused, upstream slow, failing or answering out of shape) is not asked
 * again for this long: while the upstream is down each list goes out at once, without summaries,
 * instead of waiting up to the deadline and spending a read of the shared budget every time.
 */
export const MINT_READ_FAILURE_TTL_MS = 30_000;

/** What reading the mints needs: the cache, the clock, the caps, the upstream call. */
export interface MintReadContext {
  env: Env;
  cache: BoundedCache<unknown>;
  nowMs: number;
  ttlMs: number;
  /** The RPC proxy's caps: one read taken, or refused (then nothing is read). */
  take: () => Promise<boolean>;
  fetcher?: typeof fetch;
}

/**
 * The summaries of `mints` (Token-2022 mints of a list): those kept within `ttlMs`, the others read
 * in one call. A mint that is no Token-2022 mint is kept as such (null) for the same time.
 */
export const mintSummaries = async (c: MintReadContext, mints: readonly string[]): Promise<Map<string, ExtensionSummary | null>> => {
  const out = new Map<string, ExtensionSummary | null>();
  const missing: string[] = [];
  for (const m of new Set(mints)) {
    const hit = c.cache.get(cacheKey(m), c.nowMs);
    if (hit !== undefined) out.set(m, hit as ExtensionSummary | null);
    else if (c.cache.get(failedKey(m), c.nowMs) === undefined) missing.push(m);
  }
  const ask = missing.slice(0, MAX_MINTS_READ - 1);
  if (!ask.length) return out;
  const failed = () => {
    for (const m of ask) c.cache.set(failedKey(m), true, 64, MINT_READ_FAILURE_TTL_MS, c.nowMs);
    return out;
  };
  let upstream: string | null;
  try {
    upstream = readRpcConfig(c.env).upstreamUrl;
  } catch {
    return out;
  }
  if (!upstream) return out;
  if (!(await c.take().catch(() => false))) return failed();
  try {
    const res = await (c.fetcher ?? fetch)(upstream, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getMultipleAccounts', params: [[...ask, CLOCK_SYSVAR], { encoding: 'base64', commitment: 'confirmed' }] }),
      signal: AbortSignal.timeout(MINT_READ_DEADLINE_MS),
    });
    if (!res.ok) return failed();
    const body = (await res.json()) as { result?: { value?: ({ owner?: unknown; data?: unknown } | null)[] } };
    const value = body.result?.value;
    if (!Array.isArray(value) || value.length !== ask.length + 1) return failed();
    const now = Math.floor(c.nowMs / 1000);
    const bytes = (a: { data?: unknown } | null | undefined) => (a && Array.isArray(a.data) && typeof a.data[0] === 'string' ? Uint8Array.from(atob(a.data[0]), (ch) => ch.charCodeAt(0)) : null);
    const epoch = epochOfClock(bytes(value[ask.length]));
    for (const [i, a] of value.slice(0, ask.length).entries()) {
      const m = ask[i]!;
      const data = bytes(a);
      const s = a && typeof a.owner === 'string' && data ? summarize(a.owner, data, now, epoch) : null;
      c.cache.set(cacheKey(m), s, 512, c.ttlMs, c.nowMs);
      out.set(m, s);
    }
  } catch {
    // the provider slow or failing: the list goes out without summaries, and is not asked again
    // for MINT_READ_FAILURE_TTL_MS
    return failed();
  }
  return out;
};

/** The list with each Token-2022 token's summary, when read; every other token as it was. */
export const withExtensions = async <T extends { id: string; tokenProgram: string | null }>(c: MintReadContext, tokens: readonly T[]): Promise<(T & { extensions?: ExtensionSummary })[]> => {
  const t22 = tokens.filter((t) => t.tokenProgram === TOKEN_2022_PROGRAM).map((t) => t.id);
  if (!t22.length) return [...tokens];
  const s = await mintSummaries(c, t22);
  return tokens.map((t) => {
    const e = t.tokenProgram === TOKEN_2022_PROGRAM ? s.get(t.id) : undefined;
    return e ? { ...t, extensions: e } : t;
  });
};
