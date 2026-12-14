import { compact, money, oddsText, timeAgo } from '../format';
import { FADE_APP_URL, FADE_DOCS_URL, FADE_SITE_URL, hostOf } from '../fadeLinks';
import { Chevron } from './Chevron';
import type { SentBackStats } from '../engine/types';

interface Props {
  stats: SentBackStats | null;
  showStats: boolean;
  showPromo: boolean;
}

export const Footer = ({ stats, showStats, showPromo }: Props) => (
  <>
    {showPromo && <hr className="section-divider" />}
    {showStats && stats && (
      <details className="stats">
        <summary>
          <span className="stats-figures">
            <span>
              <span className="stats-value">{compact(stats.sentBackUsdc)} USDC</span>
              <span className="stats-label">rewarded</span>
            </span>
            <span>
              <span className="stats-value">{compact(stats.swaps)}</span>
              <span className="stats-label">swaps</span>
            </span>
            <span>
              <span className="stats-value">{compact(stats.swappedUsd)} USD</span>
              <span className="stats-label">swapped</span>
            </span>
          </span>
          <Chevron />
        </summary>
        <div className="recent">
          <div className="recent-title">Recent rewards</div>
          {stats.recentRewards.length === 0 ? (
            <p className="muted">No reward yet.</p>
          ) : (
            <ul className="recent-list">
              {stats.recentRewards.map((r) => (
                <li key={r.id}>
                  <span className="recent-main">
                    <span className="recent-amount">+{money(r.rewardUsdc)} USDC</span>
                    <span className="recent-sub">
                      on a {money(r.swapUsd)} USD swap, 1 in {oddsText(r.odds)}
                    </span>
                  </span>
                  {r.proofUrl ? (
                    <a className="recent-time" href={r.proofUrl} target="_blank" rel="noopener noreferrer" aria-label={`${timeAgo(r.at)}, view transaction`}>
                      {timeAgo(r.at)}
                    </a>
                  ) : (
                    <span className="recent-time">{timeAgo(r.at)}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </details>
    )}
    {showPromo && (
      <a className="fade-strip" href={FADE_SITE_URL} target="_blank" rel="noopener noreferrer">
        <img className="fade-logo" src="/fade-mark.svg" alt="Fade" width="24" height="32" />
        <span className="fade-text">
          <span>Build with Fade</span>
          <span>Turn any transaction into a reward opportunity.</span>
        </span>
        <span className="fade-arrow" aria-hidden="true">
          →
        </span>
      </a>
    )}
    <footer className="site-footer">
      <nav className="footer-links" aria-label="Fade">
        <OutLink href={FADE_APP_URL}>Fade app</OutLink>
        <OutLink href={FADE_SITE_URL}>What is Fade?</OutLink>
        <OutLink href={FADE_DOCS_URL}>Docs</OutLink>
      </nav>
      <span className="footer-end">
        <span className="legal-links">
          <a href="/privacy">Privacy</a>
          <a href="/terms">Terms</a>
        </span>
        <a className="x-link" href="https://x.com/fade_labs" target="_blank" rel="noopener noreferrer" aria-label="Fade on X">
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
            <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
          </svg>
        </a>
      </span>
      <span className="footer-copy">© {new Date().getFullYear()} Fade · {import.meta.env.VITE_FADE_NETWORK === 'devnet' ? 'Devnet pool' : 'Routed by Jupiter'} · Rewards by Fade</span>
    </footer>
  </>
);

/** A link to one of Fade's sites, in a new tab; its name says which host it opens. */
const OutLink = ({ href, children }: { href: string; children: string }) => (
  <a href={href} target="_blank" rel="noopener noreferrer">
    {children}
    <span className="sr-only"> (opens {hostOf(href)} in a new tab)</span>
  </a>
);
