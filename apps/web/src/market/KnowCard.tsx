// "Know before you swap" (CoinGecko x Superteam "Long Tail" hackathon):
// a short card about the token the buyer is about to receive, from CoinGecko's aggregated market
// and GeckoTerminal's on-chain endpoints, read through Fade Swap’s Worker (its market context route,
// apps/api src/coingecko/): its price and 24 h change, market cap, liquidity, 24 h volume, holders,
// how much the ten largest holders hold, GeckoTerminal's score, a one-day sparkline, and whether the
// market moved since the quote. A long-tail token CoinGecko does not price shows its on-chain price.
//
// Display only: nothing here feeds a quote, a check before signing, eligibility or an entry; the
// swap screen renders it and reads nothing back (market/isolation.test.ts). Off (CoinGecko off, its
// key rejected, the card failing), it shows the token's address and Jupiter's check only, with no
// CoinGecko attribution; with no market Worker at all (a build without one), nothing.
//
// Motion: the card rises in, a skeleton shimmers while it loads, the numbers ease to their value,
// the tiles follow one another, the holders' bar grows, the sparkline draws; none of it under
// prefers-reduced-motion (styles.css `.kbys`). Very little text.
//
// Where (founder's test, 14 December 2026): on a phone the swap's own controls come first and stay
// on the first screen, so the card sits under the swap button; from 1280 px it is the open aside
// beside the swap. Under the button (every phone, and desktop widths below 1280 px) it opens expanded
// (founder, 15 December 2026); its chevron closes it to one summary line (the price and its 24 h
// change), and the buyer's own choice holds, across resizes too, until the page reloads.
// It is the swap screen's one place for market data: the price shows once, here.
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { Token } from '../engine/types';
import { compact, fmt, shortAddress } from '../format';
import { TokenIcon } from '../ui/TokenIcon';
import type { MarketChart, MarketContext } from './api';
import { Attribution, changeLabel, usdPrice } from './Market';
import { standInFor } from './standIn';
import { useChart, useTokenContext, type ContextState } from './store';

/** From this share held by the ten largest holders, the bar turns amber with a short note (advice only). */
export const CONCENTRATED_PCT = 50;
/** From this move of the market price since the quote, the card says so. */
export const MOVED_PCT = 0.5;

/** The token as the page lists it (Jupiter's name, logo and check): nothing of it comes from CoinGecko. */
export type CardToken = Token;

const reducedMotion = () => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/** `value`, eased from the one shown before over `ms` (ease-out); at once under reduced motion or on the server. */
export const useEased = (value: number | null, ms = 650): number | null => {
  const [shown, setShown] = useState(value);
  const from = useRef(value);
  useEffect(() => {
    const start = from.current;
    from.current = value;
    if (value === null || start === null || start === value || reducedMotion() || typeof requestAnimationFrame === 'undefined') return setShown(value);
    let raf = 0;
    const t0 = performance.now();
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / ms);
      const e = 1 - (1 - k) ** 3;
      setShown(start + (value - start) * e);
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value, ms]);
  return shown;
};

const usd = (n: number) => `$${compact(n)}`;

/** A number that eases to its value, formatted by `format`; a dash when unknown. */
const Eased = ({ value, format }: { value: number | null; format: (n: number) => string }) => {
  const shown = useEased(value);
  return <>{shown === null ? '-' : format(shown)}</>;
};

const Check = () => (
  <svg className="kbys-check" aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
    <path d="M5 12.5l4.5 4.5L19 7.5" />
  </svg>
);

const Logo = ({ token, size }: { token: CardToken; size: number }) => (
  <span className="kbys-logo" aria-hidden="true">
    <TokenIcon token={token} size={size} />
  </span>
);

const W = 120;
const H = 32;

