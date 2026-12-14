import { useState } from 'react';
import type { Token } from '../engine/types';

/**
 * A token's logo, or its initial when it has none or the logo does not load (an IPFS gateway that
 * refuses a cross-origin image, a 403): never a broken image.
 */
/** The logo to show: none when the token has none or this very logo failed to load (its initial then). */
export const shownLogo = (token: Token, failed: string | null): string | null => (token.logo && failed !== token.logo ? token.logo : null);

export const TokenIcon = ({ token, size }: { token: Token; size: number }) => {
  const [failed, setFailed] = useState<string | null>(null);
  const logo = shownLogo(token, failed);
  return (
    <span className="token-icon" style={{ width: size, height: size, background: logo ? undefined : 'var(--muted)' }} aria-hidden="true">
      {logo ? <img src={logo} alt="" width={size} height={size} onError={() => setFailed(logo)} /> : token.symbol[0]}
    </span>
  );
};
