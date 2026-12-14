// Why a swap cannot go ahead, opened from the notice's "Why?" (SwapScreen): the token rules a swap's
// entry needs, no route, a price that cannot be checked, a wallet that cannot sign the two routes,
// or a vault with no room. One sheet, the reason the engine gave (engine/fade/results.ts `Why`).
import type { Unsupported, Why } from '../engine/fade/results';
import { V1_WALLETS } from '../engine/states';
import { LIQUIDITY_THRESHOLD_USD } from '../engine/jupiterTokens';
import { fmt } from '../format';
import { InfoSheet } from './Info';

export const WHY_TITLE = 'Why can’t I swap this?';
const MINIMUM = `${fmt(LIQUIDITY_THRESHOLD_USD, 0)} USD`;

/** The reason in a few words, under a token the token sheet lists as not supported. */
export const UNSUPPORTED_SHORT: Record<Unsupported, string> = {
  token2022: 'Token-2022 isn’t supported yet',
  flagged: 'Flagged as suspicious on Jupiter',
  unverified: 'Not verified on Jupiter',
  illiquid: `Under ${MINIMUM} of liquidity`,
};

/** The token's own line in the sheet. */
export const unsupportedLine = (symbol: string, reason: Unsupported | null, liquidityUsd: number | null): string | null => {
  switch (reason) {
    case 'token2022':
      return `${symbol} uses the Token-2022 standard.`;
    case 'flagged':
      return `Jupiter flags ${symbol} as suspicious.`;
    case 'unverified':
      return `${symbol} isn’t verified on Jupiter.`;
    case 'illiquid':
      return liquidityUsd !== null && liquidityUsd > 0
        ? `${symbol} has about ${fmt(liquidityUsd, 0)} USD of liquidity, under the ${MINIMUM} minimum.`
        : `${symbol} has less than the ${MINIMUM} minimum of liquidity.`;
    default:
      return null;
  }
};

export const NO_ROUTE_WHY = 'Jupiter found no way to swap these two tokens for this amount, usually because liquidity is thin. Try a smaller amount or another token.';
export const PRICE_UNCHECKED_WHY =
  'Before attaching the reward entry, Fade Swap checks your swap’s value against the token’s market price. The two differ by more than 5% right now. Try again in a moment.';
export const NO_USDC_CONVERSION_WHY =
  `Neither side is USDC, so a small part of your swap is converted to pay the 1% reward fee in the same transaction. Your wallet can’t sign that kind of transaction yet. ${V1_WALLETS}`;
export const WALLET_VERSION_WHY =
  `Fade Swap puts your swap and its reward entry in one transaction of the newer format, v1: they don’t fit in the older formats. Some wallets can’t sign v1 yet. ${V1_WALLETS}`;
export const NO_ROOM_WHY = 'Fade’s vault reserves every reward before it accepts an entry. It has no room for a new one right now. Your funds stay in your wallet.';

export const WhySheet = ({ why, onClose }: { why: Why; onClose: () => void }) => (
  <InfoSheet title={WHY_TITLE} onClose={onClose}>
    {why.kind === 'unsupported' && (
      <>
        <p className="sheet-note">
          Every swap on Fade Swap carries a Fade reward entry, so each token you swap, other than USDC, must be:
        </p>
        <ul className="sheet-list">
          <li>verified on Jupiter;</li>
          <li>not flagged as suspicious;</li>
          <li>backed by at least {MINIMUM} of liquidity;</li>
          <li>a standard Solana token (Token-2022 isn’t supported yet).</li>
        </ul>
        {unsupportedLine(why.symbol, why.reason, why.liquidityUsd) && <p className="sheet-note strong">{unsupportedLine(why.symbol, why.reason, why.liquidityUsd)}</p>}
        <p className="sheet-note">Nothing left your wallet.</p>
      </>
    )}
    {why.kind === 'noRoute' && <p className="sheet-note">{NO_ROUTE_WHY}</p>}
    {why.kind === 'priceUnchecked' && <p className="sheet-note">{PRICE_UNCHECKED_WHY}</p>}
    {why.kind === 'noUsdcConversion' && <p className="sheet-note">{NO_USDC_CONVERSION_WHY}</p>}
    {why.kind === 'walletVersion' && <p className="sheet-note">{WALLET_VERSION_WHY}</p>}
    {why.kind === 'noRoom' && <p className="sheet-note">{NO_ROOM_WHY}</p>}
  </InfoSheet>
);