/** The one-day line, drawn in (styles.css), its end dot pulsing once. */
export const CardSparkline = ({ chart }: { chart: MarketChart }) => {
  const lo = Math.min(...chart.points);
  const hi = Math.max(...chart.points);
  const span = hi - lo || 1;
  const step = W / (chart.points.length - 1);
  const xy = chart.points.map((p, i) => [i * step, H - 2 - ((p - lo) / span) * (H - 4)] as const);
  const d = xy.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join(' ');
  const up = chart.points[chart.points.length - 1]! >= chart.points[0]!;
  const [lx, ly] = xy[xy.length - 1]!;
  return (
    <svg className={`kbys-spark ${up ? 'up' : 'down'}`} width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Price over the last 24 hours">
      <path d={`${d} L${W} ${H} L0 ${H} Z`} className="kbys-spark-fill" />
      <path d={d} pathLength={1} className="kbys-spark-line" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={lx} cy={ly} r="2.4" className="kbys-spark-dot" fill="currentColor" />
    </svg>
  );
};

const Tile = ({ label, i, children }: { label: string; i: number; children: ReactNode }) => (
  <div className="kbys-tile" style={{ ['--i' as string]: i }}>
    <span className="kbys-tile-label">{label}</span>
    <span className="kbys-tile-value">{children}</span>
  </div>
);

/** The ten largest holders' share, as a bar that grows in; amber with a note from CONCENTRATED_PCT. */
export const HoldersBar = ({ pct }: { pct: number }) => {
  const high = pct >= CONCENTRATED_PCT;
  return (
    <div className={`kbys-holders${high ? ' high' : ''}`}>
      <div className="kbys-holders-row">
        <span>Top 10 holders</span>
        <span className="kbys-mono">
          <Eased value={pct} format={(n) => `${fmt(n, 0)}%`} />
        </span>
      </div>
      <div className="kbys-bar" role="img" aria-label={`The 10 largest holders hold ${fmt(pct, 0)}% of the supply`}>
        <span style={{ ['--pct' as string]: `${Math.min(100, Math.max(0, pct))}%` }} />
      </div>
      {high && <span className="kbys-note">Concentrated supply. Advice only.</span>}
    </div>
  );
};

/** From this width the card is the swap's open aside (styles.css); under it, a card under the swap button that opens and closes. */
export const ASIDE_QUERY = '(min-width: 1280px)';

const asideQuery = () => (typeof window !== 'undefined' && window.matchMedia ? window.matchMedia(ASIDE_QUERY) : null);
const subscribeAside = (on: () => void) => {
  const q = asideQuery();
  q?.addEventListener('change', on);
  return () => q?.removeEventListener('change', on);
};
/** Whether the screen is wide enough for the aside; false on the server and in the tests. */
export const useAside = (): boolean =>
  useSyncExternalStore(
    subscribeAside,
    () => !!asideQuery()?.matches,
    () => false,
  );

export interface KnowCardViewProps {
  token: CardToken;
  state: ContextState;
  chart: MarketChart | null;
  /** The mainnet token whose data stands for a devnet one ("SOL"), or null (market/standIn.ts). */
  standIn: string | null;
  /** The market price's move since the quote, percent, or null. */
  movedPct: number | null;
  open: boolean;
  onToggle: () => void;
  /** `aside`: beside the swap, always open; `inline`: under the swap button, open by default, closing to one line (default `aside`). */
  layout?: 'aside' | 'inline';
}

const summaryOf = (c: MarketContext): string =>
  [c.liquidityUsd !== null ? `Liquidity ${usd(c.liquidityUsd)}` : null, c.top10Pct !== null ? `Top 10 hold ${fmt(c.top10Pct, 0)}%` : null]
    .filter(Boolean)
    .join(' · ');

/**
 * The inline card's closed line: the price and its 24 h change (the stand-in named first, so that its
 * numbers are never read as the devnet token's). Only when CoinGecko has one of them.
 */
const PriceLine = ({ c, standIn }: { c: MarketContext; standIn: string | null }) => {
  const change = c.change24hPct;
  return (
    <span className="kbys-line">
      {standIn && <span>Mainnet {standIn} · </span>}
      {c.priceUsd !== null && (
        <span className="kbys-line-price kbys-mono">
          <Eased value={c.priceUsd} format={usdPrice} />
        </span>
      )}
      {change !== null && <span className={`kbys-change ${change >= 0 ? 'up' : 'down'}`}>{changeLabel(change)} 24 h</span>}
    </span>
  );
};

