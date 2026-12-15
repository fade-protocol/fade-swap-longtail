// M4 (docs/m4-measurements.md): Jupiter's mainnet build answers recorded read-only
// (fixtures/m4), each composed with a Fade entry for the mainnet program as the live engine composes
// it and sized; the per-pair table is held to these recordings. `M4_WRITE=1` rewrites
// fixtures/m4/table.json after a new recording.
import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MAX_ACCOUNTS_TRIES, ROUTE_TOO_LARGE_DETAIL } from './engine';
import { FIT_ACCOUNTS, m4Names, measure, twoLegs, type M4Row } from './m4';

const TABLE = new URL('./fixtures/m4/table.json', import.meta.url);

describe('M4: recorded mainnet builds, composed and sized', () => {
  let rows: M4Row[] = [];

  it('every recording measures as the committed table says', async () => {
    rows = [];
    for (const n of m4Names()) rows.push(await measure(n));
    if (process.env.M4_WRITE) writeFileSync(TABLE, `${JSON.stringify(rows, null, 2)}\n`);
    expect(rows).toEqual(JSON.parse(readFileSync(TABLE, 'utf8')));
  }, 120_000);

  it('a composition that fits names at most 60 accounts, within the v1 byte limit', () => {
    for (const r of rows.filter((x) => x.fits)) {
      expect(r.final!.accounts, r.name).toBeLessThanOrEqual(FIT_ACCOUNTS);
      expect(r.final!.bytes, r.name).toBeLessThanOrEqual(r.final!.byteLimit);
    }
  });

  it('with the engine’s tries (40, then 30), every main pair fits, or is refused with its reason', () => {
    expect(MAX_ACCOUNTS_TRIES).toEqual([40, 30]);
    const at = new Map(rows.map((r) => [r.name, r]));
    const verdict = (r: M4Row) => {
      if (r.fits) return 'fits at 40';
      const lower = at.get(r.name.replace('-ma40', '-ma30'));
      // the engine retries lower only when the composition is too large (accounts or bytes)
      if (/accounts|bytes/.test(r.reason ?? '') && lower) return lower.fits ? 'fits at 30' : `refused at 30: ${lower.reason}`;
      return `refused: ${r.reason}`;
    };
    const main = rows.filter((r) => r.version === 1 && r.maxAccounts === 40 && r.name.includes('usdc') && !r.name.startsWith('sol-bonk') && !r.name.startsWith('bonk-sol'));
    const out = Object.fromEntries(main.filter((r) => !r.fits).map((r) => [r.name, verdict(r)]));
    expect(out).toEqual({
      // over Jupiter's 64 account entries at 40: a size refusal, retried at 30 (7 December 2026)
      'jlp-usdc-500-ma40': 'fits at 30',
      'ray-usdc-500-ma40': 'fits at 30',
      'usdc-jlp-50-ma40': 'fits at 30',
      'usdc-jup-50-ma40': 'fits at 30',
      'usdc-usdt-10-ma40': 'fits at 30',
      'usdt-usdc-10-ma40': 'fits at 30',
      'usdt-usdc-50-ma40': 'fits at 30',
    });
    // the main pairs at every size: 8 tokens, both directions, 10 to 5,000 USD, and 1 USD for two
    expect(main.length).toBe(8 * 2 * 4 + 4 + 1);
    // USDC to PUMP (Token-2022) fits since its mint is read on chain (14 December 2026): refused before, Token-2022 then never allowed
    expect(main.filter((r) => r.fits).length).toBe(main.length - 7);
    expect(at.get('usdc-pump-50-ma40')).toMatchObject({ fits: true, reason: null });
    // JLP to USDC at 5,000 USD goes through JupLend AMM, whose Liquidity layer and Oracle are listed
    expect(at.get('jlp-usdc-5000-ma40')).toMatchObject({ fits: true, venues: expect.arrayContaining(['JupLend AMM']) });
  });

  it('v0 never fits, even through Jupiter’s own tables, with Fade’s accounts listed in full', () => {
    const v0 = rows.filter((r) => r.version === 0);
    expect(v0.length).toBe(4);
    for (const r of v0) expect(r.reason, r.name).toMatch(/bytes, over its 1232/);
  });

  it('a higher maxAccounts (56) at 5,000 USD: 7 of 16 overflow (6 over Jupiter’s 64 account entries, 1 over 60 accounts)', () => {
    const high = rows.filter((r) => r.maxAccounts === 56);
    expect(high.length).toBe(16);
    expect(high.filter((r) => r.fits).length).toBe(9);
    expect(high.filter((r) => r.reason?.startsWith(ROUTE_TOO_LARGE_DETAIL)).length).toBe(6);
  });
});

