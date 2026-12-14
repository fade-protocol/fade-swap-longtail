import { describe, expect, it } from 'vitest';
import { base58Decode, base58Encode, isAddress } from '../src/encode';
import { ipKey } from '../src/handler';
import { BadRequest, readQuery, searchQuery, swapParams, U64_MAX } from '../src/validate';
import { SOL, USDC } from './helpers';

const swap = (o: Record<string, string>) =>
  swapParams(readQuery(new URL('https://x/?' + new URLSearchParams({ inputMint: USDC, outputMint: SOL, amount: '1000', slippageBps: '50', ...o })), ['inputMint', 'outputMint', 'amount', 'slippageBps', 'maxAccounts']), 300);

describe('addresses', () => {
  it('accepts 32-byte base58 and refuses anything else', () => {
    expect(isAddress(USDC)).toBe(true);
    expect(isAddress('11111111111111111111111111111111')).toBe(true);
    expect(isAddress(base58Encode(new Uint8Array(31).fill(255)))).toBe(false);
    expect(isAddress(base58Encode(new Uint8Array(33).fill(255)))).toBe(false);
    expect(isAddress(USDC + '1')).toBe(false);
    expect(isAddress(USDC.replace('E', '0'))).toBe(false);
    expect(isAddress(USDC.replace('E', 'l'))).toBe(false);
    expect(isAddress('1'.repeat(33))).toBe(false);
    expect(isAddress(123)).toBe(false);
  });

  it('round-trips base58', () => {
    for (const a of [USDC, SOL, '11111111111111111111111111111111']) expect(base58Encode(base58Decode(a)!)).toBe(a);
  });
});

describe('swap parameters', () => {
  it('reads a valid request', () => {
    expect(swap({})).toEqual({ inputMint: USDC, outputMint: SOL, amount: 1000n, slippageBps: 50, maxAccounts: 40 });
    expect(swap({ amount: U64_MAX.toString() }).amount).toBe(U64_MAX);
  });

  it.each(['0', '01', '-1', '1.5', '1e6', ' 1', '0x10', '', (U64_MAX + 1n).toString(), '9'.repeat(25)])('refuses amount %j', (amount) => {
    expect(() => swap({ amount })).toThrow(BadRequest);
  });

  it.each(['0', '301', '50.5', '-5'])('refuses slippageBps %j', (slippageBps) => {
    expect(() => swap({ slippageBps })).toThrow(BadRequest);
  });

  it.each(['7', '65', 'all'])('refuses maxAccounts %j', (maxAccounts) => {
    expect(() => swap({ maxAccounts })).toThrow(BadRequest);
  });

  it('refuses a pair of one mint, a bad mint, an unknown or repeated parameter', () => {
    expect(() => swap({ outputMint: USDC })).toThrow(/same/);
    expect(() => swap({ inputMint: 'USDC' })).toThrow(/address/);
    expect(() => readQuery(new URL('https://x/?platformFeeBps=100'), ['amount'])).toThrow(/unknown parameter platformFeeBps/);
    expect(() => readQuery(new URL('https://x/?amount=1&amount=2'), ['amount'])).toThrow(/repeated/);
  });
});

describe('token search', () => {
  const q = (query: string) => searchQuery({ query });
  it('takes a mint list or a short name', () => {
    expect(q(`${USDC},${SOL}`)).toBe(`${USDC},${SOL}`);
    expect(q('jup')).toBe('jup');
    expect(q('$WIF')).toBe('$WIF');
  });
  it.each(['', '   ', '<script>', 'a'.repeat(32), `${USDC},nope`, `${USDC},${USDC}`, Array(101).fill(USDC).join(',')])('refuses %j', (query) => {
    expect(() => q(query)).toThrow(BadRequest);
  });
});

describe('ipKey', () => {
  it('keeps IPv4 and cuts IPv6 to its /56', () => {
    expect(ipKey('203.0.113.7')).toBe('203.0.113.7');
    expect(ipKey('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:0::/56');
    expect(ipKey('2001:db8:1:ab12::')).toBe('2001:db8:1:ab00::/56');
    expect(ipKey('2001:0db8:0001:abff:ffff:ffff:ffff:ffff')).toBe('2001:db8:1:ab00::/56');
    expect(ipKey('2001:db8::1')).toBe('2001:db8:0:0::/56');
    expect(ipKey(null)).toBe('unknown');
    expect(ipKey('not an ip')).toBe('unknown');
  });

  it('puts every /64 of one /56 under one key', () => {
    const keys = new Set(Array.from({ length: 256 }, (_, i) => ipKey(`2001:db8:1:ab${i.toString(16).padStart(2, '0')}::1`)));
    expect([...keys]).toEqual(['2001:db8:1:ab00::/56']);
  });
});
