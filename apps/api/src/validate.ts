// Strict input validation: every query parameter is named, typed and bounded, and anything else
// is refused. Nothing a caller sends reaches Jupiter unless it passed through here.

export class BadRequest extends Error {}

import { isAddress } from './encode';

export { isAddress };

export const U64_MAX = 18_446_744_073_709_551_615n;

export type Params = Record<string, string>;

/** The query as a plain record; refuses repeated or unknown names. */
export const readQuery = (url: URL, allowed: readonly string[]): Params => {
  const out: Params = {};
  for (const [k, v] of url.searchParams) {
    if (!allowed.includes(k)) throw new BadRequest(`unknown parameter ${k.slice(0, 32)}`);
    if (k in out) throw new BadRequest(`repeated parameter ${k}`);
    out[k] = v;
  }
  return out;
};

export const address = (p: Params, name: string): string => {
  const v = p[name];
  if (!isAddress(v)) throw new BadRequest(`${name} is not a Solana address`);
  return v;
};

/** A base-10 integer without sign, leading zeros or spaces, within [min, max]. */
export const integer = (p: Params, name: string, min: bigint, max: bigint, fallback?: bigint): bigint => {
  const v = p[name];
  if (v === undefined) {
    if (fallback !== undefined) return fallback;
    throw new BadRequest(`${name} is missing`);
  }
  if (!/^(0|[1-9]\d{0,19})$/.test(v)) throw new BadRequest(`${name} is not an integer`);
  const n = BigInt(v);
  if (n < min || n > max) throw new BadRequest(`${name} is outside [${min}, ${max}]`);
  return n;
};

export const oneOf = <T extends string>(p: Params, name: string, values: readonly T[], fallback?: T): T => {
  const v = p[name];
  if (v === undefined && fallback !== undefined) return fallback;
  if (!values.includes(v as T)) throw new BadRequest(`${name} is not one of ${values.join(', ')}`);
  return v as T;
};

export const MAX_MINTS_SEARCH = 100;
export const MAX_MINTS_PRICE = 50;

export const mintList = (p: Params, name: string, max: number): string[] => {
  const v = p[name];
  if (v === undefined || v.length === 0) throw new BadRequest(`${name} is missing`);
  const mints = v.split(',');
  if (mints.length > max) throw new BadRequest(`${name} lists more than ${max} mints`);
  if (!mints.every(isAddress)) throw new BadRequest(`${name} holds something other than mints`);
  if (new Set(mints).size !== mints.length) throw new BadRequest(`${name} repeats a mint`);
  return mints;
};

/** A token search: a comma list of mints, or a short name or symbol. */
export const searchQuery = (p: Params): string => {
  const v = p.query;
  if (v === undefined) throw new BadRequest('query is missing');
  if (v.includes(',') || v.length >= 32) return mintList(p, 'query', MAX_MINTS_SEARCH).sort().join(',');
  if (!/^[\p{L}\p{N} .$_-]{1,31}$/u.test(v) || v.trim().length === 0) throw new BadRequest('query is not a name, symbol or mint');
  return v.trim();
};

export interface SwapParams {
  inputMint: string;
  outputMint: string;
  amount: bigint;
  slippageBps: number;
  maxAccounts: number;
}

export const MIN_MAX_ACCOUNTS = 8;
export const MAX_MAX_ACCOUNTS = 64;
export const DEFAULT_MAX_ACCOUNTS = 40;

export const swapParams = (p: Params, maxSlippageBps: number): SwapParams => {
  const inputMint = address(p, 'inputMint');
  const outputMint = address(p, 'outputMint');
  if (inputMint === outputMint) throw new BadRequest('inputMint and outputMint are the same');
  return {
    inputMint,
    outputMint,
    amount: integer(p, 'amount', 1n, U64_MAX),
    slippageBps: Number(integer(p, 'slippageBps', 1n, BigInt(maxSlippageBps))),
    maxAccounts: Number(integer(p, 'maxAccounts', BigInt(MIN_MAX_ACCOUNTS), BigInt(MAX_MAX_ACCOUNTS), BigInt(DEFAULT_MAX_ACCOUNTS))),
  };
};
