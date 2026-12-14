// Small display rules: a token logo that fails to load falls back to its initial, a residual balance
// never reads "0" in the token list, an empty balance reads "0" (not "0.00" or "0.0000"), and a
// partly covered swap's reward fee says what its 1 % is of.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Token } from '../engine/types';
import { heldText } from '../format';
import { balanceText, rewardFeeText } from './SwapScreen';
import { TokenIcon, shownLogo } from './TokenIcon';

const token = (logo: string | null, displayDecimals = 2): Token => ({ mint: 'm', symbol: 'BONK', name: 'Bonk', decimals: 5, displayDecimals, logo, usdPrice: 1, liquidityUsd: null, verified: true, eligible: true });

describe('display', () => {
  it('a logo that failed to load gives way to the initial, and only that logo', () => {
    const t = token('https://ipfs.io/ipfs/x');
    expect(shownLogo(t, null)).toBe('https://ipfs.io/ipfs/x');
    expect(shownLogo(t, 'https://ipfs.io/ipfs/x')).toBeNull();
    // a token whose logo changed since is tried again
    expect(shownLogo(t, 'https://other.invalid/y')).toBe('https://ipfs.io/ipfs/x');
    expect(renderToStaticMarkup(<TokenIcon token={token(null)} size={20} />)).toContain('>B</span>');
  });

  it('a residual balance reads "<1" or "<0.01" in the list, never "0"', () => {
    expect(heldText(0.3, 0)).toBe('<1');
    expect(heldText(0.004, 2)).toBe('<0.01');
    expect(heldText(1.5, 0)).toBe('2');
    expect(heldText(12.345, 2)).toBe('12.35');
  });

  it('an empty balance reads "0", whatever the token’s decimals', () => {
    expect(balanceText(0, 2)).toBe('0');
    expect(balanceText(0, 4)).toBe('0');
    expect(balanceText(0.5, 4)).toBe('0.5000');
  });

  it('the reward fee says 1% of the covered part when the vault covers only part of the swap', () => {
    expect(rewardFeeText(1, null)).toBe('1.00 USDC (1%)');
    expect(rewardFeeText(0.15, 15.05)).toBe('0.15 USDC (1% of 15.05 USD)');
  });
});
