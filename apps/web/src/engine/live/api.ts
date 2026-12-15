// Fade Swap's Worker (`apps/api`, docs/architecture.md §2), as the browser calls it: the Jupiter
// proxy that holds the Jupiter key. Its route contract: `GET /v1/tokens/top`, `/v1/tokens/search`,
// `/v1/prices`, `/v1/quote` (Jupiter's `/swap/v1/quote`; every answer carries the kill switch and
// a sign token) and `/v1/build` (Jupiter's `/swap/v2/build`; `transactionVersion=1` returns no
// compute budget instruction and no lookup table). Sign tokens come in two stages, each bound to
// the pair, the amount, the slippage and the caller: a refresh quote issues a quote-stage token; a
// fresh quote taken with it and the `taker` issues a build-stage token bound to that taker; the
// build needs a build-stage token for its own taker. Every answer is read again here, strictly: the Worker is a
// second layer, the verifier decides what is signed.
import { AccountRole, address, getBase64Encoder, isAddress, type Address, type Instruction } from '@solana/kit';
import { extensionSummary, type ExtensionSummary } from '../token2022';
import { auditOf } from '../jupiterTokens';
import type { TokenAudit } from '../types';

export { extensionSummary };
import { MAX_INTERMEDIATES } from './jupiterCheck';

const TIMEOUT_MS = 8_000;

/** A Worker answer that is not a usable 200: its status and error code (`no_route`, `paused`, ...). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly retryAfterSecs: number | null = null,
  ) {
    super(`Fade Swap's API: HTTP ${status} ${code}`);
    this.name = 'ApiError';
  }
}

/**
 * A build refused for its size alone, by the Worker (`route_too_large`) or here: an instruction
 * listing more than 64 account entries. The engine asks again at its next, lower `maxAccounts`
 * (docs/architecture.md §3 "Size"), as for a composition with too many accounts or bytes.
 */
export const ROUTE_TOO_LARGE = 'route_too_large';
export const isRouteTooLarge = (e: unknown): boolean => e instanceof ApiError && e.code === ROUTE_TOO_LARGE;
/** The most account entries one of Jupiter's instructions may list (the Worker's cap too). */
export const INSTRUCTION_ACCOUNT_LIMIT = 64;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const bad = (why: string): never => {
  throw new ApiError(200, `bad_answer: ${why}`);
};
const u64 = (v: unknown, name: string): bigint =>
  typeof v === 'string' && /^(0|[1-9]\d{0,19})$/.test(v) && BigInt(v) < 1n << 64n ? BigInt(v) : bad(`${name} is not a u64`);
const addr = (v: unknown, name: string): Address => (typeof v === 'string' && isAddress(v) ? address(v) : bad(`${name} is not an address`));

