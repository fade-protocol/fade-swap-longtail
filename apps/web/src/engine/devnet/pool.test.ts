import { describe, expect, it } from 'vitest';
import { address, generateKeyPairSigner } from '@solana/kit';
import { buildPoolSwap, checkPoolSwap, quoteOut } from './pool';

describe('the devnet pool leg', () => {
  it('prices a constant-product swap with its 0.30 % fee, rounded down', () => {
    expect(quoteOut(100_000_000n, 1_800_000_000n, 18_000_000_000n)).toBe(944_675_475n);
  });

  it('passes the verifier when it is the buyer’s own swap on Fade Swap’s pool', async () => {
    const buyer = (await generateKeyPairSigner()).address;
    const { swap } = await buildPoolSwap(buyer, { direction: 'usdcToDsol', amountIn: 1n, minimumOut: 0n });
    expect(await checkPoolSwap(swap, buyer)).toBeNull();
  });

  it('is refused when it moves someone else’s tokens or another pool’s', async () => {
    const buyer = (await generateKeyPairSigner()).address;
    const other = address('GA5jhYrymnpMNrprG2qHQxEkztgYoNqvfKzvJWpLYAYW');
    const { swap } = await buildPoolSwap(buyer, { direction: 'dsolToUsdc', amountIn: 1n, minimumOut: 0n });
    const at = (i: number) => ({ ...swap, accounts: swap.accounts!.map((a, j) => (j === i ? { ...a, address: other } : a)) });
    expect(await checkPoolSwap(at(3), buyer)).not.toBeNull();
    expect(await checkPoolSwap(at(6), buyer)).not.toBeNull();
    expect(await checkPoolSwap(at(0), buyer)).not.toBeNull();
    expect(await checkPoolSwap(at(4), buyer)).not.toBeNull();
    expect(await checkPoolSwap(swap, other)).not.toBeNull();
  });
});
