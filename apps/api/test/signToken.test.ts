import { describe, expect, it } from 'vitest';
import { checkSignToken, issueSignToken, usableSecret, type SignClaims } from '../src/signToken';
import { SECRET, SOL, USDC } from './helpers';

const claims: SignClaims = { stage: 'quote', taker: '', inputMint: USDC, outputMint: SOL, amount: 100_000_000n, slippageBps: 50, caller: '203.0.113.7' };
const NOW = 1_796_040_000;

describe('sign token', () => {
  it('checks for the same swap, caller and time window only', async () => {
    const t = await issueSignToken(SECRET, claims, NOW);
    expect(await checkSignToken(SECRET, t, claims, NOW + 60, 60)).toBe(true);
    expect(await checkSignToken(SECRET, t, claims, NOW + 61, 60)).toBe(false);
    expect(await checkSignToken(SECRET, t, claims, NOW - 10, 60)).toBe(false);
    for (const other of [
      { ...claims, amount: 100_000_001n },
      { ...claims, inputMint: SOL, outputMint: USDC },
      { ...claims, slippageBps: 51 },
      { ...claims, caller: '203.0.113.8' },
      { ...claims, stage: 'build' as const },
      { ...claims, taker: SOL },
    ]) {
      expect(await checkSignToken(SECRET, t, other, NOW, 60)).toBe(false);
    }
    expect(await checkSignToken(`${SECRET}x`, t, claims, NOW, 60)).toBe(false);
  });

  it('refuses a tampered or malformed token', async () => {
    const t = await issueSignToken(SECRET, claims, NOW);
    const [at, mac] = t.split('.') as [string, string];
    expect(await checkSignToken(SECRET, `${Number(at) + 1}.${mac}`, claims, NOW, 60)).toBe(false);
    expect(await checkSignToken(SECRET, `${at}.${mac.slice(0, -1)}${mac.endsWith('A') ? 'B' : 'A'}`, claims, NOW, 60)).toBe(false);
    for (const bad of ['', 'x', `${at}`, `${at}.`, `${at}.${mac}.`, `0${at}.${mac}`]) expect(await checkSignToken(SECRET, bad, claims, NOW, 60)).toBe(false);
  });

  it('needs a secret of at least 32 bytes', () => {
    expect(usableSecret(undefined)).toBe(false);
    expect(usableSecret('short')).toBe(false);
    expect(usableSecret(SECRET)).toBe(true);
  });
});
