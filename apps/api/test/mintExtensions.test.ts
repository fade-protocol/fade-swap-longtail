// The token lists' Token-2022 summaries (src/mintExtensions.ts): the real mints the web app's tests
// read (apps/web fixtures/token2022, read-only on 14 December 2026) summarised as the browser's
// policy decides them, one counted read per list, kept as long as the list, and a list never held
// back or refused for a read that fails.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BoundedCache } from '../src/cache';
import type { Env } from '../src/config';
import { CLOCK_SYSVAR, MAX_MINTS_READ, MINT_READ_FAILURE_TTL_MS, SPL_TOKEN_PROGRAM, TOKEN_2022_PROGRAM, epochOfClock, mintSummaries, readExtensions, summarize, withExtensions, type MintReadContext } from '../src/mintExtensions';

const fixture = JSON.parse(readFileSync(new URL('../../web/src/engine/live/fixtures/token2022/mints.json', import.meta.url), 'utf8')) as {
  accounts: Record<string, { symbol: string; owner: string; data: string }>;
  clock: { owner: string; data: string };
};
const bySymbol = Object.fromEntries(Object.entries(fixture.accounts).map(([m, a]) => [a.symbol, { mint: m, owner: a.owner, data: Uint8Array.from(atob(a.data), (c) => c.charCodeAt(0)), b64: a.data }]));
const NOW = 1_797_000;
const CLOCK_DATA = Uint8Array.from(atob(fixture.clock.data), (c) => c.charCodeAt(0));
/** The epoch the fixtures were read at (14 December 2026). */
const EPOCH = epochOfClock(CLOCK_DATA)!;

const env = { SWAP_PAUSED: 'false', RPC_MINUTE_CAP: '100', RPC_DAILY_CAP: '1000', RPC_PER_IP_RPM: '100', ALLOWED_ORIGINS: '', RPC_UPSTREAM_URL: 'https://rpc.example.invalid/' } as unknown as Env;

const context = (o: { answer?: (mints: string[]) => Response | Promise<Response>; take?: boolean; env?: Env } = {}) => {
  const calls: string[][] = [];
  let takes = 0;
  const c: MintReadContext = {
    env: o.env ?? env,
    cache: new BoundedCache<unknown>(1024 * 1024),
    nowMs: NOW * 1000,
    ttlMs: 300_000,
    take: async () => {
      takes++;
      return o.take ?? true;
    },
    fetcher: (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { params: [string[]] };
      calls.push(body.params[0]);
      if (o.answer) return o.answer(body.params[0]);
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: body.params[0].map((m) => { if (m === CLOCK_SYSVAR) return { owner: fixture.clock.owner, data: [fixture.clock.data, 'base64'] }; const a = Object.values(bySymbol).find((x) => x.mint === m); return a ? { owner: a.owner, data: [a.b64, 'base64'] } : null; }) } }),
        { status: 200 },
      );
    }) as typeof fetch,
  };
  return { c, calls, takes: () => takes };
};