const get = async (apiUrl: string, path: string, params: Record<string, string | number | bigint>): Promise<unknown> => {
  const qs = Object.entries(params)
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join('&');
  const res = await fetch(`${apiUrl}${path}?${qs}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // not JSON: treated as a failure below
  }
  if (!res.ok) {
    const code = isObj(body) && typeof body.error === 'string' ? body.error.slice(0, 40) : 'failed';
    const retry = Number(res.headers.get('retry-after'));
    throw new ApiError(res.status, code, Number.isFinite(retry) && retry > 0 ? retry : null);
  }
  return body;
};

// ---- tokens and prices ----

export interface ApiToken {
  id: string;
  name: string;
  symbol: string;
  icon: string | null;
  decimals: number;
  tokenProgram: string | null;
  usdPrice: number | null;
  liquidity: number | null;
  isVerified: boolean;
  tags: string[];
  isSus: boolean;
  /** Jupiter's audit as the Worker served it (display only); absent from an older Worker. */
  audit?: TokenAudit | null;
  /** A Token-2022 mint's extensions as the Worker read them on chain (display only); null or absent when not read. */
  extensions?: ExtensionSummary | null;
}

const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

const token = (v: unknown): ApiToken | null => {
  if (!isObj(v) || typeof v.id !== 'string' || !isAddress(v.id) || typeof v.symbol !== 'string') return null;
  if (typeof v.decimals !== 'number' || !Number.isInteger(v.decimals) || v.decimals < 0 || v.decimals > 18) return null;
  const audit = auditOf({ mintAuthorityDisabled: v.mintAuthorityDisabled, freezeAuthorityDisabled: v.freezeAuthorityDisabled, topHoldersPercentage: v.topHoldersPct }, v.holderCount);
  return {
    id: v.id,
    name: typeof v.name === 'string' ? v.name.slice(0, 64) : v.symbol,
    symbol: v.symbol.slice(0, 32),
    icon: typeof v.icon === 'string' && v.icon.startsWith('https://') ? v.icon : null,
    decimals: v.decimals,
    tokenProgram: typeof v.tokenProgram === 'string' && isAddress(v.tokenProgram) ? v.tokenProgram : null,
    usdPrice: finite(v.usdPrice),
    liquidity: finite(v.liquidity),
    isVerified: v.isVerified === true,
    tags: Array.isArray(v.tags) ? v.tags.filter((t): t is string => typeof t === 'string').slice(0, 16) : [],
    isSus: v.isSus === true,
    ...(audit ? { audit } : {}),
    ...(extensionSummary(v.extensions) ? { extensions: extensionSummary(v.extensions) } : {}),
  };
};

const tokenList = (body: unknown): ApiToken[] =>
  isObj(body) && Array.isArray(body.tokens) ? body.tokens.map(token).filter((t): t is ApiToken => t !== null) : bad('no token list');

export const fetchTopTokens = async (apiUrl: string, limit = 50) => tokenList(await get(apiUrl, '/v1/tokens/top', { category: 'toporganicscore', interval: '24h', limit }));

/** A name, a symbol, or a comma list of mints. */
export const fetchTokenSearch = async (apiUrl: string, query: string) => tokenList(await get(apiUrl, '/v1/tokens/search', { query }));

export const fetchPrices = async (apiUrl: string, mints: readonly string[]): Promise<Record<string, number>> => {
  const body = await get(apiUrl, '/v1/prices', { ids: [...new Set(mints)].slice(0, 50).join(',') });
  if (!isObj(body) || !isObj(body.prices)) return bad('no prices');
  const out: Record<string, number> = {};
  for (const [mint, p] of Object.entries(body.prices)) if (isObj(p) && finite(p.usdPrice) !== null) out[mint] = p.usdPrice as number;
  return out;
};

// ---- quote and build ----

export interface SwapAsk {
  inputMint: Address;
  outputMint: Address;
  amount: bigint;
  slippageBps: number;
  maxAccounts: number;
}

export interface ApiQuote {
  inAmount: bigint;
  outAmount: bigint;
  /** The minimum out at the quote's slippage. */
  otherAmountThreshold: bigint;
  priceImpactPct: number;
  /** Route labels, for display only. */
  labels: string[];
}

export type SignStage = 'quote' | 'build';

export type QuoteAnswer =
  | { paused: true }
  | { paused: false; quote: ApiQuote; signToken: string | null; signTokenStage: SignStage | null; signTokenExpiresAt: number | null };

/** The quote fields every quote and build answer carries, checked against what was asked. */
const quoteOf = (q: unknown, ask: SwapAsk): ApiQuote => {
  if (!isObj(q)) return bad('no quote');
  if (q.inputMint !== ask.inputMint || q.outputMint !== ask.outputMint) bad('the quote is for another pair');
  const inAmount = u64(q.inAmount, 'inAmount');
  if (inAmount !== ask.amount) bad('the quote is for another amount');
  if (q.slippageBps !== ask.slippageBps) bad('the quote is for another slippage');
  const outAmount = u64(q.outAmount, 'outAmount');
  const otherAmountThreshold = u64(q.otherAmountThreshold, 'otherAmountThreshold');
  if (otherAmountThreshold > outAmount) bad('the minimum out is above the out amount');
  const impact = Number(q.priceImpactPct);
  const labels = Array.isArray(q.routePlan)
    ? q.routePlan.map((s) => (isObj(s) && typeof s.label === 'string' ? s.label.slice(0, 32) : '')).filter((l) => l.length > 0)
    : [];
  return { inAmount, outAmount, otherAmountThreshold, priceImpactPct: Number.isFinite(impact) ? Math.abs(impact) * 100 : 0, labels };
};

const askParams = (ask: SwapAsk) => ({
  inputMint: ask.inputMint,
  outputMint: ask.outputMint,
  amount: ask.amount,
  slippageBps: ask.slippageBps,
  maxAccounts: ask.maxAccounts,
});

/**
 * A refresh quote, cached and shared by the Worker (a quote-stage token); with a quote-stage token
 * and the taker, the fresh quote taken right before a signature (a build-stage token for him).
 */
export const fetchQuote = async (apiUrl: string, ask: SwapAsk, sign?: { signToken: string; taker: Address }): Promise<QuoteAnswer> => {
  const body = await get(apiUrl, '/v1/quote', sign ? { ...askParams(ask), signToken: sign.signToken, taker: sign.taker } : askParams(ask));
  if (!isObj(body)) return bad('not an object');
  if (body.paused === true) return { paused: true };
  if (body.paused !== false) return bad('no kill switch');
  const token = typeof body.signToken === 'string' && body.signToken.length <= 512 ? body.signToken : null;
  const stage = body.signTokenStage === 'quote' || body.signTokenStage === 'build' ? body.signTokenStage : null;
  const expires = finite(body.signTokenExpiresAt);
  return {
    paused: false,
    quote: quoteOf(body.quote, ask),
    signToken: token && stage ? token : null,
    signTokenStage: token ? stage : null,
    signTokenExpiresAt: token && stage ? expires : null,
  };
};

export interface ApiBuild {
  quote: ApiQuote;
  transactionVersion: 0 | 1;
  setup: Instruction[];
  swap: Instruction;
  cleanup: Instruction[];
  /** Jupiter's compute budget instructions: never composed, read only for their unit price. */
  computeUnitPrice: bigint | null;
  /** v0 only: the lookup tables Jupiter's accounts may be read through. Their content is read from the chain. */
  lookupTables: Address[];
  /** Every mint the route plan's steps name, the two sides included. */
  routeMints: Address[];
}

const b64 = getBase64Encoder();

/** Set when an instruction lists more than Jupiter's account entries: refused for size only once every other check has passed. */
interface Oversize { over: boolean }

const instruction = (v: unknown, where: string, size: Oversize): Instruction => {
  if (!isObj(v) || !Array.isArray(v.accounts) || typeof v.data !== 'string') return bad(`${where} is not an instruction`);
  if (v.accounts.length > INSTRUCTION_ACCOUNT_LIMIT) size.over = true;
  if (v.data.length > 5_464 || !/^[A-Za-z0-9+/]*={0,2}$/.test(v.data)) return bad(`${where} is too large`);
  return {
    programAddress: addr(v.programId, `${where} program`),
    accounts: v.accounts.map((m, i) => {
      if (!isObj(m) || typeof m.isSigner !== 'boolean' || typeof m.isWritable !== 'boolean') return bad(`${where} account ${i}`);
      const role = m.isSigner ? (m.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : m.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY;
      return { address: addr(m.pubkey, `${where} account ${i}`), role };
    }),
    data: new Uint8Array(b64.encode(v.data)),
  };
};

const list = (v: unknown, where: string, size: Oversize): Instruction[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > 16) return bad(`${where} is not a short list`);
  return v.map((x, i) => instruction(x, `${where}[${i}]`, size));
};

const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';

/** The Worker's build answer, read strictly. Jupiter's `otherInstructions` and tips are refused, never dropped. */
export const parseBuild = (body: unknown, ask: SwapAsk & { transactionVersion: 0 | 1 }): ApiBuild => {
  if (!isObj(body) || body.paused !== false || !isObj(body.build)) return bad('no build');
  const b = body.build;
  if (b.transactionVersion !== ask.transactionVersion) bad('the build is in another transaction version');
  const size: Oversize = { over: false };
  const budget = list(b.computeBudgetInstructions, 'computeBudgetInstructions', size);
  if (budget.some((ix) => ix.programAddress !== COMPUTE_BUDGET)) bad('a compute budget instruction of another program');
  if (ask.transactionVersion === 1 && budget.length > 0) bad('a v1 build carries compute budget instructions');
  if (list(b.otherInstructions, 'otherInstructions', size).length > 0) bad('the build carries other instructions');
  let price = b.computeUnitPrice === undefined || b.computeUnitPrice === null ? null : u64(b.computeUnitPrice, 'computeUnitPrice');
  for (const ix of budget) {
    const d = ix.data ?? new Uint8Array();
    if (price === null && d.length === 9 && d[0] === 3) price = new DataView(d.buffer, d.byteOffset, 9).getBigUint64(1, true);
  }
  const tables = isObj(b.addressesByLookupTableAddress) ? Object.keys(b.addressesByLookupTableAddress) : [];
  if (ask.transactionVersion === 1 && tables.length > 0) bad('a v1 build carries lookup tables');
  if (tables.length > 8) bad('too many lookup tables');
  const steps = Array.isArray(b.routePlan) ? b.routePlan : [];
  const mints = [...new Set(steps.flatMap((st) => (isObj(st) ? [addr(st.inputMint, 'a route step mint'), addr(st.outputMint, 'a route step mint')] : bad('a route step'))))];
  if (!mints.includes(ask.inputMint) || !mints.includes(ask.outputMint)) bad('the route plan does not join the two sides');
  if (mints.length > 2 + MAX_INTERMEDIATES) bad('the route passes through too many tokens');
  const out: ApiBuild = {
    quote: quoteOf(b, ask),
    routeMints: mints,
    transactionVersion: ask.transactionVersion,
    setup: list(b.setupInstructions, 'setupInstructions', size),
    swap: instruction(b.swapInstruction, 'swapInstruction', size),
    cleanup: b.cleanupInstruction === null || b.cleanupInstruction === undefined ? [] : [instruction(b.cleanupInstruction, 'cleanupInstruction', size)],
    computeUnitPrice: price,
    lookupTables: tables.map((t) => addr(t, 'a lookup table')),
  };
  // Size is refused last: an answer refused for anything else stays unchecked, never retried as too large.
  if (size.over) throw new ApiError(200, ROUTE_TOO_LARGE);
  return out;
};

/** Jupiter's instructions for one swap, for `taker`, with the build-stage token of a fresh quote of the same swap for him. */
export const fetchBuild = async (
  apiUrl: string,
  ask: SwapAsk & { taker: Address; transactionVersion: 0 | 1; signToken: string; destinationTokenAccount?: Address },
): Promise<ApiBuild> =>
  parseBuild(
    await get(apiUrl, '/v1/build', {
      ...askParams(ask),
      taker: ask.taker,
      transactionVersion: ask.transactionVersion,
      signToken: ask.signToken,
      ...(ask.destinationTokenAccount ? { destinationTokenAccount: ask.destinationTokenAccount } : {}),
    }),
    ask,
  );
