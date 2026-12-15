import { useEffect, useState, type ReactNode } from 'react';
import { compact, fmt, money, oddsText, timeAgo } from '../format';
import { engine } from '../engine';
import { shapeById } from '../engine/rewards';
import type { HistoryEntry, HistoryFilter, HistorySummary } from '../engine/types';
import { noPoints, pointsText } from '../engine/points';
import { SHOW_POINTS } from '../features';
import { POINTS_PENDING, pointsPageUrl } from './ResultScreen';
import { useShareCard } from './ShareCardSheet';

interface Props {
  owner: string;
  onBack: () => void;
  /** The page's footer: it ends the list, which scrolls inside the screen's height (App.tsx). */
  footer?: ReactNode;
}

const DAY_MS = 86_400_000;

const dayLabel = (at: number, now = Date.now()): string => {
  const startOfToday = new Date(now).setHours(0, 0, 0, 0);
  if (at >= startOfToday) return 'Today';
  if (at >= startOfToday - DAY_MS) return 'Yesterday';
  return new Date(at).toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' });
};

const groupByDay = (entries: HistoryEntry[]) => {
  const groups: { label: string; entries: HistoryEntry[] }[] = [];
  for (const e of entries) {
    const label = dayLabel(e.at);
    const last = groups[groups.length - 1];
    if (last?.label === label) last.entries.push(e);
    else groups.push({ label, entries: [e] });
  }
  return groups;
};

/** The entry's points from Fade's index, pending until it counts them; nothing where it lists none. */
const Points = ({ entry }: { entry: HistoryEntry }) =>
  SHOW_POINTS &&
  !noPoints(entry.points) && (
    <span className="history-points">
      +{pointsText(entry.points!.value)} points{entry.points!.pending && <span className="history-points-state"> · {POINTS_PENDING}</span>}
    </span>
  );

const Outcome = ({ entry }: { entry: HistoryEntry }) => {
  switch (entry.outcome) {
    case 'cameBack':
      return (
        <>
          <span className="history-outcome won">+{money(entry.rewardUsdc)} USDC</span>
          <Points entry={entry} />
        </>
      );
    case 'didNotComeBack':
      // without points, the plain result, as the result screen says it
      return SHOW_POINTS && !noPoints(entry.points) ? <Points entry={entry} /> : <span className="history-outcome muted">No reward</span>;
    case 'pending':
      return <span className="history-outcome pending">Checking your reward chance…</span>;
    case 'returned':
      return <span className="history-outcome muted">Entry returned</span>;
    default:
      return null;
  }
};

const Row = ({ entry, onShare, sharing }: { entry: HistoryEntry; onShare: () => void; sharing: boolean }) => {
  const choice = `${shapeById(entry.shape).longLabel}, 1 in ${oddsText(entry.odds)}`;
  const time = timeAgo(entry.at);
  return (
    <li className="history-row">
      <span className="history-main">
        <span className="history-swap">
          {entry.legsKnown
            ? `${fmt(entry.inAmount, entry.payDecimals)} ${entry.paySymbol} → ${fmt(entry.outAmount, entry.receiveDecimals)} ${entry.receiveSymbol}`
            : `Swap of ${money(entry.swapUsd)} USD`}
        </span>
        <span className="history-sub">
          {choice} ·{' '}
          {entry.proofUrl ? (
            <a href={entry.proofUrl} target="_blank" rel="noopener noreferrer" aria-label={`${time}, view transaction`}>
              {time}
            </a>
          ) : (
            time
          )}
        </span>
      </span>
      <span className="history-side">
        <Outcome entry={entry} />
      </span>
      {entry.outcome === 'cameBack' || (SHOW_POINTS && entry.outcome === 'didNotComeBack' && !noPoints(entry.points)) ? (
        <button className="history-share" onClick={onShare} disabled={sharing} aria-label="Share this swap">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 15V3M7.5 7.5 12 3l4.5 4.5" />
            <path d="M8 11H6a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6a2 2 0 0 0-2-2h-2" />
          </svg>
        </button>
      ) : (
        <span className="history-share" aria-hidden="true" />
      )}
    </li>
  );
};

