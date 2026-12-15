import { oddsText } from '../format';
import { readJson, writeJson } from '../storage';
import { REWARD_CAP_USDC, SHAPES, shapeById, type ShapeId } from './rewards';
import { BASE_FLOOR_BPS, BASE_PROTOCOL_SHARE_BPS, costOfValue, planEntry, toBase, usdc, type EntryLimits } from './entryPlan';
import { entryPointsFor, sumPoints } from './points';
import { getSimSettings } from './simSettings';
import { unsupportedRefusal } from './states';
import { jupiterQuote } from './jupiterQuote';
import { INITIAL_PAY, INITIAL_RECEIVE, SOL_MINT, USDC_MINT, byMints, popularTokens, searchTokens } from './jupiterTokens';
import type { Balances, EntryPoints, HistoryEntry, Quote, RecentReward, SwapEngine, SwapPhase, SwapResult, Token } from './types';
import { TOKEN_2022_PROGRAM, type MintRefusal } from './token2022';

const STARTING_BALANCES: Balances = {
  [USDC_MINT]: 250,
  [SOL_MINT]: 1.82,
  JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN: 310,
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263: 4_200_000,
};

type LocalStats = { sentBackUsdc: number; swaps: number; swappedUsd: number };
const NO_STATS: LocalStats = { sentBackUsdc: 0, swaps: 0, swappedUsd: 0 };

// Placeholder: a real Jupiter swap on Solscan stands in for a simulated entry's result (the share card's QR).
const PLACEHOLDER_PROOF = 'https://solscan.io/tx/3BAojvX8rkaD98zepSn2KaCi9tTkAkU8UKGzmnq5dA6P2SAAAiMPbqqDRzhYemZbKtu9PURfZWpbjwxYzzWADqJR';
const CONFIRM_MS = 1_200;
const SLIPPAGE_BPS = 50;
// A base fee plus a typical priority fee; shown as an estimate until the live engine reads it from the transaction.
const NETWORK_FEE_SOL_ESTIMATE = 0.0001;
const RESULT_MS = 3_000;
// The simulated limits: mainnet's minimum cost (0.01 USDC, swaps from 1 USD; Fade: Spec 10 D18, founders, 9 December 2026) and a reward of at most
// REWARD_CAP_USDC, so each share covers swaps up to REWARD_CAP_USDC / share.
const SIM_LIMITS: EntryLimits = {
  marginBps: BASE_FLOOR_BPS,
  protocolShareBps: BASE_PROTOCOL_SHARE_BPS,
  minCost: 10_000n,
  maxCost: Object.fromEntries(SHAPES.map((s) => [s.id, toBase((REWARD_CAP_USDC / s.share) * 0.01)])) as EntryLimits['maxCost'],
};

/** A simulated entry's points: the ones it was recorded with, else (a record from before 14 December 2026) its swap's at the base tier. */
const simPoints = (e: HistoryEntry): EntryPoints | null => {
  if (e.outcome === 'returned') return null;
  const kept = e.points as unknown;
  if (kept && typeof kept === 'object' && typeof (kept as EntryPoints).value === 'string') return kept as EntryPoints;
  return { ...entryPointsFor(costOfValue(toBase(e.swapUsd)), BASE_PROTOCOL_SHARE_BPS), pending: false };
};

/**
 * Token-2022 features the simulation gives a token, by mint (a transfer fee in force and scheduled, a
 * permanent delegate): for the e2e suite and a local look at the screen's warnings. Never set by the
 * app; the live engine reads them from the mint on chain.
 */
