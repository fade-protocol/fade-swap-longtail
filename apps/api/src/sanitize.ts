// Jupiter's answers, checked and reshaped before they leave the Worker. Only named fields pass;
// an answer that does not match its request, or a build that names a program outside the
// allowlist or a signer other than the taker, is refused, never repaired. This is a second layer:
// the browser's verifier (docs/architecture.md §5) stays the check that decides what is signed.
import { isAddress, base58Encode } from './encode';

export class UpstreamRefused extends Error {}
/**
 * A build refused for its size alone: an instruction listing more than 64 account entries, or more
 * accounts than a transaction holds. The browser asks again at its next, lower `maxAccounts`
 * (docs/architecture.md §3 "Size"); the cap itself is not raised.
 */
export class UpstreamTooLarge extends UpstreamRefused {}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const refuse = (why: string): never => {
  throw new UpstreamRefused(why);
};

const intString = (v: unknown, name: string): string =>
  typeof v === 'string' && /^(0|[1-9]\d{0,19})$/.test(v) && BigInt(v) <= 18_446_744_073_709_551_615n ? v : refuse(`${name} is not a u64`);
const decimalString = (v: unknown, name: string): string =>
  typeof v === 'string' && v.length <= 40 && Number.isFinite(Number(v)) ? v : refuse(`${name} is not a number`);
const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const text = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);
const httpsUrl = (v: unknown): string | null => {
  const s = text(v, 512);
  if (!s) return null;
  try {
    return new URL(s).protocol === 'https:' ? s : null;
  } catch {
    return null;
  }
};

// ---- tokens ----

export interface TokenOut {
  id: string;
  name: string;
  symbol: string;
  icon: string | null;
  decimals: number;
  tokenProgram: string | null;
  usdPrice: number | null;
  liquidity: number | null;
  mcap: number | null;
  isVerified: boolean;
  tags: string[];
  organicScore: number | null;
  organicScoreLabel: string | null;
  isSus: boolean;
  /** Jupiter's audit, for display only (the swap screen's risk sheet): null when Jupiter does not say. */
  mintAuthorityDisabled: boolean | null;
  freezeAuthorityDisabled: boolean | null;
  /** The share of the supply its largest holders hold, percent. */
  topHoldersPct: number | null;
  holderCount: number | null;
}

const percent = (v: unknown): number | null => {
  const n = finite(v);
  return n !== null && n >= 0 && n <= 100 ? n : null;
};
const count = (v: unknown): number | null => {
  const n = finite(v);
  return n !== null && n >= 0 && Number.isInteger(n) ? n : null;
};

/** Whether Jupiter's audit reads the authorities: it holds one of the two flags or the top holders' share. */
const authorityRead = (audit: unknown): boolean =>
  isObj(audit) && (audit.mintAuthorityDisabled !== undefined || audit.freezeAuthorityDisabled !== undefined || typeof audit.topHoldersPercentage === 'number');

const token = (raw: unknown): TokenOut | null => {
  if (!isObj(raw) || !isAddress(raw.id)) return null;
  const symbol = text(raw.symbol, 32);
  const decimals = raw.decimals;
  if (!symbol || typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 255) return null;
  const tags = Array.isArray(raw.tags) ? raw.tags.filter((t): t is string => typeof t === 'string' && t.length <= 32).slice(0, 16) : [];
  return {
    id: raw.id,
    name: text(raw.name, 64) ?? symbol,
    symbol,
    icon: httpsUrl(raw.icon),
    decimals,
    tokenProgram: isAddress(raw.tokenProgram) ? raw.tokenProgram : null,
    usdPrice: finite(raw.usdPrice),
    liquidity: finite(raw.liquidity),
    mcap: finite(raw.mcap),
    isVerified: raw.isVerified === true,
    tags,
    organicScore: finite(raw.organicScore),
    organicScoreLabel: text(raw.organicScoreLabel, 16),
    isSus: isObj(raw.audit) && raw.audit.isSus === true,
    // Jupiter sets these two only when true (its USDC carries neither, its wrapped SOL both): with an
    // audit it computed, an absent one is false; with none, or one that says nothing of holders or
    // authorities (only `isSus`, say), unknown
    mintAuthorityDisabled: authorityRead(raw.audit) ? (raw.audit as Record<string, unknown>).mintAuthorityDisabled === true : null,
    freezeAuthorityDisabled: authorityRead(raw.audit) ? (raw.audit as Record<string, unknown>).freezeAuthorityDisabled === true : null,
    topHoldersPct: isObj(raw.audit) ? percent(raw.audit.topHoldersPercentage) : null,
    holderCount: count(raw.holderCount),
  };
};

export const tokens = (body: unknown): TokenOut[] => {
  if (!Array.isArray(body)) refuse('the token list is not an array');
  return (body as unknown[]).slice(0, 200).map(token).filter((t): t is TokenOut => t !== null);
};

// ---- prices ----

export interface PriceOut {
  usdPrice: number;
  decimals: number | null;
  priceChange24h: number | null;
  blockId: number | null;
}