describe('summarize', () => {
  it('decides each recorded mint as the browser’s policy does', () => {
    const verdict = Object.fromEntries(Object.entries(bySymbol).map(([s, a]) => [s, summarize(a.owner, a.data, NOW, EPOCH)?.refusal ?? (a.owner === SPL_TOKEN_PROGRAM ? 'legacy' : 'none')]));
    // OPENAI, MASK and SI charge a fee under the cap in force (phase 2): no longer refused
    expect(verdict).toEqual({ PUMP: 'none', PYUSD: 'none', USDG: 'none', CASH: 'none', SPCX: 'none', TSLAx: 'none', OPENAI: 'none', MASK: 'none', mihao: 'none', USDC: 'legacy', SI: 'none', ANTHROPIC: 'none', NVDAx: 'none' });
    expect(summarize(bySymbol.PYUSD!.owner, bySymbol.PYUSD!.data, NOW, EPOCH)).toMatchObject({ permanentDelegate: true, transferFeeBps: 0, hookProgram: null });
    // the fee in force at the epoch read (the newer setting, 1 %), not the higher of the two (the older, 5 %): phase 1's display bug
    expect(summarize(bySymbol.OPENAI!.owner, bySymbol.OPENAI!.data, NOW, EPOCH)).toMatchObject({ transferFeeBps: 100, transferFeeNextBps: null });
    // the epoch unknown: the higher setting, refused when not 0
    expect(summarize(bySymbol.OPENAI!.owner, bySymbol.OPENAI!.data, NOW, null)).toMatchObject({ transferFeeBps: 500, refusal: 'transferFee' });
    expect(summarize(bySymbol.PYUSD!.owner, bySymbol.PYUSD!.data, NOW, null)?.refusal).toBeNull();
    expect(summarize(bySymbol.OPENAI!.owner, bySymbol.OPENAI!.data, 1_797_000_000, EPOCH)?.uiMultiplier).toBeCloseTo(1.486135, 6);
  });

  it('allows a fee of any rate in force or scheduled (the browser warns from 5 %), and says the one ahead', () => {
    const a = bySymbol.OPENAI!;
    const set = (edit: (v: DataView, at: number) => void) => {
      const d = Uint8Array.from(a.data);
      const v = new DataView(d.buffer);
      // the TransferFeeConfig value: the first extension's
      let at = 166;
      while (v.getUint16(at, true) !== 1) at += 4 + v.getUint16(at + 2, true);
      edit(v, at + 4);
      return summarize(a.owner, d, NOW, EPOCH);
    };
    expect(set((v, x) => v.setUint16(x + 106, 500, true))?.refusal).toBeNull();
    expect(set((v, x) => v.setUint16(x + 106, 501, true))).toMatchObject({ transferFeeBps: 501, refusal: null });
    expect(set((v, x) => v.setUint16(x + 106, 10_000, true))).toMatchObject({ transferFeeBps: 10_000, refusal: null });
    // the newer setting not yet in force: the older in force, the newer ahead
    const ahead = (bps: number) =>
      set((v, x) => {
        v.setBigUint64(x + 90, EPOCH + 2n, true);
        v.setUint16(x + 88, 100, true);
        v.setUint16(x + 106, bps, true);
      });
    expect(ahead(300)).toMatchObject({ transferFeeBps: 100, transferFeeNextBps: 300, refusal: null });
    expect(ahead(600)).toMatchObject({ transferFeeBps: 100, transferFeeNextBps: 600, refusal: null });
  });

  it('names a hook’s program and refuses it; refuses a pause, a frozen default, non-transferable and any unknown type', () => {
    const pump = Uint8Array.from(bySymbol.PUMP!.data);
    pump.fill(7, 166 + 4 + 32, 166 + 4 + 64);
    expect(summarize(TOKEN_2022_PROGRAM, pump, NOW, EPOCH)).toMatchObject({ refusal: 'transferHook', hookProgram: expect.any(String) });
    const tlv = (type: number, value: Uint8Array) => {
      const d = new Uint8Array(166 + 4 + value.length);
      d[45] = 1;
      d[165] = 1;
      new DataView(d.buffer).setUint16(166, type, true);
      new DataView(d.buffer).setUint16(168, value.length, true);
      d.set(value, 170);
      return d;
    };
    expect(summarize(TOKEN_2022_PROGRAM, tlv(26, Uint8Array.from({ length: 33 }, (_, i) => (i === 32 ? 1 : 0))), NOW, EPOCH)?.refusal).toBe('paused');
    expect(summarize(TOKEN_2022_PROGRAM, tlv(6, Uint8Array.of(2)), NOW, EPOCH)).toMatchObject({ refusal: 'frozenByDefault', defaultFrozen: true });
    expect(summarize(TOKEN_2022_PROGRAM, tlv(9, new Uint8Array()), NOW, EPOCH)?.refusal).toBe('nonTransferable');
    expect(summarize(TOKEN_2022_PROGRAM, tlv(24, new Uint8Array(8)), NOW, EPOCH)?.refusal).toBe('unknownExtension');
    expect(summarize(TOKEN_2022_PROGRAM, tlv(999, new Uint8Array(8)), NOW, EPOCH)).toMatchObject({ refusal: 'unknownExtension', names: ['unknown'] });
  });

  it('reads no extension from what is not a Token-2022 mint', () => {
    expect(readExtensions(SPL_TOKEN_PROGRAM, bySymbol.USDC!.data)).toBeNull();
    const broken = Uint8Array.from(bySymbol.PUMP!.data);
    new DataView(broken.buffer).setUint16(168, 0xffff, true);
    expect(readExtensions(TOKEN_2022_PROGRAM, broken)).toBeNull();
  });
});

