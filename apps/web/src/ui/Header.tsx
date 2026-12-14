import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { shortAddress } from '../format';
import { SHOW_HISTORY } from '../features';
import { FADE_APP_URL, hostOf } from '../fadeLinks';
import { Wordmark } from './Wordmark';
import { holdHistoryEntry } from './Sheet';

interface Props {
  address: string | null;
  walletIcon: string | null;
  /** The network chip (devnet, the dev server's simulation); null in a mainnet build. */
  chip: { label: string; ariaLabel: string; onOpen: () => void } | null;
  onConnect: () => void;
  onDisconnect: () => void;
  onHistory: () => void;
  onHome: () => void;
}

interface WalletMenuProps {
  address: string;
  walletIcon: string | null;
  onHistory: () => void;
  onDisconnect: () => void;
}

const WalletMenu = ({ address, walletIcon, onHistory, onDisconnect }: WalletMenuProps) => {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    // the back key (Android's, the shell's) closes the open menu as it closes a sheet, never the app
    const release = holdHistoryEntry(() => setOpen(false));
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
      release();
    };
  }, [open]);

  return (
    <div className="wallet-menu" ref={ref}>
      <button className="pill-outline" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-haspopup="menu" aria-label={`Wallet ${shortAddress(address)}`}>
        {walletIcon ? <img className="wallet-icon" src={walletIcon} alt="" width="20" height="20" /> : <span className="dot" />}
        {shortAddress(address)}
      </button>
      {open && (
        <div className="wallet-dropdown" role="menu">
          {SHOW_HISTORY && (
            <button
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onHistory();
              }}
            >
              History
            </button>
          )}
          <button
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onDisconnect();
            }}
          >
            Disconnect
          </button>
        </div>
      )}
    </div>
  );
};

/** A plain click, which the page handles; one that asks for a new tab or window is the browser's. */
const plainClick = (e: MouseEvent) => e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;

/**
 * The way back to Fade: Fade's name and the new-tab sign in an outlined chip that opens the Fade app
 * of this build's network in a new tab, as the Fade app's own chip opens Fade Swap
 * (fade-protocol/fade, apps/web `SwapLink`). Its name, never Fade's mark: the mark and the wordmark
 * are never side by side (D15). Where the row is short of room, the chip drops the new-tab sign, then
 * itself (the footer's "Fade app" link stays); a screen reader reads where it goes in every form.
 */
const FadeAppLink = () => (
  <a className="fade-link" href={FADE_APP_URL} target="_blank" rel="noopener noreferrer">
    <span className="fade-chip">
      <span className="fade-chip-name" aria-hidden="true">
        FADE
      </span>
      <span className="sr-only">Fade</span>
      <svg className="fade-chip-out" width="12" height="12" viewBox="0 0 20 20" aria-hidden="true" shapeRendering="crispEdges">
        <path fill="currentColor" d="M11 2h7v7h-2V5.4l-6.3 6.3-1.4-1.4L14.6 4H11zM3 4h6v2H5v9h9v-4h2v6H3z" />
      </svg>
    </span>
    <span className="sr-only"> (opens {hostOf(FADE_APP_URL)} in a new tab)</span>
  </a>
);

export const Header = ({ address, walletIcon, chip, onConnect, onDisconnect, onHistory, onHome }: Props) => (
  <header className="header">
    <a
      className="brand"
      href="/"
      onClick={(e) => {
        if (!plainClick(e)) return;
        e.preventDefault();
        onHome();
      }}
      aria-label="Fade Swap, home"
    >
      <Wordmark />
    </a>
    {/* the room the row leaves between the wordmark and its right side: the chip shows what fits (styles.css) */}
    <div className="fade-slot">
      <FadeAppLink />
    </div>
    <div className="header-right">
      {chip && (
        <button className="sim-chip" onClick={chip.onOpen} aria-label={chip.ariaLabel}>
          {chip.label}
        </button>
      )}
      {address ? (
        <WalletMenu address={address} walletIcon={walletIcon} onHistory={onHistory} onDisconnect={onDisconnect} />
      ) : (
        <button className="pill" onClick={onConnect}>
          Connect
        </button>
      )}
    </div>
  </header>
);
