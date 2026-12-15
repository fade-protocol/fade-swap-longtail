// The risks of a token the buyer picks, before it is used (founders, 15 December 2026;
// docs/product-definition.md D18): Fade Swap forbids no token it can move, and says what a token
// carries when it is picked. A small sheet, the screen's own sheet (its motion, its back key, its
// Escape, its focus kept inside): the token and its full address with a copy button, each risk in
// plain words with the fact behind it (ui/tokenRisk.ts), the data behind them from Jupiter and,
// when the Worker serves it, CoinGecko and GeckoTerminal, then two actions: go on with the token, or
// pick another. Wording about the token only, never about Fade.
//
// Market data is display only and never needed: off, the sheet shows Jupiter's data alone.
import { useId, useState } from 'react';
import type { Token } from '../engine/types';
import { Attribution } from '../market/Market';
import { useTokenContext } from '../market/store';
import { Sheet } from './Sheet';
import { TokenIcon } from './TokenIcon';
import { riskData, riskLine, riskTitle, toneOf, type RiskKind } from './tokenRisk';

/** The copy button's label for a moment after a copy. */
const COPIED_MS = 2_000;

const RiskIcon = ({ tone }: { tone: 'high' | 'warn' | 'info' }) =>
  tone === 'info' ? (
    <svg className="risk-icon" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <circle cx="12" cy="12" r="9.5" />
      <path d="M12 11v6" />
      <circle cx="12" cy="7.6" r="0.6" fill="currentColor" />
    </svg>
  ) : (
    <svg className="risk-icon" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 3.5 2.8 19.5h18.4L12 3.5Z" />
      <path d="M12 10v4.5" />
      <circle cx="12" cy="17" r="0.6" fill="currentColor" />
    </svg>
  );

interface Props {
  token: Token;
  risks: readonly RiskKind[];
  /** This swap's price impact, when the sheet is opened again from a quoted swap. */
  priceImpactPct?: number | null;
  /** Go on with the token (picked, or kept on the screen). */
  onContinue: () => void;
  /** Open the picker again on the token's side. */
  onPickAnother: () => void;
  /** Close, Escape, the back key or a tap outside: nothing changes. */
  onClose: () => void;
}

export const RiskSheet = ({ token, risks, priceImpactPct = null, onContinue, onPickAnother, onClose }: Props) => {
  const listId = useId();
  const [copied, setCopied] = useState(false);
  const context = useTokenContext(token.mint);
  const market = context.kind === 'ok' ? context.context : null;
  const rows = riskData(token, market);
  const high = risks.includes('flagged');

  const copy = () => {
    void navigator.clipboard
      ?.writeText(token.mint)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), COPIED_MS);
      })
      .catch(() => undefined);
  };

  return (
    <Sheet title={riskTitle(token.symbol)} className={`risk-sheet${high ? ' high' : ''}`} describedBy={listId} onClose={onClose}>
      <div className="risk-token">
        <TokenIcon token={token} size={32} />
        <div className="risk-token-text">
          <span className="risk-token-name">
            {token.symbol} <span className="risk-token-sub">{token.name}</span>
          </span>
          <span className="risk-address" translate="no">
            {token.mint}
          </span>
        </div>
        <button type="button" className="risk-copy" onClick={copy} aria-label={copied ? 'Address copied' : `Copy ${token.symbol}’s address`}>
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <ul className="risk-list" id={listId}>
        {risks.map((k) => {
          const line = riskLine(k, token, priceImpactPct);
          return (
            <li key={k} className={`risk-line ${toneOf(k)}`}>
              <RiskIcon tone={toneOf(k)} />
              <span>
                <strong>{line.title}.</strong> {line.text}
              </span>
            </li>
          );
        })}
      </ul>
      {rows.length > 0 && (
        <div className="fact-figures risk-data" aria-label={`${token.symbol} data`} role="group">
          {rows.map((r) => (
            <div key={r.label}>
              <span>{r.label}</span>
              <span className={r.warn ? 'warn' : undefined}>{r.value}</span>
            </div>
          ))}
        </div>
      )}
      {market && <Attribution />}
      <div className="sheet-actions risk-actions">
        <button type="button" className="main-button" onClick={onContinue}>
          Continue with {token.symbol}
        </button>
        <button type="button" className="secondary-button" onClick={onPickAnother}>
          Pick another token
        </button>
      </div>
    </Sheet>
  );
};
