// The devnet engine: every swap is a real devnet transaction, the swap on Fade Swap's devnet pool
// and its Fade entry together (docs/architecture.md §3, §6), composed and checked here, signed by
// the wallet, sent by the app. The result and the history come from Fade's keeper API, never from
// polling the chain: one live read before signing, one simulation, one send, and at most two status
// reads while the history stays silent (§8).
import { address, createSolanaRpc, fetchEncodedAccounts, getBase64Decoder, type Base64EncodedWireTransaction } from '@solana/kit';
import { shapeById } from '../rewards';
import { ENTRY_PAGES, entryPointsFor, fetchEntryPoints, fetchOneEntryPoints, fetchWalletPoints } from '../points';
import { planEntry, usdc } from '../entryPlan';
import { verifySigned } from '../verify';
import type { Balances, Quote, SwapEngine, SwapPhase, SwapResult, Token } from '../types';
import { findAta, limitsOf, readQuoteState, tokenAmount, type QuoteState } from '../fade/state';
import { LIMITS_MOVED, PAUSED, SwapRefused, prepareRefusal, planMoved, followResult, historyPage, legsStore, sendChecked, signedRefusal, type Legs } from '../fade/results';
import { CANNOT_ATTACH, NOT_ENOUGH_USDC, SENT_UNKNOWN, routeRefusal, signRefusal, simulationRefusal } from '../states';
import { DEVNET } from './network';
import { DEVNET_POOL, poolAccounts, poolSide, quoteOut } from './pool';
import { prepareEntry } from './prepare';

export { SwapRefused } from '../fade/results';

const SLIPPAGE_BPS = 50;
const NETWORK_FEE_SOL = 0.00002;
/** The live state behind the quote (limits, route, reserves) is read at most this often. */
const QUOTE_STATE_TTL_MS = 10_000;

export const DEVNET_USDC: Token = {
  mint: DEVNET.usdcMint,
  symbol: 'USDC',
  name: 'USD Coin (devnet)',
  decimals: 6,
  displayDecimals: 2,
  logo: '/tokens/usdc.webp',
  usdPrice: 1,
  liquidityUsd: null,
  verified: true,
  eligible: true,
};

const dsolToken = (usdPrice: number | null): Token => ({
  mint: DEVNET_POOL.dsolMint,
  symbol: 'dSOL',
  name: 'dSOL, Fade Swap devnet token',
  decimals: DEVNET_POOL.dsolDecimals,
  displayDecimals: 4,
  logo: null,
  usdPrice,
  liquidityUsd: null,
  verified: true,
  eligible: true,
});

const rpc = createSolanaRpc(DEVNET.rpcUrl);
const b64 = getBase64Decoder();
const units = (amount: number, decimals: number) => BigInt(Math.floor(amount * 10 ** decimals));

interface DevnetQuoteState extends QuoteState {
  refusal: string | null;
  reserves: { usdc: bigint; dsol: bigint };
}

/**
 * Config, the vault, the revealer, the pool's reserves and, once a wallet is connected, the buyer's
 * integrator record in one read: the quote's limits at his own protocol share, and the route.
 */
const readDevnetQuoteState = async (owner: string | null): Promise<DevnetQuoteState> => {
  const pool = await poolAccounts();
  const s = await readQuoteState(rpc, DEVNET.program, owner, [pool.usdcReserve, pool.dsolReserve]);
  const [u, d] = s.extra;
  if (!u || !d) throw new Error('devnet state unreadable');
  return { ...s, refusal: s.closed ? PAUSED : null, reserves: { usdc: tokenAmount(u)!, dsol: tokenAmount(d)! } };
};

let quoteState: DevnetQuoteState | null = null;
const freshQuoteState = async (owner: string | null = quoteState?.owner ?? null) => {
  if (!quoteState || quoteState.owner !== owner || Date.now() - quoteState.at > QUOTE_STATE_TTL_MS) quoteState = await readDevnetQuoteState(owner);
  return quoteState;
};

const dsolPrice = (r: { usdc: bigint; dsol: bigint }) => Number(r.usdc) / 1e6 / (Number(r.dsol) / 1e9);

const legs = legsStore('swapback.devnet.legs');

