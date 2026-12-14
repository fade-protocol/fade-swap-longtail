import type { ReactNode } from 'react';
import { Sheet } from './Sheet';

/** The "i" in a circle: what opens a short explanation. Decorative, its button carries the name. */
export const InfoIcon = ({ size = 14, className }: { size?: number; className?: string }) => (
  <svg className={`info-icon${className ? ` ${className}` : ''}`} aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
    <circle cx="12" cy="12" r="9.5" />
    <path d="M12 11v6" />
    <circle cx="12" cy="7.6" r="0.6" fill="currentColor" />
  </svg>
);

/** A small round button with the info icon, named for the sheet it opens. */
export const InfoButton = ({ label, onClick }: { label: string; onClick: () => void }) => (
  <button type="button" className="info-button" aria-label={label} aria-haspopup="dialog" onClick={onClick}>
    <InfoIcon />
  </button>
);

/** A short explanation in a sheet: a title, its paragraphs, and an optional pair of actions. */
export const InfoSheet = ({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) => (
  <Sheet title={title} onClose={onClose}>
    {children}
  </Sheet>
);