export const HistoryScreen = ({ owner, onBack, footer }: Props) => {
  const [entries, setEntries] = useState<HistoryEntry[] | null>(null);
  const [summary, setSummary] = useState<HistorySummary | null>(null);
  const [next, setNext] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [filter, setFilter] = useState<HistoryFilter>('all');
  const shareCard = useShareCard();

  const load = async (cursor: number | null) => {
    setLoading(true);
    setFailed(false);
    try {
      const page = await engine.history(owner, cursor, filter);
      setEntries((prev) => (cursor === null ? page.entries : [...(prev ?? []), ...page.entries]));
      setSummary(page.summary);
      setNext(page.next);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setEntries(null);
    setNext(null);
    load(null);
  }, [owner, filter]);

  const openCard = (e: HistoryEntry) =>
    shareCard.open({ rewardUsdc: e.rewardUsdc, points: noPoints(e.points) ? null : e.points!.value, swapUsd: e.swapUsd, shape: e.shape, odds: e.odds, proofUrl: e.proofUrl, at: e.at }, e.id.slice(0, 8));

  return (
    <>
      <div className="history-head">
        <button className="back-button" onClick={onBack} aria-label="Back to swap">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M19 12H5M11 6l-6 6 6 6" />
          </svg>
          Back
        </button>
        <h1 className="history-title">History</h1>
      </div>

      {summary && summary.swaps > 0 && (
        <div className="history-summary stats-figures">
          <span>
            <span className="stats-value">{compact(summary.swaps)}</span>
            <span className="stats-label">swaps</span>
          </span>
          <span>
            <span className="stats-value">{compact(summary.swappedUsd)} USD</span>
            <span className="stats-label">swapped</span>
          </span>
          <span>
            <span className="stats-value won">{compact(summary.cameBackUsdc)} USDC</span>
            <span className="stats-label">rewarded</span>
          </span>
          {SHOW_POINTS && summary.points !== null && (
            <a className="history-points-total" href={pointsPageUrl(owner)} target="_blank" rel="noopener noreferrer" aria-label={`${pointsText(summary.points)} points, open your points on Fade`}>
              <span className="stats-value points">{Number(summary.points) >= 1000 ? compact(Number(summary.points)) : pointsText(summary.points)}</span>
              <span className="stats-label">points</span>
            </a>
          )}
        </div>
      )}

      {summary && summary.swaps > 0 && (
        <div className="history-filter" role="group" aria-label="Show">
          {(['all', 'rewarded'] as const).map((f) => (
            <button key={f} type="button" aria-pressed={filter === f} onClick={() => setFilter(f)}>
              {f === 'all' ? 'All swaps' : 'Rewarded'}
            </button>
          ))}
        </div>
      )}

      <div className="history-scroll">
        {entries === null && !failed && (
          <div className="history-empty">
            <span className="spinner" aria-hidden="true" /> Loading your swaps…
          </div>
        )}
        {entries !== null && entries.length === 0 && (
          <div className="history-empty">
            {filter === 'rewarded' ? (
              <>
                <span>No rewarded swaps yet.</span>
                <span className="muted">Rewarded swaps will show here.</span>
              </>
            ) : (
              <>
                <span>No swaps yet.</span>
                <span className="muted">Your swaps and their rewards will show here.</span>
              </>
            )}
          </div>
        )}
        {entries !== null && entries.length > 0 && (
          <div className="history-list">
            {groupByDay(entries).map((g) => (
              <section key={g.label} className="history-day">
                <h2 className="history-day-title">{g.label}</h2>
                <ul>
                  {g.entries.map((e) => (
                    <Row key={e.id} entry={e} onShare={() => openCard(e)} sharing={shareCard.making} />
                  ))}
                </ul>
              </section>
            ))}
          </div>
        )}
        {failed && (
          <div className="history-empty" role="alert">
            <span>Could not load your history.</span>
            <button className="link-button" onClick={() => load(entries === null ? null : next)}>
              Try again
            </button>
          </div>
        )}
        {next !== null && !failed && (
          <button className="secondary-button" onClick={() => load(next)} disabled={loading}>
            {loading && <span className="spinner" aria-hidden="true" />}
            Load more
          </button>
        )}
        {footer}
      </div>
      {shareCard.sheet}
    </>
  );
};
