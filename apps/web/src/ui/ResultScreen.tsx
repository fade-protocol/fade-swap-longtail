import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { fmt, money, oddsText } from '../format';
import { shapeById, type ShapeId } from '../engine/rewards';
import type { Quote, SwapResult } from '../engine/types';
import { SHOW_POINTS } from '../features';
import { shareOnX, useShareCard } from './ShareCardSheet';
import { REWARD_FEE } from './SwapScreen';

interface Props {
  quote: Quote;
  /** The share the swap uses and its odds, from the plan it was sent with: null when not known. */
  shape: ShapeId | null;
  odds: number | null;
  result: SwapResult | null;
  onDone: () => void;
}

const POINTS_COUNT_MS = 700;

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

const useCountUp = (target: number | null, delayMs: number) => {
  const [value, setValue] = useState(0);
  useEffect(() => {
    if (target === null) return;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setValue(target);
      return;
    }
    const start = performance.now() + delayMs;
    let frame = requestAnimationFrame(function step(now) {
      const k = Math.max(0, Math.min(1, (now - start) / POINTS_COUNT_MS));
      setValue(Math.round(target * (1 - (1 - k) ** 3)));
      if (k < 1) frame = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(frame);
  }, [target, delayMs]);
  return value;
};

const outcomeText = (result: SwapResult) => {
  if (!result.resolved) return 'Result pending.';
  if (result.returned) return 'Entry returned';
  if (result.rewarded) return `+${money(result.rewardUsdc)} USDC`;
  return SHOW_POINTS ? 'Points only' : 'No reward';
};

export const ResultScreen = ({ quote: q, shape: shapeId, odds, result, onDone }: Props) => {
  const chance = result ? chanceText(result.shape, result.odds) : chanceText(shapeId, odds);
  const received = `${fmt(q.outAmount, q.receive.displayDecimals)} ${q.receive.symbol}`;
  const settledOnMount = useRef(result !== null).current;
  const won = result?.rewarded ?? false;
  // without points, only a swap that came back has something to share
  const shareable = SHOW_POINTS ? (result?.points ?? 0) > 0 : won;
  const settleDelay = settledOnMount ? 650 : 0;
  const points = useCountUp(result?.points ?? null, settleDelay + (won ? 600 : 100));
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
      { rewardUsdc: result.rewardUsdc, points: result.points, swapUsd: result.quote.usd, shape: result.shape, odds: result.odds, proofUrl: result.proofUrl, at: Date.now() },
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
        {SHOW_POINTS && result && result.points > 0 && (
          <div className="result-points">
            <div>
              <span>+{points.toLocaleString('en-US')} points</span>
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
            {result ? outcomeText(result) : 'Checking…'}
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
      </div>

      <div className="actions reveal reveal-5">
        {shareable && result && (
          <>
            <button className="main-button" onClick={openCard} disabled={shareCard.making}>
              {shareCard.making && <span className="spinner" aria-hidden="true" />}
              Share card
            </button>
            <button className="secondary-button" onClick={() => shareOnX(result)}>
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