export const prices = (body: unknown, asked: readonly string[]): Record<string, PriceOut> => {
  if (!isObj(body)) refuse('the price answer is not an object');
  const b = body as Obj;
  const out: Record<string, PriceOut> = {};
  for (const mint of asked) {
    const p = b[mint];
    if (!isObj(p)) continue;
    const usdPrice = finite(p.usdPrice);
    if (usdPrice === null || usdPrice < 0) continue;
    out[mint] = { usdPrice, decimals: finite(p.decimals), priceChange24h: finite(p.priceChange24h), blockId: finite(p.blockId) };
  }
  return out;
};

// ---- quote and build ----

export interface Asked {
  inputMint: string;
  outputMint: string;
  amount: bigint;
  slippageBps: number;
}

export interface RouteStep {
  label: string;
  ammKey: string;
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  bps: number;
}

export interface QuoteOut {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  otherAmountThreshold: string;
  slippageBps: number;
  priceImpactPct: string;
  routePlan: RouteStep[];
}

const MAX_STEPS = 16;

const routePlan = (v: unknown): RouteStep[] => {
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_STEPS) refuse('routePlan is empty or too long');
  return (v as unknown[]).map((s) => {
    if (!isObj(s) || !isObj(s.swapInfo)) return refuse('a route step has no swapInfo');
    const i = s.swapInfo;
    if (!isAddress(i.ammKey) || !isAddress(i.inputMint) || !isAddress(i.outputMint)) refuse('a route step names a bad address');
    const bps = typeof s.bps === 'number' ? s.bps : typeof s.percent === 'number' ? s.percent * 100 : NaN;
    if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) refuse('a route step has a bad share');
    return {
      label: text(i.label, 64) ?? 'Unknown',
      ammKey: i.ammKey as string,
      inputMint: i.inputMint as string,
      outputMint: i.outputMint as string,
      inAmount: intString(i.inAmount, 'step inAmount'),
      outAmount: intString(i.outAmount, 'step outAmount'),
      bps,
    };
  });
};

export const quote = (body: unknown, asked: Asked): QuoteOut => {
  if (!isObj(body)) return refuse('the quote is not an object');
  if (body.inputMint !== asked.inputMint || body.outputMint !== asked.outputMint) refuse('the quote is for another pair');
  if (body.swapMode !== 'ExactIn') refuse('the quote is not ExactIn');
  const inAmount = intString(body.inAmount, 'inAmount');
  if (BigInt(inAmount) !== asked.amount) refuse('the quote is for another amount');
  if (body.slippageBps !== asked.slippageBps) refuse('the quote is for another slippage');
  const outAmount = intString(body.outAmount, 'outAmount');
  const otherAmountThreshold = intString(body.otherAmountThreshold, 'otherAmountThreshold');
  if (BigInt(otherAmountThreshold) > BigInt(outAmount)) refuse('the minimum out is above the out amount');
  if (body.platformFee !== undefined && body.platformFee !== null) refuse('the quote carries a platform fee');
  return {
    inputMint: asked.inputMint,
    outputMint: asked.outputMint,
    inAmount,
    outAmount,
    otherAmountThreshold,
    slippageBps: asked.slippageBps,
    priceImpactPct: decimalString(body.priceImpactPct, 'priceImpactPct'),
    routePlan: routePlan(body.routePlan),
  };
};

/**
 * Programs a Jupiter build may name: the router, the compute budget, the token programs, the ATA
 * program and System (the wSOL wrap). The browser's verifier applies its own, stricter list.
 */
export const JUPITER_PROGRAM = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
export const BUILD_PROGRAMS: ReadonlySet<string> = new Set([
  JUPITER_PROGRAM,
  'ComputeBudget111111111111111111111111111111',
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
  '11111111111111111111111111111111',
]);

export interface AccountMeta {
  pubkey: string;
  isSigner: boolean;
  isWritable: boolean;
}

export interface InstructionOut {
  programId: string;
  accounts: AccountMeta[];
  /** base64 */
  data: string;
}

export interface BuildOut extends QuoteOut {
  transactionVersion: 0 | 1;
  computeBudgetInstructions: InstructionOut[];
  setupInstructions: InstructionOut[];
  swapInstruction: InstructionOut;
  cleanupInstruction: InstructionOut | null;
  otherInstructions: InstructionOut[];
  addressesByLookupTableAddress: Record<string, string[]>;
  computeUnitPrice: string | null;
  blockhash: string;
  lastValidBlockHeight: number;
}

const MAX_DATA_B64 = 5_464; // 4,096 bytes
const ACCOUNT_LIMIT = 64;

/** Size overages seen while an answer is read: refused for size only once every other check has passed. */
type Oversize = string[];

