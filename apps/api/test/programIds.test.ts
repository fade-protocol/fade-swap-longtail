import { describe, expect, it } from 'vitest';
import { base58Decode, base58Encode, isAddress } from '../src/encode';
import * as clean from '../src/sanitize';
import { TAKER, USDC, SOL, clone, fixtures } from './helpers';

// The programs' published ids, written out here so a typo in sanitize.ts fails this test.
const KNOWN = {
  jupiter: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',
  computeBudget: 'ComputeBudget111111111111111111111111111111',
  token: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  token2022: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
  associatedToken: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
  system: '11111111111111111111111111111111',
};

describe('pinned program ids', () => {
  it('every id in the allowlist is a canonical 32-byte address', () => {
    for (const id of [...clean.BUILD_PROGRAMS, clean.JUPITER_PROGRAM]) {
      expect(isAddress(id), id).toBe(true);
      const bytes = base58Decode(id)!;
      expect(bytes.length, id).toBe(32);
      expect(base58Encode(bytes), id).toBe(id);
    }
  });

  it('the allowlist is exactly the known programs', () => {
    expect([...clean.BUILD_PROGRAMS].sort()).toEqual(Object.values(KNOWN).sort());
    expect(clean.JUPITER_PROGRAM).toBe(KNOWN.jupiter);
  });

  it('a build whose setup uses Token-2022 passes', () => {
    const b = clone(fixtures.buildUsdcSol.body) as Record<string, any>;
    b.setupInstructions.push({ ...b.setupInstructions[0], programId: KNOWN.token2022 });
    const out = clean.build(b, { inputMint: USDC, outputMint: SOL, amount: 100_000_000n, slippageBps: 50, taker: TAKER, transactionVersion: 1 });
    expect(out.setupInstructions.map((i) => i.programId)).toContain(KNOWN.token2022);
  });
});