/** The card as the state says; pure, for the tests. */
export const KnowCardView = ({ token, state, chart, standIn, movedPct, open: asked, onToggle, layout = 'aside' }: KnowCardViewProps) => {
  if (state.kind === 'none') return null;
  const addr = shortAddress(token.mint);

  if (state.kind === 'off')
    return (
      <section className="kbys kbys-off" aria-label={`About ${token.symbol}`} data-state={state.reason}>
        <div className="kbys-head-static">
          <Logo token={token} size={28} />
          <span className="kbys-head-text">
            <span className="kbys-name">
              {token.name} · {addr}
            </span>
            <span className="kbys-sub">
              {token.verified && (
                <>
                  <Check /> Verified on Jupiter.{' '}
                </>
              )}
              Check the address before you swap.
            </span>
          </span>
        </div>
        {state.reason === 'key_rejected' && <p className="kbys-paused">Market data back at 00:00 UTC.</p>}
      </section>
    );

  const c = state.kind === 'ok' ? state.context : null;
  const loading = state.kind === 'loading';
  const change = c?.change24hPct ?? null;
  const inline = layout === 'inline';
  // the aside has nothing to open: it is the screen's side column
  const open = inline ? asked : true;
  const summary = c ? [standIn ? `Mainnet ${standIn}` : null, summaryOf(c) || `${token.symbol} · ${addr}`].filter(Boolean).join(' · ') : null;
  const headText = (
    <>
      <Logo token={token} size={28} />
      <span className="kbys-head-text">
        <span className="kbys-title">Know before you swap</span>
        <span className="kbys-sub">
          {/* closed under the swap: the price, which the open card shows below instead (never twice) */}
          {!c ? (
            <span className="kbys-shimmer kbys-shimmer-line" />
          ) : inline && !open && (c.priceUsd !== null || c.change24hPct !== null) ? (
            <PriceLine c={c} standIn={standIn} />
          ) : (
            summary
          )}
        </span>
      </span>
    </>
  );
  return (
    <section className={`kbys kbys-${layout}${loading ? ' loading' : ''}`} aria-label="Know before you swap" aria-busy={loading ? 'true' : undefined} data-state={loading ? 'loading' : state.kind === 'ok' && state.partial ? 'partial' : 'ok'}>
      {inline ? (
        <button type="button" className="kbys-head" aria-expanded={open} onClick={onToggle}>
          {headText}
          <svg className="kbys-chevron" aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M6 9l6 6 6-6" />
          </svg>
        </button>
      ) : (
        // the aside has nothing to open: a plain head, not a button that would do nothing (keyboard included)
        <div className="kbys-head">{headText}</div>
      )}
      <div className={`kbys-body${open ? ' open' : ''}`} inert={!open} aria-hidden={open ? undefined : 'true'}>
        <div className="kbys-body-inner">
          <div className="kbys-token">
            <span className="kbys-token-text">
              <span className="kbys-name">
                {/* the symbol never alone on a line when the name wraps (the desktop aside) */}
                {token.name}{'\u00a0·\u00a0'}{token.symbol}
              </span>
              <span className="kbys-sub">
                {token.verified && (
                  <>
                    <Check /> Verified ·{' '}
                  </>
                )}
                {addr}
              </span>
            </span>
            {standIn && <span className="kbys-chip">Mainnet {standIn} data</span>}
          </div>

          <div className="kbys-price-row">
            <span className="kbys-price-block">
              <span className="kbys-price kbys-mono">{c ? <Eased value={c.priceUsd} format={usdPrice} /> : <span className="kbys-shimmer kbys-shimmer-price" />}</span>
              <span className="kbys-price-meta">
                {loading && <span className="kbys-shimmer kbys-shimmer-meta" />}
                {change !== null && <span className={`kbys-change ${change >= 0 ? 'up' : 'down'}`}>{changeLabel(change)} 24 h</span>}
                {c?.priceSource === 'onchain' && <span className="kbys-chip kbys-chip-soft">On-chain price</span>}
              </span>
            </span>
            {chart ? <CardSparkline chart={chart} /> : <span className={`kbys-spark-slot${loading ? ' kbys-shimmer' : ''}`} />}
          </div>

          <div className="kbys-tiles">
            <Tile label="Market cap" i={0}>
              {c ? <Eased value={c.marketCapUsd ?? c.fdvUsd} format={usd} /> : <span className="kbys-shimmer kbys-shimmer-value" />}
            </Tile>
            <Tile label="Liquidity" i={1}>
              {c ? <Eased value={c.liquidityUsd} format={usd} /> : <span className="kbys-shimmer kbys-shimmer-value" />}
            </Tile>
            <Tile label="24 h volume" i={2}>
              {c ? <Eased value={c.volume24hUsd} format={usd} /> : <span className="kbys-shimmer kbys-shimmer-value" />}
            </Tile>
            <Tile label="Holders" i={3}>
              {c ? <Eased value={c.holders} format={(n) => compact(Math.round(n))} /> : <span className="kbys-shimmer kbys-shimmer-value" />}
            </Tile>
          </div>

          {c?.top10Pct != null ? <HoldersBar pct={c.top10Pct} /> : loading ? <span className="kbys-shimmer kbys-shimmer-bar" /> : null}

          <div className="kbys-foot">
            {loading && <span className="kbys-shimmer kbys-shimmer-foot" />}
            {c?.score != null && (
              <span className="kbys-score" title="GeckoTerminal score, 0 to 100">
                GT score <b className="kbys-mono">{fmt(c.score, 0)}</b>
              </span>
            )}
            {movedPct !== null && Math.abs(movedPct) >= MOVED_PCT && (
              <span className="kbys-moved" role="note">
                Since your quote {changeLabel(movedPct)}
              </span>
            )}
          </div>
        </div>
      </div>
      {/* outside the part that closes: CoinGecko is credited wherever its numbers show, the closed line too */}
      {c ? <Attribution /> : loading && <span className="kbys-attribution-slot" aria-hidden="true" />}
    </section>
  );
};