const instruction = (v: unknown, taker: string, where: string, oversize: Oversize): InstructionOut => {
  if (!isObj(v)) return refuse(`${where} is not an instruction`);
  if (!isAddress(v.programId) || !BUILD_PROGRAMS.has(v.programId)) refuse(`${where} names a program outside the allowlist`);
  if (!Array.isArray(v.accounts)) refuse(`${where} has a bad account list`);
  if ((v.accounts as unknown[]).length > ACCOUNT_LIMIT) oversize.push(`${where} lists more than ${ACCOUNT_LIMIT} accounts`);
  const accounts = (v.accounts as unknown[]).map((a): AccountMeta => {
    if (!isObj(a) || !isAddress(a.pubkey) || typeof a.isSigner !== 'boolean' || typeof a.isWritable !== 'boolean') {
      return refuse(`${where} has a bad account`);
    }
    if (a.isSigner && a.pubkey !== taker) refuse(`${where} asks a signature from someone other than the taker`);
    return { pubkey: a.pubkey, isSigner: a.isSigner, isWritable: a.isWritable };
  });
  if (typeof v.data !== 'string' || v.data.length > MAX_DATA_B64 || !/^[A-Za-z0-9+/]*={0,2}$/.test(v.data) || v.data.length % 4 !== 0) {
    refuse(`${where} has bad data`);
  }
  return { programId: v.programId as string, accounts, data: v.data as string };
};

const instructions = (v: unknown, taker: string, where: string, oversize: Oversize): InstructionOut[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > 16) return refuse(`${where} is not a short list`);
  return v.map((x, i) => instruction(x, taker, `${where}[${i}]`, oversize));
};

const lookupTables = (v: unknown, version: 0 | 1): Record<string, string[]> => {
  if (v === undefined || v === null) return {};
  if (!isObj(v)) return refuse('addressesByLookupTableAddress is not an object');
  const entries = Object.entries(v);
  if (version === 1 && entries.length > 0) refuse('a v1 build carries lookup tables');
  if (entries.length > 8) refuse('too many lookup tables');
  const out: Record<string, string[]> = {};
  for (const [table, list] of entries) {
    if (!isAddress(table) || !Array.isArray(list) || list.length > 256 || !list.every(isAddress)) refuse('a lookup table is malformed');
    out[table] = list as string[];
  }
  return out;
};

export const build = (body: unknown, asked: Asked & { taker: string; transactionVersion: 0 | 1 }): BuildOut => {
  const q = quote(body, asked);
  const b = body as Obj;
  if (b.transactionVersion !== asked.transactionVersion) refuse('the build is in another transaction version');
  if (b.tipInstruction !== undefined && b.tipInstruction !== null) refuse('the build carries a tip');
  const oversize: Oversize = [];
  const out: BuildOut = {
    ...q,
    transactionVersion: asked.transactionVersion,
    computeBudgetInstructions: instructions(b.computeBudgetInstructions, asked.taker, 'computeBudgetInstructions', oversize),
    setupInstructions: instructions(b.setupInstructions, asked.taker, 'setupInstructions', oversize),
    swapInstruction: instruction(b.swapInstruction, asked.taker, 'swapInstruction', oversize),
    cleanupInstruction: b.cleanupInstruction === null || b.cleanupInstruction === undefined ? null : instruction(b.cleanupInstruction, asked.taker, 'cleanupInstruction', oversize),
    otherInstructions: instructions(b.otherInstructions, asked.taker, 'otherInstructions', oversize),
    addressesByLookupTableAddress: lookupTables(b.addressesByLookupTableAddress, asked.transactionVersion),
    computeUnitPrice: b.computeUnitPrice === undefined || b.computeUnitPrice === null ? null : intString(b.computeUnitPrice, 'computeUnitPrice'),
    blockhash: '',
    lastValidBlockHeight: 0,
  };
  if (out.swapInstruction.programId !== JUPITER_PROGRAM) refuse('the swap instruction is not Jupiter’s');
  const bh = isObj(b.blockhashWithMetadata) ? b.blockhashWithMetadata : refuse('no blockhash');
  if (!Array.isArray(bh.blockhash) || bh.blockhash.length !== 32 || !bh.blockhash.every((x) => Number.isInteger(x) && x >= 0 && x <= 255)) {
    refuse('the blockhash is not 32 bytes');
  }
  const height = bh.lastValidBlockHeight;
  if (typeof height !== 'number' || !Number.isSafeInteger(height) || height <= 0) refuse('lastValidBlockHeight is not a height');
  out.blockhash = base58Encode(Uint8Array.from(bh.blockhash as number[]));
  out.lastValidBlockHeight = height as number;
  const all = [...out.computeBudgetInstructions, ...out.setupInstructions, out.swapInstruction, ...(out.cleanupInstruction ? [out.cleanupInstruction] : []), ...out.otherInstructions];
  const keys = new Set<string>([asked.taker]);
  for (const ix of all) {
    keys.add(ix.programId);
    for (const a of ix.accounts) keys.add(a.pubkey);
  }
  // Size is refused last: an answer refused for anything else is reported and logged as refused, never as too large.
  if (oversize.length > 0) throw new UpstreamTooLarge(oversize[0]);
  if (asked.transactionVersion === 1 && keys.size > ACCOUNT_LIMIT) throw new UpstreamTooLarge('the build names more accounts than a transaction holds');
  return out;
};
