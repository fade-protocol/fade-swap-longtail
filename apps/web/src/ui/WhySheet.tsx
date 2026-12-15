// Why a swap cannot go ahead, opened from the notice's "Why?" (SwapScreen): the token rules a swap's
// entry needs, no route, a price that cannot be checked, a wallet that cannot sign the two routes,
// or a vault with no room. One sheet, the reason the engine gave (engine/fade/results.ts `Why`).
import type { Unsupported, Why } from '../engine/fade/results';
import { V1_WALLETS } from '../engine/states';
import { InfoSheet } from './Info';

export const WHY_TITLE = 'Why can’t I swap this?';

/** The reason in a few words, under a token the token sheet lists as not supported (a technical impossibility only, D18). */
export const UNSUPPORTED_SHORT: Record<Unsupported, string> = {
  token2022: 'A Token-2022 feature isn’t supported yet',
  transferHook: 'Runs a transfer hook',
  transferFee: 'Its transfer fee can’t be read right now',
  nonTransferable: 'Can’t be transferred',
  frozenByDefault: 'New accounts start frozen',
  paused: 'Paused by its issuer',
  unknownExtension: 'A Token-2022 feature isn’t supported yet',
};

/** The token's own line in the sheet. */
export const unsupportedLine = (symbol: string, reason: Unsupported | null): string | null => {
  switch (reason) {
    case 'token2022':
    case 'unknownExtension':
      return `${symbol} uses a Token-2022 feature Fade Swap doesn’t support yet.`;
    case 'transferHook':
      return `${symbol} runs its issuer’s own program on every transfer (a transfer hook).`;
    case 'transferFee':
      // the epoch that decides which of its two fee settings is in force could not be read (token2022.ts
      // `mintPolicy`); a fee of any rate is otherwise allowed, with a warning above 5 % (D17)
      return `Fade Swap couldn’t read which transfer fee ${symbol} charges right now, so it can’t price the swap. Try again in a moment.`;
    case 'nonTransferable':
      return `${symbol} can’t be transferred, so it can’t be swapped.`;
    case 'frozenByDefault':
      return `${symbol}’s issuer freezes every new account until it approves it.`;
    case 'paused':
      return `${symbol}’s issuer has paused its transfers.`;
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
          Fade Swap lets you swap any token it can move. It can’t move a Token-2022 token that runs a transfer hook, can’t be
          transferred, is paused, freezes new accounts or uses a feature it doesn’t support yet.
        </p>
        {unsupportedLine(why.symbol, why.reason) && <p className="sheet-note strong">{unsupportedLine(why.symbol, why.reason)}</p>}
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
