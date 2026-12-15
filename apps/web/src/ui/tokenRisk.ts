// What a token picked for a swap carries as a risk, said before it is used (founders, 15 December
// 2026; docs/product-definition.md D18): Fade Swap forbids no token it can move; a token flagged by
// Jupiter, not verified on it, with low liquidity or a transfer fee above 5 % opens a short sheet
// once per token per session (ui/RiskSheet.tsx), and keeps a small tag in the picker and on the
// swap screen. Display only: nothing here decides a quote, a check before signing or an entry.
//
// Whether the sheet opens is decided from Jupiter's data, which the picker always has (its verified
// mark, its flag, its liquidity, the Worker's Token-2022 summary): never from market data, which may
// be off. CoinGecko's and GeckoTerminal's numbers (market/store.ts `useTokenContext`) only add rows
// to the sheet when the Worker serves them.
import { HIGH_TRANSFER_FEE_BPS } from '../engine/token2022';
import { LIQUIDITY_THRESHOLD_USD } from '../engine/jupiterTokens';
import type { Token } from '../engine/types';
import type { MarketContext } from '../market/api';
import { compact, feePct, fmt } from '../format';

/** Under this liquidity, USD, a token has low liquidity (the former eligibility threshold, O11). */
export const LOW_LIQUIDITY_USD = LIQUIDITY_THRESHOLD_USD;
/** A transfer fee above this, in force or scheduled, is high (D17). */
export const HIGH_FEE_BPS = HIGH_TRANSFER_FEE_BPS;
/** From this share held by the ten largest holders, percent, the row is amber (market/KnowCard.tsx `CONCENTRATED_PCT`). */
export const CONCENTRATED_TOP10_PCT = 50;
/** Under this many holders, the row is amber. */
export const FEW_HOLDERS = 1_000;
/** Under this GeckoTerminal score (0 to 100), the row is amber. */
export const LOW_SCORE = 30;

/**
 * A risk the token carries, strongest first: `flagged` (Jupiter flags it as suspicious, red),
 * `unverified` (not verified on Jupiter), `lowLiquidity` (under LOW_LIQUIDITY_USD, when its
 * liquidity is known), `highFee` (a Token-2022 transfer fee above 5 %, in force or scheduled), each
 * of which opens the sheet; `issuerControl` (a permanent delegate) is said in the sheet when it opens
 * for another reason, and otherwise keeps #82's quiet tag and sheet.
 */
export type RiskKind = 'flagged' | 'unverified' | 'lowLiquidity' | 'highFee' | 'issuerControl';
export type RiskTone = 'high' | 'warn' | 'info';

const TONE: Record<RiskKind, RiskTone> = { flagged: 'high', unverified: 'warn', lowLiquidity: 'warn', highFee: 'warn', issuerControl: 'info' };
const ORDER: readonly RiskKind[] = ['flagged', 'unverified', 'lowLiquidity', 'highFee', 'issuerControl'];

export const toneOf = (kind: RiskKind): RiskTone => TONE[kind];

/** The risks of `t`, strongest first, from Jupiter's data and the Worker's Token-2022 summary; none for the network's USDC. */
export const tokenRisks = (t: Token, usdcMint: string): RiskKind[] => {
  if (t.mint === usdcMint) return [];
  const e = t.extensions;
  const found = new Set<RiskKind>();
  if (t.flagged) found.add('flagged');
  if (!t.verified) found.add('unverified');
  // unknown liquidity is not said to be low: a pinned placeholder has none until the list answers
  if (t.liquidityUsd !== null && t.liquidityUsd < LOW_LIQUIDITY_USD) found.add('lowLiquidity');
  if (e && (e.transferFeeBps > HIGH_FEE_BPS || (e.transferFeeNextBps ?? 0) > HIGH_FEE_BPS)) found.add('highFee');
  if (e?.permanentDelegate) found.add('issuerControl');
  return ORDER.filter((k) => found.has(k));
};

/** Whether picking a token with these risks opens the sheet first: any risk but the issuer's control. */
export const asksFirst = (risks: readonly RiskKind[]): boolean => risks.some((k) => TONE[k] !== 'info');

/** The small tag the picker and the swap screen show for the strongest of these risks (a high fee has #82's own tag); null without one. */
export const riskTag = (risks: readonly RiskKind[]): { text: string; tone: 'high' | 'warn' } | null => {
  if (risks.includes('flagged')) return { text: 'Flagged', tone: 'high' };
  if (risks.includes('unverified')) return { text: 'Not verified', tone: 'warn' };
  if (risks.includes('lowLiquidity')) return { text: 'Low liquidity', tone: 'warn' };
  return null;
};

/** The sheet's title for `symbol`. */
export const riskTitle = (symbol: string): string => `Before you swap ${symbol}`;

/** A sum in USD as the Know before you swap card writes it (market/KnowCard.tsx): "$11.8k", "$4M", "$640". */
const usd = (n: number): string => `$${compact(n)}`;