export const createDevnetEngine = (): SwapEngine => ({
  kind: 'devnet',

  usdcMint: DEVNET.usdcMint,

  initialPair: [DEVNET_USDC, dsolToken(null)],

  popularTokens: async () => {
    const s = await freshQuoteState().catch(() => null);
    return [DEVNET_USDC, dsolToken(s ? dsolPrice(s.reserves) : null)];
  },

  searchTokens: async (query) => {
    const q = query.trim().toLowerCase();
    const s = await freshQuoteState().catch(() => null);
    return [DEVNET_USDC, dsolToken(s ? dsolPrice(s.reserves) : null)].filter((t) => t.symbol.toLowerCase().includes(q) || t.mint === query.trim());
  },

  // no timer read: dSOL's price comes with the next quote's read
  refreshTokens: async (tokens) => {
    const s = quoteState;
    return tokens.map((t) => (t.mint === DEVNET_POOL.dsolMint && s ? dsolToken(dsolPrice(s.reserves)) : t));
  },

  balances: async (owner) => {
    const buyer = address(owner);
    const [u, d, b] = await fetchEncodedAccounts(rpc, [await findAta(buyer, DEVNET.usdcMint), await findAta(buyer, DEVNET_POOL.dsolMint), buyer]);
    return {
      [DEVNET.usdcMint]: u.exists ? Number(tokenAmount(u.data) ?? 0n) / 1e6 : 0,
      [DEVNET_POOL.dsolMint]: d.exists ? Number(tokenAmount(d.data) ?? 0n) / 1e9 : 0,
      SOL: b.exists ? Number(b.lamports) / 1e9 : 0,
    } satisfies Balances;
  },

  quote: async (pay, receive, inAmount, owner): Promise<Quote | null> => {
    const s = await freshQuoteState(owner ?? null);
    const usdcIn = pay.mint === DEVNET.usdcMint;
    if (usdcIn === (receive.mint === DEVNET.usdcMint)) return null;
    const amountIn = units(inAmount, pay.decimals);
    const [rin, rout] = usdcIn ? [s.reserves.usdc, s.reserves.dsol] : [s.reserves.dsol, s.reserves.usdc];
    const out = quoteOut(amountIn, rin, rout);
    const minOut = (out * BigInt(10_000 - SLIPPAGE_BPS)) / 10_000n;
    // the swap's value: the USDC paid in at face, or the least USDC it delivers
    const value = usdcIn ? amountIn : minOut;
    const outAmount = Number(out) / 10 ** receive.decimals;
    const spot = dsolPrice(s.reserves);
    const fair = usdcIn ? inAmount / spot : inAmount * spot;
    return {
      pay,
      receive,
      inAmount,
      outAmount,
      outUsd: usdcIn ? outAmount * spot : outAmount,
      minOut: Number(minOut) / 10 ** receive.decimals,
      slippageBps: SLIPPAGE_BPS,
      priceImpactPct: fair > 0 ? Math.max(0, (1 - outAmount / fair) * 100) : null,
      networkFeeSol: NETWORK_FEE_SOL,
      usd: usdc(value),
      rate: outAmount / inAmount,
      route: 'Fade Swap devnet pool',
      value,
      limits: s.limits,
      refusal: s.refusal,
    };
  },

  swap: async (request, onPhase: (phase: SwapPhase) => void): Promise<SwapResult> => {
    const q = request.quote;
    const buyer = address(request.owner);
    const usdcIn = q.pay.mint === DEVNET.usdcMint;
    const amountIn = units(q.inAmount, q.pay.decimals);
    const minimumOut = units(q.minOut, q.receive.decimals);
    const value = usdcIn ? amountIn : minimumOut;
    const side = poolSide({ direction: usdcIn ? 'usdcToDsol' : 'dsolToUsdc', amountIn, minimumOut });

    onPhase('signing');
    // v1 whatever the wallet declares (SIMD-0385, no lookup table ever), as the live engine: what a
    // wallet declares is a hint (docs/spikes/2026-12-12-wallet-v1.md), so devnet runs mainnet's path
    const version = 1;
    const p = await prepareEntry(rpc, buyer, { value, shape: request.shape, version, side });
    if (!p.ok) throw prepareRefusal(p.refusal, p.refusal === 'verifier' ? routeRefusal(p.detail) : CANNOT_ATTACH);
    if (planMoved(planEntry(q.value, request.shape, q.limits), p.plan)) throw new SwapRefused(LIMITS_MOVED);
    const usdcHeld = p.state.buyerUsdcAmount ?? 0n;
    if (usdcIn && usdcHeld < amountIn + p.plan.cost) throw new SwapRefused(NOT_ENOUGH_USDC);
    const signed = await request.signTransaction(p.composed.wire).catch((e: unknown) => {
      throw signRefusal(e, request.versions);
    });
    // the buyer the only signer here (no swap authority on the devnet pool): the tolerant check
    const check = await verifySigned(signed, p.composed, p.expected);
    if (!check.ok) throw signedRefusal(check.code);

    onPhase('confirming');
    const wire = b64.decode(signed) as Base64EncodedWireTransaction;
    const sim = await rpc.simulateTransaction(wire, { encoding: 'base64', commitment: 'confirmed' }).send();
    if (sim.value.err) {
      // the wallet's SOL, or Fade's own refusal of the entry, in its words (engine/states.ts)
      throw new SwapRefused(simulationRefusal(sim.value.err, sim.value.logs, p.composed.instructions, DEVNET.program));
    }
    // a send that fails may still have reached the network: never "nothing was sent"
    const signature = await sendChecked(rpc, signed).catch(() => {
      throw new SwapRefused(SENT_UNKNOWN);
    });

    const shape = shapeById(p.plan.shape);
    const record: Legs = {
      paySymbol: q.pay.symbol,
      payDecimals: q.pay.displayDecimals,
      inAmount: q.inAmount,
      receiveSymbol: q.receive.symbol,
      receiveDecimals: q.receive.displayDecimals,
      outAmount: q.outAmount,
      shape: shape.id,
      odds: p.plan.odds,
    };
    legs.add(request.owner, p.entry, record);

    const base = {
      id: p.entry,
      quote: q,
      shape: shape.id,
      odds: p.plan.odds,
      costUsdc: usdc(p.plan.cost),
      // its protocol share as points, at the share the signed open resolves, pending until Fade's index counts it
      points: entryPointsFor(p.plan.cost, limitsOf(p.state).protocolShareBps),
      proofUrl: DEVNET.explorer(signature),
    };
    return followResult(rpc, DEVNET, request.owner, p.entry, signature, base, onPhase, () => sendChecked(rpc, signed));
  },

  // no Fade Swap figures until the index serves swap entries (gap G3): nothing invented
  stats: async () => null,

  history: (owner, cursor, filter) =>
    historyPage(DEVNET, legs.read(owner), owner, cursor, filter, {
      entries: (o, signal) => fetchEntryPoints(DEVNET.indexUrl, o, ENTRY_PAGES, signal),
      total: (o, signal) => fetchWalletPoints(DEVNET.indexUrl, o, signal),
    }),

  entryPoints: (owner, entry) => fetchOneEntryPoints(DEVNET.indexUrl, owner, entry),
});
