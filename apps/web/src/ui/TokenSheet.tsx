import { useEffect, useState } from 'react';
import { engine } from '../engine';
import type { Balances, Token } from '../engine/types';
import { money, pickerAmount, shortAddress } from '../format';
import { Attribution, PickerChange, PickerPrice, usePickerMarket } from '../market/Market';
import { Sheet } from './Sheet';
import { TokenIcon } from './TokenIcon';
import { UNSUPPORTED_SHORT } from './WhySheet';
import { pickerFeeTag } from './TokenFacts';
import { riskTag, tokenRisks } from './tokenRisk';
import { HELD_SHOWN, copiesSymbol, heldFirst, heldUsd, pickerSections } from './pickerOrder';

interface Props {
  title: string;
  popular: Token[] | null;
  popularError: boolean;
  selected: string;
  /** The network's USDC: it carries no risk tag. */
  usdcMint: string;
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

const feeTag = (t: Token) => pickerFeeTag(t.extensions);

/** A held token's value as listed under its amount: "$12.30", "< $0.01" below a cent. */
export const heldValueText = (usd: number): string => (usd < 0.01 ? '< $0.01' : `$${money(usd)}`);

export const TokenSheet = ({ title, popular, popularError, selected, usdcMint, balances, balancesUpdating, held = [], onPick, onClose }: Props) => {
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
  // a token not verified that takes the symbol of a verified one listed here or among the popular
  // (an airdropped "USDC", say): its short address in amber, so the two are told apart at a glance
  const known = [...list, ...(popular ?? [])];
  const market = usePickerMarket(list.map((t) => t.mint));
  const marketShown = !!market && list.some((t) => market[t.mint]);

  let note: string | null = null;
  if (search.status === 'loading') note = 'Searching…';
  else if (search.status === 'error') note = 'Search is unavailable right now. Try again.';
  else if (search.status === 'done' && list.length === 0) note = 'No token found.';
  else if (!searching && popularError) note = 'Tokens could not be loaded. Search still works.';
  else if (!searching && !popular) note = 'Loading tokens…';

  // a token the wallet holds shows on the right the amount held, its value below when it has a price
  // (as most swaps list it); the others a tag, or the market's price and 24 h change
  const row = (t: Token) => {
    const amount = balances?.[t.mint] ?? 0;
    const holds = amount > 0;
    const value = holds ? heldUsd(t, balances) : null;
    const isSelected = t.mint === selected;
    // a risk the token carries (D18): a small tag in place of its price (under its value when held), its sheet opens when it is picked
    const tag = riskTag(tokenRisks(t, usdcMint));
    const priced = !isSelected && t.eligible && !tag && !holds && !!market?.[t.mint];
    return (
      <button key={t.mint} className={`row${isSelected ? ' selected' : ''}${t.eligible ? '' : ' unsupported'}`} aria-current={isSelected ? 'true' : undefined} onClick={() => onPick(t)}>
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
            {t.name} ·{' '}
            {copiesSymbol(t, known) ? (
              <span className="row-mint warn" title={`Not the verified ${t.symbol}: check its address`}>
                {shortAddress(t.mint)}
              </span>
            ) : (
              shortAddress(t.mint)
            )}
            {/* a Token-2022 token the swap carries with its transfer fee (the Worker's read): said before it is
                picked, amber above 5 % in force or scheduled; and its issuer's control over balances, quietly */}
            {t.eligible && feeTag(t) && <span className={feeTag(t)!.high ? 'row-fee warn' : 'row-fee'}>{` · ${feeTag(t)!.text}`}</span>}
            {t.eligible && t.extensions?.permanentDelegate && <span className="row-issuer">{' · Issuer control'}</span>}
            {!priced && <PickerChange point={market?.[t.mint]} />}
          </span>
          {!t.eligible && t.unsupported && <span className="row-sub warn">{UNSUPPORTED_SHORT[t.unsupported]}</span>}
        </span>
        {/* a held row selected says so by its border (and to a screen reader), its amount kept in view */}
        {holds ? (
          <span className={balancesUpdating ? 'row-held updating' : 'row-held'} aria-busy={balancesUpdating ? 'true' : undefined} title={balancesUpdating ? 'Updating' : undefined}>
            <span className="held">{pickerAmount(amount, t.displayDecimals)}</span>
            {!t.eligible ? (
              <span className="row-tag warn">Not supported</span>
            ) : (
              <>
                {value !== null && <span className="row-value">{heldValueText(value)}</span>}
                {tag && <span className={`row-tag risk-tag ${tag.tone}`}>{tag.text}</span>}
              </>
            )}
            {isSelected && <span className="sr-only">Selected</span>}
          </span>
        ) : isSelected ? (
          <span className="row-tag">Selected</span>
        ) : !t.eligible ? (
          <span className="row-tag warn">Not supported</span>
        ) : tag ? (
          <span className={`row-tag risk-tag ${tag.tone}`}>{tag.text}</span>
        ) : (
          priced && <PickerPrice point={market?.[t.mint]} />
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
        {heldList.map(row)}
        {moreHeld > 0 && (
          <button className="row-more" onClick={() => setAllHeld(true)}>
            Show {moreHeld} more
          </button>
        )}
        {heldList.length > 0 && rest.length > 0 && <h3 className="list-heading">Popular</h3>}
        {rest.map(row)}
      </div>
      {marketShown && <Attribution />}
    </Sheet>
  );
};