export const SIM_TOKEN2022_KEY = 'swapback.sim.token2022';
export interface SimToken2022 {
  transferFeeBps?: number;
  transferFeeNextBps?: number | null;
  /** The per-transfer cap, token units (none when absent). */
  transferFeeMax?: number;
  /** No fee authority: no one can change the fee any more. */
  transferFeeFixed?: boolean;
  permanentDelegate?: boolean;
  /** A technical impossibility the policy refuses (an active transfer hook, paused…): the token is not supported. */
  refusal?: MintRefusal;
}
const simFeatures = (mint: string): SimToken2022 | null => readJson<Record<string, SimToken2022>>(SIM_TOKEN2022_KEY, {})[mint] ?? null;
/** A token with the features the simulation gives it, as the Worker's summary would say them. */
const withFeatures = (t: Token): Token => {
  const f = simFeatures(t.mint);
  if (!f) return t;
  const names = [...((f.transferFeeBps ?? 0) > 0 || f.transferFeeNextBps ? ['transferFeeConfig'] : []), ...(f.permanentDelegate ? ['permanentDelegate'] : [])];
  const refusal = f.refusal ?? null;
  return {
    ...t,
    tokenProgram: TOKEN_2022_PROGRAM,
    eligible: refusal === null && t.eligible,
    unsupported: refusal ?? t.unsupported ?? null,
    extensions: { names, hookProgram: null, transferFeeBps: f.transferFeeBps ?? 0, transferFeeNextBps: f.transferFeeNextBps ?? null, paused: refusal === 'paused', defaultFrozen: false, permanentDelegate: !!f.permanentDelegate, uiMultiplier: 1, refusal },
  };
};

const balancesKey = (owner: string) => `swapback.sim.balances.v2.${owner}`;
/** How many balance reads fail before one answers (a busy or dropped RPC read on a phone, for the e2e suite). */
export const BALANCES_FAIL_KEY = 'swapback.sim.balancesFail';
const STATS_KEY = 'swapback.sim.stats.v2';
const RECENT_KEY = 'swapback.sim.recent';
const RECENT_LIMIT = 8;
const STUDY_KEY = 'swapback.sim.study';
const historyKey = (owner: string) => `swapback.sim.history.${owner}`;
const HISTORY_LIMIT = 500;
const HISTORY_PAGE = 20;

export const resetSimulatedBalances = (owner: string): void => writeJson(balancesKey(owner), STARTING_BALANCES);

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const describe = (q: Quote, shape: ShapeId): string => {
  const e = planEntry(q.value, shape, q.limits);
  const chance = e.ok ? `${shapeById(e.shape).longLabel}, 1 in ${oddsText(e.odds)}, reward fee ${usdc(e.cost).toFixed(2)} USDC` : '';
  return [
    'Fade Swap simulation. No transaction is sent.',
    `Swap ${q.inAmount} ${q.pay.symbol} for ${q.outAmount.toFixed(q.receive.displayDecimals)} ${q.receive.symbol}`,
    chance,
    `Nonce ${crypto.randomUUID()}`,
  ].join('\n');
};

