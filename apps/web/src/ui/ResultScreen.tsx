import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { fmt, money, oddsText } from '../format';
import { shapeById, type ShapeId } from '../engine/rewards';
import { engine } from '../engine';
import { noPoints, pointsText } from '../engine/points';
import type { EntryPoints, Quote, SwapResult } from '../engine/types';
import { SHOW_POINTS } from '../features';
import { FADE_APP_URL } from '../fadeLinks';
import { shareOnX, useShareCard } from './ShareCardSheet';
import { REWARD_FEE } from './SwapScreen';

interface Props {
  quote: Quote;
  /** The share the swap uses and its odds, from the plan it was sent with: null when not known. */
  shape: ShapeId | null;
  odds: number | null;
  result: SwapResult | null;
  /** The buyer: his points are read from Fade's index until they are counted, and linked to. */
  owner?: string | null;
  onDone: () => void;
}

const POINTS_COUNT_MS = 700;
/** While its points are pending, the entry is read again from Fade's index this often, at most POINTS_TRIES times (the index answers `s-maxage=15`). */
export const POINTS_EVERY_MS = 5_000;
export const POINTS_TRIES = 24;

/** The wallet's page in the Fade app's Points, on this build's network. */
export const pointsPageUrl = (owner: string | null | undefined): string => `${FADE_APP_URL}/points${owner ? `/${owner}` : ''}`;
/** The link to it, under the points. */
export const POINTS_LINK = 'Your points on Fade';
/** Beside points the index has not counted yet: they count once the entry's result is in Fade's index. */
export const POINTS_PENDING = 'pending';

/** The receipt line of the share the swap carries and its odds (before 9 December 2026, "Your share"). */
export const REWARD_CHANCE = 'Reward chance';
/**
 * Under "Checking your reward chance…": what the wait is, calmly. The result follows Fade's reveal,
 * a few seconds after the swap since Alpenglow finalizes in under a second (10 December 2026).
 */
export const RESULT_WAIT = 'Your swap is done. The result usually shows in a few seconds.';

/** "25% back, 1 in 26.4", or null when the share or its odds are not known yet. */
export const chanceText = (shape: ShapeId | null, odds: number | null): string | null =>
  shape !== null && odds !== null ? `${shapeById(shape).longLabel}, 1 in ${oddsText(odds)}` : null;

const Check = () => (
  <svg aria-hidden="true" width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="var(--bg)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
    <g className="check-first">
      <path className="check-path" pathLength={1} d="M3.5 12.5l5 5L19.5 6.5" />
    </g>
    <path className="check-second" pathLength={1} d="M11.5 15.5l2 2L24 6.5" />
  </svg>
);

