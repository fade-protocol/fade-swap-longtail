// The devnet swap leg (docs/architecture.md §6, M3): a constant-product pool of Fade's devnet USDC
// against "dSOL", a devnet-only token Fade Swap minted for it, on the SPL Token Swap program that
// Solana deploys on devnet. No program of ours, no key in the app: the pool's authority is the
// program's PDA, and the buyer signs his own swap. Jupiter does not run on devnet; this stands in
// for its route so that the transaction the buyer signs (swap and entry together) is real.
// Never part of a mainnet build (NETWORK gates it).
import { AccountRole, address, fetchEncodedAccounts, getAddressEncoder, getProgramDerivedAddress, type Address, type Instruction, type Rpc, type SolanaRpcApi } from '@solana/kit';
import { TOKEN_PROGRAM } from '@swapback/fade';
import { createAtaIdempotent } from '../compose';
import { findAta, tokenAmount } from '../fade/state';
import type { SwapSide } from './prepare';
import { DEVNET } from './network';

/** SPL Token Swap on devnet. */
export const TOKEN_SWAP_PROGRAM = address('SwaPpA9LAaLfeLi3a68M4DjnLqgtticKg6CnyNwgAC8');
/** The owner of every pool's fee account the program accepts (its production fee constraint). */
export const TOKEN_SWAP_FEE_OWNER = address('HfoTxFR1Tm6kGmWgYWD6J7YHVy1UwqSULUGVLXkJqaKN');

/**
 * The pool `pnpm devnet:pool` (scripts/devnet-pool.ts) created on 28 November 2026 (transaction
 * 5RthzKNBdAMA3JtEL4f5wV3Bq3Tsym2j9hiGmsmMEUkBsjfxuCBeANrbf3RBeUTGoDEqh54BMsw2F52Pg1XqcJNh), 1,800
 * devnet USDC against 18 dSOL. Its LP tokens and dSOL's mint authority are a devnet key of Fade
 * Swap's own, never a Fade key.
 */
export const DEVNET_POOL = {
  swap: address('6XPLHWAtCmyW44WuNEGquVJrKtoB6L9wd7njy6aaoNyZ'),
  dsolMint: address('8H75FNsqWgpT6y6vEqKNbczy1awm7sSsZmhzYn7i6STV'),
  poolMint: address('9354CuR6p7S8KtwQNPTxJGzg8aDNJFph3k4VxRchqynD'),
  /** The fee account: the pool mint's account of TOKEN_SWAP_FEE_OWNER. */
  fee: address('K6fam3vrnvVCsT6B5tQEkYBXC2WUL2BN9qzTFfEgA21'),
  dsolDecimals: 9,
};

export const poolAuthority = async (swap: Address) =>
  (await getProgramDerivedAddress({ programAddress: TOKEN_SWAP_PROGRAM, seeds: [getAddressEncoder().encode(swap)] }))[0];

const u64le = (v: bigint) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, v, true);
  return b;
};

export const poolAccounts = async () => {
  const authority = await poolAuthority(DEVNET_POOL.swap);
  return {
    authority,
    usdcReserve: await findAta(authority, DEVNET.usdcMint),
    dsolReserve: await findAta(authority, DEVNET_POOL.dsolMint),
  };
};

/** Constant product with the pool's 0.30 % fee, rounded down: what `amountIn` buys from reserves. */
export const quoteOut = (amountIn: bigint, reserveIn: bigint, reserveOut: bigint): bigint => {
  const net = (amountIn * 9_970n) / 10_000n;
  return (reserveOut * net) / (reserveIn + net);
};

export interface PoolSwap {
  /** USDC to dSOL (the entry paid from the USDC in), or dSOL to USDC (paid from the USDC out). */
  direction: 'usdcToDsol' | 'dsolToUsdc';
  amountIn: bigint;
  minimumOut: bigint;
}

/**
 * Token Swap's `swap` (tag 1, amount in, minimum out), the buyer as the user transfer authority, in
 * the layout of the version Solana deploys on devnet (SPL Token only: ten accounts, no mints).
 */