/** One risk in plain words: a short title and the facts behind it. `priceImpactPct` is this swap's, when quoted. */
export const riskLine = (kind: RiskKind, t: Token, priceImpactPct: number | null = null): { title: string; text: string } => {
  const s = t.symbol;
  switch (kind) {
    case 'flagged':
      return { title: 'Flagged by Jupiter', text: `Jupiter’s token checks mark ${s} as suspicious. Compare its address below with the one its project publishes.` };
    case 'unverified':
      return { title: 'Not verified on Jupiter', text: `Anyone can create a token with any name and logo. Check that the address below is the one ${s}’s project publishes.` };
    case 'lowLiquidity': {
      // the figure itself is the Liquidity row's below (one source in the sheet: market data when served)
      const impact =
        priceImpactPct !== null
          ? ` On this swap, the price impact is ${priceImpactPct < 0.01 ? 'under 0.01%' : `${fmt(priceImpactPct, 2)}%`}.`
          : ' Check the price impact before you swap.';
      return {
        title: 'Low liquidity',
        text: `Under ${usd(LOW_LIQUIDITY_USD)} of liquidity, a small swap can move ${s}’s price.${impact}`,
      };
    }
    case 'highFee': {
      const e = t.extensions!;
      const now = e.transferFeeBps;
      const next = e.transferFeeNextBps ?? null;
      return now > HIGH_FEE_BPS
        ? { title: `High transfer fee: ${feePct(now)}`, text: `${s} charges a fee on every transfer, set by its issuer, not by Fade.` }
        : { title: `Transfer fee: ${feePct(next!)} soon`, text: `${s}’s fee on every transfer goes up to ${feePct(next!)} soon, set by its issuer, not by Fade.` };
    }
    case 'issuerControl':
      return { title: 'Issuer control', text: `${s}’s issuer can move or burn ${s} in any wallet.` };
  }
};

/** A row of the sheet's data: its label, its value, amber when past a threshold above. */
export type DataRow = { label: string; value: string; warn?: boolean };

/**
 * The data behind the risks, each row from the best source that knows it: CoinGecko and
 * GeckoTerminal (`market`, when the Worker serves it) or Jupiter's list and audit. Rows nobody knows
 * are left out. `listed` says whether CoinGecko lists the token (its own price) when market data is on.
 */
export const riskData = (t: Token, market: MarketContext | null): DataRow[] => {
  const a = t.audit ?? null;
  const rows: DataRow[] = [];
  const liquidity = market?.liquidityUsd ?? t.liquidityUsd;
  if (liquidity !== null && liquidity !== undefined) rows.push({ label: 'Liquidity', value: usd(liquidity), warn: liquidity < LOW_LIQUIDITY_USD });
  if (market?.volume24hUsd != null) rows.push({ label: '24h volume', value: usd(market.volume24hUsd) });
  const holders = market?.holders ?? a?.holders ?? null;
  if (holders !== null) rows.push({ label: 'Holders', value: fmt(holders, 0), warn: holders < FEW_HOLDERS });
  const top10 = market?.top10Pct ?? a?.topHoldersPct ?? null;
  if (top10 !== null) rows.push({ label: 'Top 10 holders hold', value: `${fmt(top10, 1)}%`, warn: top10 >= CONCENTRATED_TOP10_PCT });
  if (market?.score != null) rows.push({ label: 'GeckoTerminal score', value: `${fmt(market.score, 0)} of 100`, warn: market.score < LOW_SCORE });
  if (market?.priceSource) rows.push({ label: 'On CoinGecko', value: market.priceSource === 'aggregated' ? 'Listed' : 'Not listed' });
  // an issuer who keeps these is no risk by itself (USDC keeps both): amber only on a token not
  // verified or flagged, where frozen accounts or new supply are how a buyer gets stuck
  const doubtful = !t.verified || !!t.flagged;
  const authority = (label: string, disabled: boolean): DataRow => ({ label, value: disabled ? 'No' : 'Yes, by its issuer', ...(doubtful && !disabled ? { warn: true } : {}) });
  if (a?.mintAuthorityDisabled != null) rows.push(authority('More can be minted', a.mintAuthorityDisabled));
  if (a?.freezeAuthorityDisabled != null) rows.push(authority('Accounts can be frozen', a.freezeAuthorityDisabled));
  return rows;
};

// ---- once per token per session ----

const SEEN_KEY = 'swapback.riskSeen';

const readSeen = (): string[] => {
  try {
    const v: unknown = JSON.parse(sessionStorage.getItem(SEEN_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((m): m is string => typeof m === 'string') : [];
  } catch {
    return [];
  }
};

/** Whether the buyer already went on with this token's risks in this session (the tab's sessionStorage). */
export const riskSeen = (mint: string): boolean => readSeen().includes(mint);

/** The buyer went on with this token: its sheet does not open again on a pick in this session. */
export const markRiskSeen = (mint: string): void => {
  try {
    const seen = readSeen();
    if (!seen.includes(mint)) sessionStorage.setItem(SEEN_KEY, JSON.stringify([...seen, mint].slice(-200)));
  } catch {
    // storage can be unavailable (private mode, a WebView without it): the sheet then opens on each pick
  }
};
