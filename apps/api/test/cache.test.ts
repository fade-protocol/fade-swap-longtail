import { describe, expect, it } from 'vitest';
import { BoundedCache } from '../src/cache';
import { GATE_CACHE_BYTES, GateCore } from '../src/gateCore';
import { readConfig, type Env } from '../src/config';
import { baseVars } from './helpers';

describe('bounded cache', () => {
  it('drops expired entries and never holds more than its bytes', () => {
    const c = new BoundedCache<string>(1_000);
    for (let i = 0; i < 1_000; i++) c.set(`k${i}`, 'v', 200, 10_000, i * 10);
    expect(c.bytes).toBeLessThanOrEqual(1_000);
    expect(c.size).toBeLessThanOrEqual(5);
    c.set('a', 'v', 10, 1_000, 100_000);
    expect(c.get('a', 100_999)).toBe('v');
    expect(c.get('a', 101_000)).toBeUndefined();
    c.set('later', 'v', 10, 1_000, 200_000);
    expect(c.size).toBe(1); // everything else expired and was swept
    c.set('huge', 'v', 251, 1_000, 200_000);
    expect(c.get('huge', 200_000)).toBeUndefined();
  });

  it('keeps the Durable Object under its cap when every refresh is a new large answer', async () => {
    let now = 0;
    const big = JSON.stringify(Array.from({ length: 300 }, (_, i) => ({ id: `token-${i}`, pad: 'x'.repeat(1_500) })));
    const core = new GateCore((async () => new Response(big)) as typeof fetch, () => now);
    const cfg = readConfig({ ...baseVars, JUPITER_PLAN_RPM: '1000000', PER_IP_RPM: '100000' } as unknown as Env);
    for (let i = 0; i < 400; i++) {
      now += 10;
      const a = await core.call(cfg, undefined, { kind: 'refresh', ip: `ip${i}`, path: `/tokens/v2/toptraded/24h?limit=${i}`, cacheTtlMs: 300_000 });
      expect(a.status).toBe(200);
    }
    expect(core.cache.bytes).toBeLessThanOrEqual(GATE_CACHE_BYTES);
  });
});