export const buildPoolSwap = async (buyer: Address, s: PoolSwap): Promise<{ swap: Instruction; createAccounts: Instruction[] }> => {
  const pool = await poolAccounts();
  const usdc = await findAta(buyer, DEVNET.usdcMint);
  const dsol = await findAta(buyer, DEVNET_POOL.dsolMint);
  const inUsdc = s.direction === 'usdcToDsol';
  const [source, swapSource, swapDestination, destination] = inUsdc
    ? [usdc, pool.usdcReserve, pool.dsolReserve, dsol]
    : [dsol, pool.dsolReserve, pool.usdcReserve, usdc];
  const data = new Uint8Array(17);
  data[0] = 1;
  data.set(u64le(s.amountIn), 1);
  data.set(u64le(s.minimumOut), 9);
  const swap: Instruction = {
    programAddress: TOKEN_SWAP_PROGRAM,
    accounts: [
      { address: DEVNET_POOL.swap, role: AccountRole.READONLY },
      { address: pool.authority, role: AccountRole.READONLY },
      { address: buyer, role: AccountRole.READONLY_SIGNER },
      { address: source, role: AccountRole.WRITABLE },
      { address: swapSource, role: AccountRole.WRITABLE },
      { address: swapDestination, role: AccountRole.WRITABLE },
      { address: destination, role: AccountRole.WRITABLE },
      { address: DEVNET_POOL.poolMint, role: AccountRole.WRITABLE },
      { address: DEVNET_POOL.fee, role: AccountRole.WRITABLE },
      { address: TOKEN_PROGRAM, role: AccountRole.READONLY },
    ],
    data,
  };
  // the buyer's account of what he receives (USDC's is created by the entry's composer)
  const createAccounts = inUsdc ? [createAtaIdempotent(buyer, dsol, buyer, DEVNET_POOL.dsolMint)] : [];
  return { swap, createAccounts };
};

/**
 * The verifier's check of the devnet swap leg: the pool Fade Swap created, the buyer as the only
 * signer, and both of the buyer's accounts his own associated accounts.
 */
export const checkPoolSwap = async (ix: Instruction, buyer: Address): Promise<string | null> => {
  const a = ix.accounts ?? [];
  const d = ix.data ?? new Uint8Array();
  if (d.length !== 17 || d[0] !== 1) return 'a pool instruction other than a swap';
  if (a.length !== 10 || a[9].address !== TOKEN_PROGRAM) return 'the pool swap has an unexpected shape';
  const pool = await poolAccounts();
  if (a[0].address !== DEVNET_POOL.swap || a[1].address !== pool.authority) return 'not Fade Swap’s devnet pool';
  if (a[2].address !== buyer) return 'the swap is not signed by the buyer';
  const mine = new Set([await findAta(buyer, DEVNET.usdcMint), await findAta(buyer, DEVNET_POOL.dsolMint)]);
  if (!mine.has(a[3].address) || !mine.has(a[6].address) || a[3].address === a[6].address) return 'the swap moves tokens of someone other than the buyer';
  const reserves = new Set([pool.usdcReserve, pool.dsolReserve]);
  if (!reserves.has(a[4].address) || !reserves.has(a[5].address)) return 'the swap does not trade against the pool’s reserves';
  return null;
};

/** The pool's two reserves, in base units. */
export const readReserves = async (rpc: Rpc<SolanaRpcApi>) => {
  const pool = await poolAccounts();
  const [u, d] = await fetchEncodedAccounts(rpc, [pool.usdcReserve, pool.dsolReserve]);
  const usdc = u.exists ? tokenAmount(u.data) : null;
  const dsol = d.exists ? tokenAmount(d.data) : null;
  if (usdc === null || dsol === null) throw new Error('the devnet pool cannot be read');
  return { usdc, dsol };
};

/** The swap side the composer and the verifier take for a pool swap. */
export const poolSide = (s: PoolSwap): SwapSide => ({
  leg: s.direction === 'usdcToDsol' ? 'usdcIn' : 'usdcOut',
  build: async (buyer) => {
    const { swap, createAccounts } = await buildPoolSwap(buyer, s);
    return { swap: { setup: [], swap, cleanup: [] }, createAccounts };
  },
  programs: [TOKEN_SWAP_PROGRAM],
  check: (ix, buyer) => checkPoolSwap(ix, buyer),
  ataMints: [DEVNET.usdcMint, DEVNET_POOL.dsolMint],
});
