import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/config';
import { Gate } from '../src/gate';
import { baseVars, fixtures, KEY } from './helpers';

const kvState = (initial: Record<string, unknown> = {}) => {
  const m = new Map(Object.entries(initial));
  return { m, ctx: { storage: { kv: { get: (k: string) => m.get(k), put: (k: string, v: unknown) => void m.set(k, v) } } } as unknown as DurableObjectState };
};

const call = { kind: 'refresh' as const, ip: '203.0.113.7', path: '/price/v3?ids=x', cacheTtlMs: 0 };

describe('the Durable Object', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('calls Jupiter with the key and records the time of the call', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      seen.push(`${url} ${new Headers(init.headers).get('x-api-key')}`);
      return new Response(JSON.stringify(fixtures.price.body));
    });
    const { m, ctx } = kvState();
    const gate = new Gate(ctx, { ...baseVars, JUPITER_API_KEY: KEY } as unknown as Env);
    const a = await gate.call(call);
    expect(a.status).toBe(200);
    // made for this request: what Server-Timing names "jupiter" (handler.ts)
    expect(a.called).toBe(true);
    expect(a.cached).toBeUndefined();
    expect(seen).toEqual([`https://api.jup.ag/price/v3?ids=x ${KEY}`]);
    const leases = m.get('leases') as [number, number][];
    expect(leases).toHaveLength(1);
    expect(leases[0]![1]).toBe(5); // ceil(B / 10) slots, recorded before the call
  });

  it('counts the previous instance’s leases: a restart does not reopen the window', async () => {
    vi.stubGlobal('fetch', async () => new Response('{}'));
    const { ctx } = kvState({ leases: [[Date.now() - 5_000, 36]] });
    const gate = new Gate(ctx, { ...baseVars } as unknown as Env);
    const a = await gate.call(call);
    expect(a.status).toBe(429);
    expect(a.retryAfterSecs).toBeGreaterThanOrEqual(55);
    // refused by the Gate itself: neither a Jupiter call nor its cache
    expect(a.called).toBeUndefined();
    expect(a.cached).toBeUndefined();
    expect((await gate.call({ ...call, kind: 'sign' })).status).toBe(200);
  });

  it('refuses a path outside Jupiter’s read routes', async () => {
    vi.stubGlobal('fetch', async () => new Response('{}'));
    const gate = new Gate(kvState().ctx, { ...baseVars } as unknown as Env);
    expect((await gate.call({ ...call, path: '/swap/v1/swap' })).status).toBe(400);
    expect((await gate.call({ ...call, path: '/../swap/v2/execute' })).status).toBe(400);
  });
});