export const createSimulatedEngine = (): SwapEngine => {
  const loadBalances = (owner: string): Balances => ({ ...STARTING_BALANCES, ...readJson<Balances>(balancesKey(owner), {}) });

  return {
    kind: 'simulated',

    usdcMint: USDC_MINT,

    initialPair: [INITIAL_PAY, INITIAL_RECEIVE],

    popularTokens: async () => (await popularTokens()).map(withFeatures),

    searchTokens: async (query) => (await searchTokens(query)).map(withFeatures),

    refreshTokens: async (tokens) => {
      const fresh = await byMints(tokens.map((t) => t.mint));
      return tokens.map((t) => withFeatures(fresh.find((f) => f.mint === t.mint) ?? t));
    },

    balances: async (owner) => {
      const failing = readJson<number>(BALANCES_FAIL_KEY, 0);
      if (failing > 0) {
        writeJson(BALANCES_FAIL_KEY, failing - 1);
        throw new Error('simulated balance read failure');
      }
      return loadBalances(owner);
    },

    quote: async (pay, receive, inAmount) => {
      // the live rule (engine/live/engine.ts): only a token the swap cannot move is refused (D18)
      for (const [t, side] of [[pay, 'pay'], [receive, 'receive']] as const) if (t.mint !== USDC_MINT && !t.eligible) throw unsupportedRefusal(t, side);
      if (!pay.usdPrice || !receive.usdPrice) return null;
      const usd = pay.mint === USDC_MINT ? inAmount : inAmount * pay.usdPrice;
      const estimatedOut = usd / receive.usdPrice;
      const live = await jupiterQuote(pay, receive, inAmount, SLIPPAGE_BPS).catch(() => null);
      // a token the simulation gives a transfer fee: paid with, its fee on top of the amount and again
      // on its move into the market; received, withheld on its way to the wallet (the live engine's shape)
      const payF = simFeatures(pay.mint);
      const receiveF = simFeatures(receive.mint);
      const payBps = payF?.transferFeeBps ?? 0;
      const receiveBps = receiveF?.transferFeeBps ?? 0;
      const capOf = (f: SimToken2022 | null) => f?.transferFeeMax ?? Infinity;
      // the fee on the move into the swap, on top of the amount (at most the cap), and again on the
      // move into the market; received, the fee withheld on the way to the wallet (at most the cap)
      const payOnTop = payBps > 0 ? Math.min((inAmount * payBps) / (10_000 - payBps), capOf(payF)) : 0;
      const payIntoMarket = payBps > 0 ? Math.min((inAmount * payBps) / 10_000, capOf(payF)) : 0;
      const gross = inAmount > 0 ? ((live?.outAmount ?? estimatedOut) * (inAmount - payIntoMarket)) / inAmount : (live?.outAmount ?? estimatedOut);
      const receiveFee = receiveBps > 0 ? Math.min((gross * receiveBps) / 10_000, capOf(receiveF)) : 0;
      const outAmount = gross - receiveFee;
      const kept = (live?.outAmount ?? estimatedOut) > 0 ? outAmount / (live?.outAmount ?? estimatedOut) : 1;
      const next = (f: SimToken2022 | null, bps: number) => ({
        ...(f?.transferFeeNextBps != null && f.transferFeeNextBps !== bps ? { nextBps: f.transferFeeNextBps } : {}),
        ...(f?.transferFeeFixed ? { fixed: true } : {}),
      });
      const hasFee = (f: SimToken2022 | null) => !!f && ((f.transferFeeBps ?? 0) > 0 || !!f.transferFeeNextBps);
      const transferFee =
        hasFee(payF) || hasFee(receiveF)
          ? {
              ...(hasFee(payF) ? { pay: { bps: payBps, max: (1n << 64n) - 1n, maxAmount: payF?.transferFeeMax ?? 1e18, amount: payOnTop, ...next(payF, payBps) } } : {}),
              ...(hasFee(receiveF) ? { receive: { bps: receiveBps, ...(receiveF?.transferFeeMax !== undefined ? { maxAmount: receiveF.transferFeeMax } : {}), amount: receiveFee, ...next(receiveF, receiveBps) } } : {}),
            }
          : null;
      const permanentDelegate = payF?.permanentDelegate || receiveF?.permanentDelegate ? { pay: !!payF?.permanentDelegate, receive: !!receiveF?.permanentDelegate } : null;
      return {
        ...(transferFee ? { transferFee, debit: inAmount + payOnTop } : {}),
        ...(permanentDelegate ? { permanentDelegate } : {}),
        pay,
        receive,
        inAmount,
        outAmount,
        outUsd: outAmount * receive.usdPrice,
        minOut: (live?.minOut ?? estimatedOut * (1 - SLIPPAGE_BPS / 10_000)) * kept,
        slippageBps: SLIPPAGE_BPS,
        priceImpactPct: live?.priceImpactPct ?? null,
        networkFeeSol: NETWORK_FEE_SOL_ESTIMATE,
        usd,
        rate: outAmount / inAmount,
        route: live?.route ?? 'Jupiter',
        value: toBase(usd),
        limits: SIM_LIMITS,
        refusal: null,
      };
    },

    swap: async (request, onPhase: (phase: SwapPhase) => void): Promise<SwapResult> => {
      const { quote: q, owner } = request;
      const plan = planEntry(q.value, request.shape, q.limits);
      if (!plan.ok || q.refusal) throw new Error('no entry can be attached to this swap');
      const shape = shapeById(plan.shape);
      const odds = plan.odds;
      const cost = usdc(plan.cost);

      onPhase('signing');
      await request.signMessage(new TextEncoder().encode(describe(q, request.shape)));

      onPhase('confirming');
      await wait(CONFIRM_MS);
      const balances = loadBalances(owner);
      balances[q.pay.mint] = (balances[q.pay.mint] ?? 0) - q.inAmount - (q.pay.mint === USDC_MINT ? cost : 0);
      balances[q.receive.mint] = (balances[q.receive.mint] ?? 0) + q.outAmount - (q.receive.mint === USDC_MINT ? cost : 0);

      const { outcome, delay } = getSimSettings();
      onPhase('resolving');
      await wait(delay === 'instant' ? 0 : RESULT_MS);
      const rewarded = outcome === 'comesBack' || (outcome === 'realOdds' && Math.random() < 1 / odds);
      const rewardUsdc = rewarded ? usdc(plan.maxReward) : 0;
      balances[USDC_MINT] = (balances[USDC_MINT] ?? 0) + rewardUsdc;
      writeJson(balancesKey(owner), balances);

      const stats = readJson<LocalStats>(STATS_KEY, NO_STATS);
      writeJson(STATS_KEY, { sentBackUsdc: stats.sentBackUsdc + rewardUsdc, swaps: stats.swaps + 1, swappedUsd: stats.swappedUsd + q.usd });
      if (rewarded) {
        const recent = readJson<RecentReward[]>(RECENT_KEY, []);
        const entry = { id: crypto.randomUUID(), swapUsd: q.usd, odds, rewardUsdc, at: Date.now(), proofUrl: PLACEHOLDER_PROOF };
        writeJson(RECENT_KEY, [entry, ...recent].slice(0, RECENT_LIMIT));
      }

      // the entry's protocol share as points, as Fade's index would count it: a simulated result is known at once
      const points: EntryPoints = { ...entryPointsFor(plan.cost, BASE_PROTOCOL_SHARE_BPS), pending: false };
      const record: HistoryEntry = {
        id: crypto.randomUUID(),
        at: Date.now(),
        legsKnown: true,
        paySymbol: q.pay.symbol,
        payDecimals: q.pay.displayDecimals,
        inAmount: q.inAmount,
        receiveSymbol: q.receive.symbol,
        receiveDecimals: q.receive.displayDecimals,
        outAmount: q.outAmount,
        swapUsd: q.usd,
        shape: shape.id,
        odds,
        outcome: rewarded ? 'cameBack' : 'didNotComeBack',
        rewardUsdc,
        proofUrl: PLACEHOLDER_PROOF,
        points,
      };
      writeJson(historyKey(owner), [record, ...readJson<HistoryEntry[]>(historyKey(owner), [])].slice(0, HISTORY_LIMIT));

      const study = readJson<unknown[]>(STUDY_KEY, []);
      writeJson(STUDY_KEY, [
        ...study.slice(-199),
        { at: new Date().toISOString(), defaultShape: request.defaultShape, defaultSource: request.defaultSource, chosenShape: request.shape, shape: plan.shape, usd: q.usd, rewarded },
      ]);

      return { id: record.id, quote: q, shape: shape.id, odds, costUsdc: cost, resolved: true, rewarded, returned: false, rewardUsdc, proofUrl: PLACEHOLDER_PROOF, points };
    },

    // Only the swaps simulated in this browser: no made-up figures, no proof link (nothing is on chain).
    stats: async () => {
      const local = readJson<LocalStats>(STATS_KEY, NO_STATS);
      if (local.swaps === 0) return null;
      return { ...local, recentRewards: readJson<RecentReward[]>(RECENT_KEY, []).slice(0, RECENT_LIMIT), proofUrl: null };
    },

    history: async (owner, cursor, filter) => {
      const all = readJson<HistoryEntry[]>(historyKey(owner), [])
        .filter((e) => e.outcome === 'cameBack' || e.outcome === 'didNotComeBack' || e.outcome === 'returned' || e.outcome === 'pending')
        .map((e) => ({ ...e, legsKnown: true, points: simPoints(e) }));
      const shown = filter === 'rewarded' ? all.filter((e) => e.outcome === 'cameBack') : all;
      const start = cursor ?? 0;
      const end = start + HISTORY_PAGE;
      return {
        entries: shown.slice(start, end),
        summary: {
          swaps: all.length,
          cameBackUsdc: all.reduce((sum, e) => sum + e.rewardUsdc, 0),
          swappedUsd: all.reduce((sum, e) => sum + e.swapUsd, 0),
          points: sumPoints(all.map((e) => e.points?.value ?? '0.00')),
        },
        next: end < shown.length ? end : null,
      };
    },
  };
};