describe('mintSummaries and withExtensions', () => {
  const tokens = [
    { id: bySymbol.PUMP!.mint, tokenProgram: TOKEN_2022_PROGRAM, symbol: 'PUMP' },
    { id: bySymbol.OPENAI!.mint, tokenProgram: TOKEN_2022_PROGRAM, symbol: 'OPENAI' },
    { id: bySymbol.USDC!.mint, tokenProgram: SPL_TOKEN_PROGRAM, symbol: 'USDC' },
  ];

  it('reads the list’s Token-2022 mints once, counted as one read, then keeps them', async () => {
    const { c, calls, takes } = context();
    const out = await withExtensions(c, tokens);
    // the Clock with them, in the same read: its epoch decides which fee is in force
    expect(calls).toEqual([[bySymbol.PUMP!.mint, bySymbol.OPENAI!.mint, CLOCK_SYSVAR]]);
    expect(takes()).toBe(1);
    expect(out[0]!.extensions?.refusal).toBeNull();
    expect(out[1]!.extensions).toMatchObject({ refusal: null, transferFeeBps: 100 });
    expect(out[2]).not.toHaveProperty('extensions');
    await withExtensions(c, tokens);
    expect(calls.length).toBe(1);
  });

  it('reads nothing for a list with no Token-2022 token', async () => {
    const { c, calls, takes } = context();
    expect(await withExtensions(c, [tokens[2]!])).toEqual([tokens[2]]);
    expect(calls).toEqual([]);
    expect(takes()).toBe(0);
  });

  it('serves the list without summaries when the caps refuse, the upstream fails or is not set', async () => {
    for (const ctx of [
      context({ take: false }),
      context({ answer: () => new Response('nope', { status: 502 }) }),
      context({ answer: () => new Response('{"result":{"value":[]}}', { status: 200 }) }),
      // the mints answered without the Clock: out of shape
      context({ answer: (m) => new Response(JSON.stringify({ result: { value: m.slice(1).map(() => null) } }), { status: 200 }) }),
      context({ answer: () => { throw new Error('down'); } }),
      context({ env: { ...env, RPC_UPSTREAM_URL: '' } as Env }),
      context({ env: { ...env, RPC_MINUTE_CAP: 'x' } as Env }),
    ]) {
      const out = await withExtensions(ctx.c, tokens);
      expect(out.map((t) => 'extensions' in t)).toEqual([false, false, false]);
    }
  });

  it('does not ask again for 30 s after a failed read, then reads (review of PR #80)', async () => {
    for (const fail of [{ take: false }, { answer: () => new Response('nope', { status: 502 }) }, { answer: (): Response => { throw new Error('down'); } }]) {
      const { c, calls, takes } = context(fail);
      await withExtensions(c, tokens);
      const asked = calls.length;
      const taken = takes();
      const again = await withExtensions(c, tokens);
      expect(again.map((t) => 'extensions' in t)).toEqual([false, false, false]);
      expect(calls.length).toBe(asked);
      expect(takes()).toBe(taken);
      const later = { ...c, nowMs: c.nowMs + MINT_READ_FAILURE_TTL_MS + 1, take: async () => true, fetcher: context().c.fetcher };
      const out = await withExtensions(later, tokens);
      expect(out.map((t) => 'extensions' in t)).toEqual([true, true, false]);
    }
  });

  it('asks at most a hundred mints in one read', async () => {
    const { c, calls } = context({ answer: (m) => new Response(JSON.stringify({ result: { value: m.map(() => null) } }), { status: 200 }) });
    const many = Array.from({ length: 150 }, (_, i) => `${i}`.padStart(3, '0'));
    await mintSummaries(c, many);
    expect(calls[0]!.length).toBe(MAX_MINTS_READ);
  });
});