/** The market price when the quote came, and its move since, while the same quote stands. */
const useMovedSinceQuote = (quoteKey: string | null, price: number | null): number | null => {
  const at = useRef<{ key: string; price: number } | null>(null);
  if (quoteKey === null) at.current = null;
  else if (price !== null && at.current?.key !== quoteKey) at.current = { key: quoteKey, price };
  if (!at.current || price === null) return null;
  return (price / at.current.price - 1) * 100;
};

/**
 * The card for the token the buyer receives (`token`); `quoteKey` names the quote shown (null
 * without one), for "Since your quote". Rendered by the swap screen after its swap button: beside
 * the swap, open, from 1280 px (styles.css); under the button, below, open too until the buyer
 * closes it to its price line.
 */
export const KnowBeforeYouSwap = ({ token, quoteKey }: { token: CardToken; quoteKey: string | null }) => {
  const stand = standInFor(token.mint);
  const state = useTokenContext(stand.mint);
  const chart = useChart(stand.mint);
  const aside = useAside();
  // Under the swap button the card opens expanded (founder, 15 December 2026). The aside ignores it,
  // so the buyer's own close or open, kept here, holds when the screen crosses 1280 px and back.
  const [open, setOpen] = useState(true);
  const price = state.kind === 'ok' ? state.context.priceUsd : null;
  const moved = useMovedSinceQuote(quoteKey ? `${token.mint}:${quoteKey}` : null, price);
  // Beside the swap (from 1280 px) the swap column moves to the group's left edge while a card is
  // there (styles.css): once one has shown (the skeleton from the first paint), a market Worker that
  // turns out unreachable leaves an empty marker in its place, so that the column the buyer may be
  // typing in does not jump 210 px back to the centre. A page that never showed a card stays centred.
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (state.kind !== 'none') setShown(true);
  }, [state.kind]);
  if (state.kind === 'none' && shown && aside) return <div className="kbys-gone" aria-hidden="true" />;
  return (
    // keyed by the token: a new token's card rises in afresh
    <KnowCardView key={token.mint} token={token} state={state} chart={state.kind === 'ok' ? chart : null} standIn={stand.symbol} movedPct={moved} open={open} onToggle={() => setOpen((o) => !o)} layout={aside ? 'aside' : 'inline'} />
  );
};