describe('M4: Token-2022 pairs (14 December 2026), composed with their mints read on chain', () => {
  const T22_TABLE = new URL('./fixtures/m4t22/table.json', import.meta.url);
  let rows: M4Row[] = [];

  it('every recording measures as the committed table says', async () => {
    rows = [];
    for (const n of m4Names('m4t22')) rows.push(await measure(n, 'm4t22'));
    if (process.env.M4_WRITE) writeFileSync(T22_TABLE, `${JSON.stringify(rows, null, 2)}\n`);
    expect(rows).toEqual(JSON.parse(readFileSync(T22_TABLE, 'utf8')));
  }, 120_000);

  it('every allowed Token-2022 swap and its entry fit in one v1 transaction at maxAccounts 40: 36 to 60 accounts, at most 2,459 bytes; the transfer fee tokens included', () => {
    expect(rows.length).toBe(15);
    // OPENAI (1 %), SI (1 %) and MASK (3 %) carry a transfer fee: allowed since phase 2 (14 December
    // 2026), their input grossed up and moved by TransferCheckedWithFee, T's accounts of them
    // harvested before their closes (a few dozen bytes, no account more)
    expect(rows.filter((r) => !r.fits).map((r) => [r.name, r.reason])).toEqual([]);
    for (const r of rows.filter((x) => x.fits)) {
      expect(r.final!.accounts, r.name).toBeLessThanOrEqual(FIT_ACCOUNTS);
      expect(r.final!.bytes, r.name).toBeLessThanOrEqual(r.final!.byteLimit);
      expect(r.final!.byteLimit, r.name).toBe(4096);
    }
    const fit = rows.filter((r) => r.fits);
    expect(Math.min(...fit.map((r) => r.final!.accounts))).toBe(36);
    expect(Math.max(...fit.map((r) => r.final!.accounts))).toBe(60);
    expect(Math.max(...fit.map((r) => r.final!.bytes))).toBe(2459);
    // the largest, at the edge of 60: the engine's retry at 30 is there for it
    expect(rows.find((r) => r.final!.accounts === 60)?.name).toBe('usdc-pump-5000-ma40');
  });
});

describe('M4: the no-USDC leg (D-4), a second route converting the entry’s cost to USDC', () => {
  const split = async (main: number, fee: number) => {
    const out: Record<string, number | null> = {};
    for (const [x, y] of [['sol', 'bonk'], ['bonk', 'sol']] as const)
      for (const [usd, cost] of [['50', '0.5'], ['5000', '50']] as const) {
        const r = await twoLegs(`${x}-${y}-${usd}-ma${main}`, `${x}-usdc-${cost}-ma${fee}`);
        out[`${x}-${y}-${usd}`] = r.fits ? r.accounts : null;
      }
    return out;
  };

  it('fits in v1 with the main route at maxAccounts 30 and the conversion at 16, and its retry 24 and 12', async () => {
    expect(await split(30, 16)).toEqual({ 'sol-bonk-50': 46, 'sol-bonk-5000': 54, 'bonk-sol-50': 44, 'bonk-sol-5000': 52 });
    expect(await split(24, 12)).toEqual({ 'sol-bonk-50': 45, 'sol-bonk-5000': 46, 'bonk-sol-50': 46, 'bonk-sol-5000': 46 });
  });

  it('does not always fit with the main route at the engine’s 40', async () => {
    expect(await split(40, 12)).toEqual({ 'sol-bonk-50': 46, 'sol-bonk-5000': 54, 'bonk-sol-50': 52, 'bonk-sol-5000': null });
  });

  it('two full routes through USDC (the cost taken between them) overflow at maxAccounts 40', async () => {
    const r = await Promise.all([
      twoLegs('sol-usdc-50-ma40', 'usdc-bonk-50-ma40'),
      twoLegs('sol-usdc-5000-ma40', 'usdc-bonk-5000-ma40'),
      twoLegs('bonk-usdc-50-ma40', 'usdc-sol-50-ma40'),
      twoLegs('bonk-usdc-5000-ma40', 'usdc-sol-5000-ma40'),
    ]);
    expect(r.map((x) => x.accounts)).toEqual([46, 64, 69, 68]);
    expect(r.map((x) => x.fits)).toEqual([true, false, false, false]);
  });
});
