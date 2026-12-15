import { useEffect, useId, useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';

// The back key (Android's, the browser's, the shell's goBack) closes an open sheet before it leaves
// the screen: a sheet adds one history entry when it opens, marked with its depth, and closes when
// that entry is left. A sheet closed by the page (Close, Escape, a pick) takes its entry back out,
// one task later, unless another sheet opened in its place in the meantime (React's StrictMode
// remount, one sheet replacing another): that sheet keeps the entry.
const DEPTH_KEY = 'swapbackSheet';

export const depthOf = (state: unknown): number => {
  const d = state && typeof state === 'object' ? (state as Record<string, unknown>)[DEPTH_KEY] : undefined;
  return typeof d === 'number' ? d : 0;
};

/** A sheet's entry, released but not yet taken out: the next sheet to open at its depth keeps it. */
let released: { depth: number; timer: ReturnType<typeof setTimeout> } | null = null;

/**
 * The steps back this module asked for and that have not landed yet, oldest first: a released entry
 * taken out, or a leave past the sheets (backPastSheets). Until one lands (its popstate),
 * history.state still reads the entry it leaves.
 */
const travels: ('release' | 'leave')[] = [];
if (typeof window !== 'undefined') window.addEventListener('popstate', () => void travels.shift());

/**
 * Goes back past every sheet's entry above the current one (an open menu's, one released and not yet
 * taken out) and `steps` entries more, in one traversal: App.tsx leaving the history view, whatever
 * menu was open on it or closed by the same tap. Nothing while such a leave is on its way (a second tap).
 */
export const backPastSheets = (steps: number): void => {
  if (travels.includes('leave')) return;
  if (released) {
    clearTimeout(released.timer);
    released = null;
  }
  // an entry already being taken out is not counted twice
  const above = Math.max(0, depthOf(window.history.state) - travels.filter((t) => t === 'release').length);
  travels.push('leave');
  window.history.go(-(steps + above));
};

/** Adds a history entry for the sheet (or keeps one just released) and calls `onBack` when it is left; returns the cleanup. */
export const holdHistoryEntry = (onBack: () => void): (() => void) => {
  const current = depthOf(window.history.state);
  let depth: number;
  if (released && released.depth === current) {
    clearTimeout(released.timer);
    released = null;
    depth = current;
  } else {
    depth = current + 1;
    const state: unknown = window.history.state;
    window.history.pushState({ ...(state && typeof state === 'object' ? state : {}), [DEPTH_KEY]: depth }, '');
  }
  let left = false;
  const onPop = (e: PopStateEvent) => {
    if (left || depthOf(e.state) >= depth) return;
    left = true;
    onBack();
  };
  window.addEventListener('popstate', onPop);
  return () => {
    window.removeEventListener('popstate', onPop);
    if (left || depthOf(window.history.state) !== depth) return;
    if (released) clearTimeout(released.timer);
    const timer = setTimeout(() => {
      if (released?.timer !== timer) return;
      released = null;
      // a leave past the sheets on its way takes this entry out with it
      if (travels.includes('leave') || depthOf(window.history.state) !== depth) return;
      travels.push('release');
      window.history.back();
    }, 0);
    released = { depth, timer };
  };
};

interface Props {
  title: string;
  tall?: boolean;
  /** A class added to the sheet (its own layout). */
  className?: string;
  /** The id of the text that describes the dialog, read with its title. */
  describedBy?: string;
  onClose: () => void;
  children: ReactNode;
}

export const Sheet = ({ title, tall, className, describedBy, onClose, children }: Props) => {
  const titleId = useId();
  const sheetRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => holdHistoryEntry(() => onCloseRef.current()), []);

  // focus moves into the sheet, and back to the button that opened it when it closes
  useEffect(() => {
    const opener = document.activeElement;
    sheetRef.current?.querySelector<HTMLElement>('button, [href], input')?.focus();
    return () => {
      if (opener instanceof HTMLButtonElement && opener.isConnected && !opener.disabled) opener.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // the focus stays in the sheet (aria-modal): Tab past its last control comes back to its first
  const trapFocus = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab' || !sheetRef.current) return;
    const items = [...sheetRef.current.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), summary, [tabindex]:not([tabindex="-1"])')];
    if (!items.length) return;
    const first = items[0]!;
    const last = items[items.length - 1]!;
    const at = document.activeElement;
    if (e.shiftKey && (at === first || !sheetRef.current.contains(at))) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (at === last || !sheetRef.current.contains(at))) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <div className="sheet-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`sheet${tall ? ' tall' : ''}${className ? ` ${className}` : ''}`} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={describedBy} ref={sheetRef} onKeyDown={trapFocus}>
        <div className="sheet-head">
          <h2 className="sheet-title" id={titleId}>
            {title}
          </h2>
          <button className="sheet-close" onClick={onClose}>
            Close
          </button>
        </div>
        {children}
      </div>
    </div>
  );
};
