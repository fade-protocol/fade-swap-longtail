// POST /v1/faucet (src/faucet.ts): the devnet demo's devnet USDC, forwarded server side to Fade's
// devnet faucet; env devnet only, Fade Swap's origins only, one body shape in and out. Offline.
import { describe, expect, it } from 'vitest';
import type { Env } from '../src/config';
import { FADE_DEVNET_FAUCET, FAUCET_PATH, MAX_BODY_BYTES, faucetAnswer, handleFaucet } from '../src/faucet';
import worker from '../src/index';
import { baseVars, ORIGIN, TAKER } from './helpers';

const IP = '203.0.113.7';

const rig = (over: Partial<Env> = {}, answer: () => Response | Promise<Response> = () => Response.json({ usdc: '100000000', sol: '500000000' })) => {
  const calls: { url: string; init: RequestInit }[] = [];
  let limited = false;
  const env = {
    ...baseVars,
    NETWORK: 'devnet',
    ...over,
    IP_LIMIT: { limit: async () => ({ success: !limited }) },
  } as unknown as Env;
  const upstream = (async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return answer();
  }) as typeof fetch;
  const post = (body: string, init: { origin?: string | null; method?: string } = {}) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (init.origin !== null) headers.origin = init.origin ?? ORIGIN;
    const method = init.method ?? 'POST';
    return handleFaucet(new Request(`https://swap-api-devnet.example${FAUCET_PATH}`, { method, headers, body: method === 'POST' ? body : undefined }), env, IP, upstream);
  };
  return { env, calls, post, limit: () => void (limited = true) };
};

const owner = JSON.stringify({ owner: TAKER });

describe('the devnet faucet route', () => {
  it('forwards the owner to Fade’s devnet faucet without an Origin header, and answers what the page reads', async () => {
    const r = rig();
    const res = await r.post(owner);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ usdc: '100000000', sol: '500000000' });
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]!.url).toBe(FADE_DEVNET_FAUCET);
    expect(r.calls[0]!.init.method).toBe('POST');
    const headers = new Headers(r.calls[0]!.init.headers);
    expect(headers.has('origin')).toBe(false);
    expect([...headers.keys()]).toEqual(['content-type']);
    expect(JSON.parse(String(r.calls[0]!.init.body))).toEqual({ owner: TAKER });
  });

  it('exists on env devnet only: any other network, or none, answers 404 and calls nothing', async () => {
    for (const NETWORK of ['mainnet', undefined, 'Devnet']) {
      const r = rig({ NETWORK });
      expect((await r.post(owner)).status).toBe(404);
      expect(r.calls).toEqual([]);
    }
  });

  it('answers Fade Swap’s origins only, and a preflight for POST', async () => {
    const r = rig();
    expect((await r.post(owner, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await r.post(owner, { origin: null })).status).toBe(403);
    const pre = await r.post('', { method: 'OPTIONS' });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-methods')).toBe('POST');
    expect(pre.headers.get('access-control-allow-headers')).toBe('content-type');
    expect((await r.post('', { method: 'GET' })).status).toBe(405);
    expect(r.calls).toEqual([]);
  });

  it('refuses a body that is not one address, or too large, before calling the faucet', async () => {
    const r = rig();
    for (const body of ['', 'not json', '{}', '{"owner":"0x1234"}', '{"owner":12}', 'null'])
      expect((await r.post(body)).status, body).toBe(400);
    expect((await r.post(JSON.stringify({ owner: TAKER, pad: 'x'.repeat(MAX_BODY_BYTES) }))).status).toBe(413);
    expect(r.calls).toEqual([]);
  });

  it('per IP: refused before the faucet is called once the limit is spent', async () => {
    const r = rig();
    r.limit();
    const res = await r.post(owner);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
    expect(r.calls).toEqual([]);
  });

  it('passes the faucet’s refusals on, reduced to their fields, and a failure as 502', async () => {
    const retryAt = Date.UTC(2026, 11, 9, 13, 0, 0);
    let res = await rig({}, () => Response.json({ error: 'rate limited', retryAt, owner: TAKER }, { status: 429 })).post(owner);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'rate limited', retryAt });
    res = await rig({}, () => new Response('<html>', { status: 500 })).post(owner);
    expect(res.status).toBe(502);
    res = await rig({}, () => {
      throw new TypeError('network');
    }).post(owner);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'faucet unreachable' });
  });

  it('fails closed on a bad setting', async () => {
    const r = rig({ ALLOWED_ORIGINS: 'http://app.example' });
    expect((await r.post(owner)).status).toBe(503);
  });

  it('reduces an answer to the fields the page reads', () => {
    expect(faucetAnswer({ usdc: '1', sol: 'x', error: 'a\u0000b'.repeat(100), retryAt: -1, extra: 1 })).toEqual({ usdc: '1', error: 'ab'.repeat(60) });
    expect(faucetAnswer(null)).toEqual({});
  });

  it('is routed by the Worker before /v1/*', async () => {
    const env = { ...baseVars, NETWORK: 'mainnet' } as unknown as Env;
    const res = await worker.fetch(new Request(`https://swap.example${FAUCET_PATH}`, { method: 'POST', headers: { origin: ORIGIN }, body: owner }), env as never);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found' });
  });
});