/** The figure counted up from 0, in hundredths, then shown exactly as the index gives it ("1,240.50"). */
const useCountUp = (target: string | null, delayMs: number): string => {
  const [shown, setShown] = useState<string>('0.00');
  useEffect(() => {
    if (target === null) return;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setShown(pointsText(target));
      return;
    }
    const cents = Math.round(Number(target) * 100);
    const start = performance.now() + delayMs;
    let frame = requestAnimationFrame(function step(now) {
      const k = Math.max(0, Math.min(1, (now - start) / POINTS_COUNT_MS));
      setShown(k < 1 ? (Math.round(cents * (1 - (1 - k) ** 3)) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : pointsText(target));
      if (k < 1) frame = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(frame);
  }, [target, delayMs]);
  return shown;
};

/**
 * The entry's points: the result's own (its protocol share, pending), then Fade's index's, read
 * again while they are pending and the result is in, until the index counts them or says none.
 */
export const useEntryPoints = (result: SwapResult | null, owner: string | null | undefined): EntryPoints | null => {
  const [points, setPoints] = useState<EntryPoints | null>(result?.points ?? null);
  useEffect(() => setPoints(result?.points ?? null), [result]);
  const id = result?.id;
  const waiting = SHOW_POINTS && !!owner && !!result?.resolved && !result.returned && !!result.points?.pending && !!engine.entryPoints;
  useEffect(() => {
    if (!waiting || !owner || !id) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async (tries: number) => {
      const got = await engine.entryPoints!(owner, id).catch(() => undefined);
      if (stopped) return;
      if (got !== undefined) setPoints(got);
      if ((got === undefined || got?.pending) && tries + 1 < POINTS_TRIES) timer = setTimeout(() => read(tries + 1), POINTS_EVERY_MS);
    };
    timer = setTimeout(() => read(0), POINTS_EVERY_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [waiting, owner, id]);
  return points;
};

const outcomeText = (result: SwapResult, points: EntryPoints | null) => {
  if (!result.resolved) return 'Result pending.';
  if (result.returned) return 'Entry returned';
  if (result.rewarded) return `+${money(result.rewardUsdc)} USDC`;
  return SHOW_POINTS && !noPoints(points) ? 'Points only' : 'No reward';
};

export const ResultScreen = ({ quote: q, shape: shapeId, odds, result, owner, onDone }: Props) => {
  const chance = result ? chanceText(result.shape, result.odds) : chanceText(shapeId, odds);
  const received = `${fmt(q.outAmount, q.receive.displayDecimals)} ${q.receive.symbol}`;
  const settledOnMount = useRef(result !== null).current;
  const won = result?.rewarded ?? false;
  const entryPoints = useEntryPoints(result, owner);
  const hasPoints = SHOW_POINTS && !!result && !noPoints(entryPoints);
  // without points, only a swap that came back has something to share
  const shareable = won || hasPoints;
  const settleDelay = settledOnMount ? 650 : 0;
  const points = useCountUp(hasPoints ? entryPoints!.value : null, settleDelay + (won ? 600 : 100));
  const shareCard = useShareCard();
  const flipRef = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const flip = flipRef.current;
    if (!won || !flip) return;
    const width = (selector: string) => `${flip.querySelector(selector)?.getBoundingClientRect().width ?? 0}px`;
    flip.style.setProperty('--word-from', width('.word-front'));
    flip.style.setProperty('--word-to', width('.word-back'));
  }, [won]);

  const openCard = () => {
    if (!result) return;
    shareCard.open(
      { rewardUsdc: result.rewardUsdc, points: hasPoints ? entryPoints!.value : null, swapUsd: result.quote.usd, shape: result.shape, odds: result.odds, proofUrl: result.proofUrl, at: Date.now() },
      result.id.slice(0, 8),
    );
  };

  return (
    <>
      <div
        className={`result-hero${result ? ' settled' : ''}${won ? ' won' : ''}`}
        style={{ '--settle-delay': `${settleDelay}ms` } as CSSProperties}
      >
        <div className="result-icon">
          <span className="result-circle">
            <Check />
          </span>
          {won && (
            <span aria-hidden="true">
              <span className="ring" />
              <span className="ring second" />
            </span>
          )}
        </div>
        <h1 className="result-title reveal reveal-1">
          Swap{' '}
          <span className="word-flip" ref={flipRef}>
            <span className="word-front" aria-hidden={won}>
              successful
            </span>
            <span className="word-back" aria-hidden={!won}>
              rewarded
            </span>
          </span>
        </h1>
        <div className="result-amount reveal reveal-2">+{received}</div>
        {won && result && (
          <div className="result-reward">
            <div>+{money(result.rewardUsdc)} USDC</div>
          </div>
        )}
        {SHOW_POINTS && hasPoints && (
          <div className="result-points">
            <div>
              <span>+{points} points</span>
              {entryPoints!.pending && <small className="result-points-state"> · {POINTS_PENDING}</small>}
            </div>
          </div>
        )}
        {!settledOnMount && (
          <div className="result-pending reveal reveal-3" role="status">
            <div>
              <span className="result-pending-line">
                <span className="spinner" aria-hidden="true" />
                Checking your reward chance…
              </span>
              {!result && <span className="result-wait">{RESULT_WAIT}</span>}
            </div>
          </div>
        )}
      </div>

      <div className="receipt reveal reveal-4">
        <div>
          <span>Swap</span>
          <span>
            {fmt(q.inAmount, q.pay.displayDecimals)} {q.pay.symbol} → {received}
          </span>
        </div>
        {result && (
          <div>
            <span>{REWARD_FEE}</span>
            <span>{money(result.costUsdc)} USDC</span>
          </div>
        )}
        <div>
          <span>{REWARD_CHANCE}</span>
          {/* never a share or odds not known yet: a placeholder until they are */}
          {chance !== null ? <span>{chance}</span> : <span className="skeleton-bar" aria-label="Not known yet" />}
        </div>
        <div>
          <span>Reward</span>
          <span className={won ? 'receipt-won' : result ? 'muted' : undefined}>
            {result ? outcomeText(result, entryPoints) : 'Checking…'}
            {result?.proofUrl && (
              <>
                {' · '}
                <a href={result.proofUrl} target="_blank" rel="noopener noreferrer">
                  View
                </a>
              </>
            )}
          </span>
        </div>
        {SHOW_POINTS && hasPoints && (
          <div>
            <span>Points</span>
            <span>
              <a href={pointsPageUrl(owner)} target="_blank" rel="noopener noreferrer">
                {POINTS_LINK}
              </a>
            </span>
          </div>
        )}
      </div>

      <div className="actions reveal reveal-5">
        {shareable && result && (
          <>
            <button className="main-button" onClick={openCard} disabled={shareCard.making}>
              {shareCard.making && <span className="spinner" aria-hidden="true" />}
              Share card
            </button>
            <button className="secondary-button" onClick={() => shareOnX({ rewardUsdc: result.rewardUsdc, points: hasPoints ? entryPoints!.value : null })}>
              Share on X
            </button>
          </>
        )}
        <button className={shareable ? 'secondary-button' : 'main-button'} onClick={onDone} disabled={!result}>
          Done
        </button>
      </div>
      {shareCard.sheet}
    </>
  );
};
