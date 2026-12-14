import { useEffect, useState } from 'react';
import { engine } from '../engine';
import type { Balances, Token } from '../engine/types';
import { heldText, money, shortAddress } from '../format';
import { Attribution, PickerChange, PickerPrice, usePickerMarket } from '../market/Market';
import { Sheet } from './Sheet';
import { TokenIcon } from './TokenIcon';
import { UNSUPPORTED_SHORT } from './WhySheet';
import { HELD_SHOWN, heldFirst, heldUsd, pickerSections } from './pickerOrder';

interface Props {
  title: string;
  popular: Token[] | null;
  popularError: boolean;
  selected: string;
  /** The balances to list beside each token (App's usable ones: none once a read of kept ones failed). */
  balances: Balances | null;
  /** The balances are those kept from the wallet's last visit, being read again: listed dimmed, marked as updating. */
  balancesUpdating: boolean;
  /** The tokens found in the wallet (engine `heldTokens`), with the others it holds listed first; none when not connected. */
  held?: Token[];
  onPick: (token: Token) => void;
  onClose: () => void;
}

type Search = { status: 'idle' } | { status: 'loading' } | { status: 'done'; tokens: Token[] } | { status: 'error' };

const SEARCH_DELAY_MS = 250;

/** A held token's value as listed: "≈ $12.30", "< $0.01" below a cent. */
export const heldValueText = (usd: number): string => (usd < 0.01 ? '< $0.01' : `≈ $${money(usd)}`);

export const TokenSheet = ({ title, popular, popularError, selected, balances, balancesUpdating, held = [], onPick, onClose }: Props) => {
  const [query, setQuery] = useState('');
  const [allHeld, setAllHeld] = useState(false);
  const [search, setSearch] = useState<Search>({ status: 'idle' });

  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) return setSearch({ status: 'idle' });
    setSearch({ status: 'loading' });
    let live = true;
    const timer = setTimeout(() => {
      engine
        .searchTokens(q)
        .then((tokens) => live && setSearch({ status: 'done', tokens }))
        .catch(() => live && setSearch({ status: 'error' }));
    }, SEARCH_DELAY_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query]);

  const searching = search.status !== 'idle';
  const sections = searching ? null : pickerSections(popular ?? [], held, balances);
  const heldList = sections ? (allHeld ? sections.held : sections.held.slice(0, HELD_SHOWN)) : [];
  const moreHeld = sections ? sections.held.length - heldList.length : 0;
  const rest = search.status === 'done' ? heldFirst(search.tokens, balances) : (sections?.rest ?? []);
  const list = [...heldList, ...rest];
  const market = usePickerMarket(list.map((t) => t.mint));
  const marketShown = !!market && list.some((t) => market[t.mint]);

  let note: string | null = null;
  if (search.status === 'loading') note = 'Searching…';
  else if (search.status === 'error') note = 'Search is unavailable right now. Try again.';
  else if (search.status === 'done' && list.length === 0) note = 'No token found.';
  else if (!searching && popularError) note = 'Tokens could not be loaded. Search still works.';
  else if (!searching && !popular) note = 'Loading tokens…';

  // a row of the held section (`inHeld`) shows its balance's value on the right, when the token has a price
  const row = (t: Token, inHeld: boolean) => {
    const value = inHeld ? heldUsd(t, balances) : null;
    // the right column: a tag, the held value, or the market's price and 24 h change
    const priced = t.mint !== selected && t.eligible && value === null && !!market?.[t.mint];
    return (
      <button key={t.mint} className={`row${t.mint === selected ? ' selected' : ''}${t.eligible ? '' : ' unsupported'}`} onClick={() => onPick(t)}>
        <TokenIcon token={t} size={34} />
        <span className="row-text">
          <span className="row-title">
            {t.symbol}
            {t.verified && (
              <svg className="verified" aria-label="Verified on Jupiter" role="img" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M5 12.5l4.5 4.5L19 7.5" />
              </svg>
            )}
          </span>
          <span className="row-sub">
            {t.name} · {shortAddress(t.mint)}
            {balances && (balances[t.mint] ?? 0) > 0 && (
              <span className={balancesUpdating ? 'held updating' : 'held'} aria-busy={balancesUpdating ? 'true' : undefined} title={balancesUpdating ? 'Updating' : undefined}>
                {` · ${heldText(balances[t.mint], t.displayDecimals)}`}
              </span>
            )}
            {!priced && <PickerChange point={market?.[t.mint]} />}
          </span>
          {!t.eligible && t.unsupported && <span className="row-sub warn">{UNSUPPORTED_SHORT[t.unsupported]}</span>}
        </span>
        {t.mint === selected ? (
          <span className="row-tag">Selected</span>
        ) : !t.eligible ? (
          <span className="row-tag warn">Not supported</span>
        ) : (
          value !== null ? <span className={balancesUpdating ? 'row-value updating' : 'row-value'}>{heldValueText(value)}</span> : priced && <PickerPrice point={market?.[t.mint]} />
        )}
      </button>
    );
  };

  return (
    <Sheet title={title} tall onClose={onClose}>
      <label className="sr-only" htmlFor="token-search">
        Search tokens
      </label>
      <input
        id="token-search"
        className="search-input"
        type="search"
        placeholder="Search a name or paste an address"
        autoComplete="off"
        spellCheck={false}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {note && <p className="sheet-note">{note}</p>}
      <div className="token-list">
        {heldList.length > 0 && <h3 className="list-heading">Your tokens</h3>}
        {heldList.map((t) => row(t, true))}
        {moreHeld > 0 && (
          <button className="row-more" onClick={() => setAllHeld(true)}>
            Show {moreHeld} more
          </button>
        )}
        {heldList.length > 0 && rest.length > 0 && <h3 className="list-heading">Popular</h3>}
        {rest.map((t) => row(t, false))}
      </div>
      {marketShown && <Attribution />}
    </Sheet>
  );
};
