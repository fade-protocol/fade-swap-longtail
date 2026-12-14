import { describe, expect, it, vi } from 'vitest';
import { BoundedCache } from '../src/cache';
import { EXCLUDED_DEXES } from '../src/handler';
import { buildPath, buildToken, clone, fixtures, harness, KEY, ORIGIN, quotePath, SECRET, SOL, TAKER, USDC } from './helpers';

const body = async (r: Response) => (await r.json()) as Record<string, any>;
const signToken = async (h: Awaited<ReturnType<typeof harness>>, ip?: string) => (await body(await h.get(quotePath(), { ip }))).signToken as string;

describe('CORS and methods', () => {
  it('answers Fade Swap’s origins only', async () => {
    const h = await harness();
    const ok = await h.get(`/v1/prices?ids=${USDC}`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(ok.headers.get('vary')).toBe('Origin');
    const bad = await h.get(`/v1/prices?ids=${USDC}`, { origin: 'https://evil.example' });
    expect(bad.status).toBe(403);
    expect(bad.headers.get('access-control-allow-origin')).toBeNull();
    const pre = await h.get('/v1/quote', { method: 'OPTIONS' });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-methods')).toBe('GET');
  });

  it('serves GET only, on five routes; nothing signs or sends', async () => {
    const h = await harness();
    for (const p of ['/v1/tokens/search', '/v1/tokens/top', '/v1/prices', '/v1/quote', '/v1/build']) {
      expect((await h.get(p, { method: 'POST' })).status).toBe(405);
    }
    for (const p of ['/', '/v1/sign', '/v1/send', '/v1/swap', '/swap/v1/quote']) expect((await h.get(p)).status).toBe(404);
    expect(h.calls).toHaveLength(0);
  });

  it('fails closed on a bad setting', async () => {
    const h = await harness({ JUPITER_PLAN_RPM: 'lots' });
    expect((await h.get(quotePath())).status).toBe(503);
    const h2 = await harness({ ALLOWED_ORIGINS: 'http://app.example' });
    expect((await h2.get(quotePath())).status).toBe(503);
  });
});

describe('tokens and prices', () => {
  it('search: validated query, key sent upstream only, answer reshaped', async () => {
    const h = await harness();
    const r = await h.get(`/v1/tokens/search?query=${USDC},${SOL}`);
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(text).not.toContain(KEY);
    expect(JSON.parse(text).tokens).toHaveLength(2);
    expect(h.calls[0]!.url.href).toBe(`https://api.jup.ag/tokens/v2/search?query=${encodeURIComponent(`${USDC},${SOL}`)}`);
    expect(h.calls[0]!.headers.get('x-api-key')).toBe(KEY);
    expect((await h.get('/v1/tokens/search?query=%3Cscript%3E')).status).toBe(400);
  });

  it('keyless when no key is set', async () => {
    const h = await harness({ JUPITER_API_KEY: undefined });
    await h.get('/v1/tokens/top');
    expect(h.calls[0]!.url.pathname).toBe('/tokens/v2/toporganicscore/24h');
    expect(h.calls[0]!.headers.has('x-api-key')).toBe(false);
  });

  it('prices: at most 50 mints, sorted so callers share the cache', async () => {
    const h = await harness();
    await h.get(`/v1/prices?ids=${SOL},${USDC}`);
    await h.get(`/v1/prices?ids=${USDC},${SOL}`);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]!.url.searchParams.get('ids')).toBe(`${USDC},${SOL}`);
    const many = Array.from({ length: 51 }, (_, i) => (i < 10 ? SOL.slice(0, -1) + i : USDC)).join(',');
    expect((await h.get(`/v1/prices?ids=${many}`)).status).toBe(400);
  });
});

describe('quote', () => {
  it('answers the quote, the kill switch and a sign token; caches 10 s across callers', async () => {
    const h = await harness();
    const r = await h.get(quotePath());
    const b = await body(r);
    expect(r.status).toBe(200);
    expect(b.paused).toBe(false);
    expect(b.quote.outAmount).toBe(fixtures.quoteUsdcSol.body.outAmount);
    expect(b.signToken).toMatch(/^\d{10}\.[A-Za-z0-9_-]{43}$/);
    expect(Object.fromEntries(h.calls[0]!.url.searchParams)).toEqual({
      inputMint: USDC,
      outputMint: SOL,
      amount: '100000000',
      slippageBps: '50',
      maxAccounts: '40',
      swapMode: 'ExactIn',
      restrictIntermediateTokens: 'true',
      excludeDexes: EXCLUDED_DEXES.join(','),
    });
    h.clock.now += 9_000;
    expect((await h.get(quotePath(), { ip: '198.51.100.1' })).status).toBe(200);
    expect(h.calls).toHaveLength(1);
    h.clock.now += 1_001;
    await h.get(quotePath());
    expect(h.calls).toHaveLength(2);
  });

  it('says where the time went: the per-IP limit, the Gate, and whether it called Jupiter', async () => {
    const h = await harness();
    const first = await h.get(quotePath());
    expect(first.headers.get('server-timing')).toMatch(/^ip;dur=\d+, gate;dur=\d+;desc="jupiter"$/);
    expect(first.headers.get('timing-allow-origin')).toBe(ORIGIN);
    // the same quote within its 10 s: this isolate's cache, the Gate not called
    expect((await h.get(quotePath())).headers.get('server-timing')).toMatch(/^ip;dur=\d+, gate;desc="not called"$/);
    // another isolate: the Gate's cache, Jupiter not called again
    const { handle } = await import('../src/handler');
    const elsewhere = await handle(new Request(`https://swapback-api.example${quotePath()}`, { headers: { 'cf-connecting-ip': '198.51.100.9', origin: ORIGIN } }), h.env, h.clock.now, { cache: new BoundedCache<unknown>(1024 * 1024) });
    expect(elsewhere.status).toBe(200);
    expect(h.calls).toHaveLength(1);
    expect(elsewhere.headers.get('server-timing')).toMatch(/^ip;dur=\d+, gate;dur=\d+;desc="cached"$/);
  });

  it('says "refused", never "jupiter", when the Gate refused the call itself: Fade Swap’s own limits, not the Jupiter plan', async () => {
    const timingOf = (r: Response) => r.headers.get('server-timing')?.replace(/dur=\d+/g, 'dur=N');
    const amountEcho = (url: URL) => ({ status: 200, body: { ...clone(fixtures.quoteUsdcSol.body), inAmount: url.searchParams.get('amount') } });
    // Jupiter's own 429: Jupiter was called, the plan's limit answered
    const h = await harness();
    h.answer('/swap/v1/quote', { status: 429, body: { error: 'rate limited' }, headers: { 'x-ratelimit-reset': String(Math.floor(h.clock.now / 1000) + 30) } });
    const limited = await h.get(quotePath());
    expect(limited.status).toBe(429);
    expect(h.calls).toHaveLength(1);
    expect(timingOf(limited)).toBe('ip;dur=N, gate;dur=N;desc="jupiter"');
    // the block after it: another quote and a price read refused by the Gate, Jupiter not called
    h.clock.now += 1_000;
    const blocked = await h.get(quotePath({ amount: '200000000' }), { ip: '198.51.100.20' });
    const blockedPrice = await h.get(`/v1/prices?ids=${SOL}`, { ip: '198.51.100.21' });
    expect([blocked.status, blockedPrice.status]).toEqual([429, 429]);
    expect(h.calls).toHaveLength(1);
    expect(timingOf(blocked)).toBe('ip;dur=N, gate;dur=N;desc="refused"');
    expect(timingOf(blockedPrice)).toBe('ip;dur=N, gate;dur=N;desc="refused"');

    // the refresh share of the budget (B - R) spent: the next refresh refused, Jupiter not called
    const spent = await harness();
    spent.answer('/swap/v1/quote', amountEcho);
    let refused: Response | null = null;
    for (let i = 1; i <= 100 && !refused; i++) {
      const r = await spent.get(quotePath({ amount: String(100_000_000 + i) }), { ip: `10.0.${i}.1` });
      if (r.status === 429) refused = r;
      else expect(timingOf(r)).toBe('ip;dur=N, gate;dur=N;desc="jupiter"');
    }
    expect(await refused!.clone().json()).toMatchObject({ error: 'busy' });
    const called = spent.calls.length;
    expect(timingOf(refused!)).toBe('ip;dur=N, gate;dur=N;desc="refused"');
    expect(spent.calls).toHaveLength(called);

    // the Gate's own per-IP window (the edge binding let a burst through)
    const window = await harness({ PER_IP_RPM: '3' }, 100);
    window.answer('/swap/v1/quote', amountEcho);
    for (let i = 1; i <= 3; i++) expect((await window.get(quotePath({ amount: String(300_000_000 + i) }))).status).toBe(200);
    const overIp = await window.get(quotePath({ amount: '300000009' }));
    expect(await overIp.clone().json()).toMatchObject({ error: 'rate_limited' });
    expect(window.calls).toHaveLength(3);
    expect(timingOf(overIp)).toBe('ip;dur=N, gate;dur=N;desc="refused"');

    // the Gate gave no answer: neither Jupiter nor its cache
    const down = await harness();
    down.env.GATE = { idFromName: () => ({}), get: () => ({ call: async () => Promise.reject(new Error('the Durable Object is overloaded')) }) } as unknown as typeof down.env.GATE;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failed = await down.get(quotePath());
    expect(failed.status).toBe(500);
    expect(timingOf(failed)).toBe('ip;dur=N, gate;dur=N;desc="failed"');
    expect(down.calls).toHaveLength(0);
    errors.mockRestore();
  });

  it('kill switch: every quote says paused, Jupiter is not called, build is refused', async () => {
    const h = await harness({ SWAP_PAUSED: 'true' });
    const q = await h.get(quotePath());
    expect(q.status).toBe(200);
    expect(await body(q)).toEqual({ paused: true });
    const b = await h.get(buildPath({ signToken: '1796040000.' + 'A'.repeat(43) }));
    expect(b.status).toBe(503);
    expect(await body(b)).toEqual({ error: 'paused', paused: true });
    expect(h.calls).toHaveLength(0);
  });

  it('refuses inputs out of bounds before calling Jupiter', async () => {
    const h = await harness();
    for (const o of [{ amount: '0' }, { amount: '1.5' }, { slippageBps: '301' }, { inputMint: 'x' }, { outputMint: USDC }, { maxAccounts: '65' }, { platformFeeBps: '100' }] as Record<string, string>[]) {
      const r = await h.get(quotePath(o));
      expect(r.status, JSON.stringify(o)).toBe(400);
    }
    expect(h.calls).toHaveLength(0);
  });

  it('maps no route to 422', async () => {
    const h = await harness();
    h.answer('/swap/v1/quote', { status: 400, body: { error: 'No routes found', errorCode: 'NO_ROUTES_FOUND' } });
    const r = await h.get(quotePath());
    expect(r.status).toBe(422);
    expect(await body(r)).toEqual({ error: 'no_route', paused: false });
  });

  it('an answer for another swap is refused', async () => {
    const h = await harness();
    const wrong = clone(fixtures.quoteUsdcSol.body);
    wrong.inAmount = '1';
    h.answer('/swap/v1/quote', { status: 200, body: wrong });
    const r = await h.get(quotePath());
    expect(r.status).toBe(502);
    expect(await body(r)).toEqual({ error: 'upstream_answer_refused' });
  });
});

describe('build', () => {
  it('needs a build token: from the fresh quote, for the same swap, caller and taker', async () => {
    const h = await harness();
    const quoteStage = await signToken(h);
    expect((await h.get(buildPath())).status).toBe(403);
    expect((await h.get(buildPath({ signToken: quoteStage }))).status).toBe(403);
    const t = await buildToken(h);
    expect((await h.get(buildPath({ signToken: t, amount: '100000001' }))).status).toBe(403);
    expect((await h.get(buildPath({ signToken: t, taker: SOL }))).status).toBe(403);
    expect((await h.get(buildPath({ signToken: t }), { ip: '198.51.100.9' })).status).toBe(403);
    h.clock.now += 61_000;
    expect((await h.get(buildPath({ signToken: t }))).status).toBe(403);
    expect(h.calls.filter((c) => c.url.pathname === '/swap/v2/build')).toHaveLength(0);
  });

  it('the fresh quote needs the taker and a quote token, and always reaches Jupiter', async () => {
    const h = await harness();
    const q = await signToken(h);
    expect((await h.get(quotePath({ signToken: q }))).status).toBe(400);
    expect((await h.get(quotePath({ signToken: q, taker: 'me' }))).status).toBe(400);
    expect((await h.get(quotePath({ signToken: '1796040000.' + 'A'.repeat(43), taker: TAKER }))).status).toBe(403);
    const before = h.calls.length;
    const r = await body(await h.get(quotePath({ signToken: q, taker: TAKER })));
    expect(r.signTokenStage).toBe('build');
    expect(h.calls.length).toBe(before + 1);
  });

  it('returns checked instructions, and only the allowed parameters reach Jupiter', async () => {
    const h = await harness();
    const t = await buildToken(h);
    const r = await h.get(buildPath({ signToken: t }));
    expect(r.status).toBe(200);
    const b = (await body(r)).build;
    expect(b.transactionVersion).toBe(1);
    expect(b.swapInstruction.programId).toBe('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4');
    expect(typeof b.blockhash).toBe('string');
    const call = h.calls.find((c) => c.url.pathname === '/swap/v2/build')!;
    expect(Object.fromEntries(call.url.searchParams)).toEqual({
      inputMint: USDC,
      outputMint: SOL,
      amount: '100000000',
      slippageBps: '50',
      maxAccounts: '40',
      taker: TAKER,
      transactionVersion: '1',
      wrapAndUnwrapSol: 'true',
      excludeDexes: EXCLUDED_DEXES.join(','),
    });
    for (const o of [
      { feeAccount: TAKER },
      { tipAmount: '1' },
      { transactionVersion: '2' },
      { taker: 'me' },
      { destinationTokenAccount: 'not-an-address' },
      { destinationTokenAccount: '1'.repeat(45) },
      { payer: 'me' },
      { excludeDexes: 'Phoenix' },
      { dexes: 'Phoenix' },
    ] as Record<string, string>[]) {
      expect((await h.get(buildPath({ signToken: t, ...o }))).status, JSON.stringify(o)).toBe(400);
    }
  });

  it('forwards the destination account and the payer, each a Solana address, and nothing else new', async () => {
    const h = await harness();
    const t = await buildToken(h);
    const r = await h.get(buildPath({ signToken: t, destinationTokenAccount: USDC, payer: SOL }));
    expect(r.status).toBe(200);
    const call = h.calls.find((c) => c.url.pathname === '/swap/v2/build')!;
    expect(call.url.searchParams.get('destinationTokenAccount')).toBe(USDC);
    expect(call.url.searchParams.get('payer')).toBe(SOL);
    expect(call.url.searchParams.get('excludeDexes')).toBe('Pump.fun Amm,Pump.fun,Manifest,Phoenix,OpenBook V2,Bonkswap');
    // a repeated parameter is refused, the sign token still binds the build
    expect((await h.get(buildPath({ signToken: t, destinationTokenAccount: USDC }) + '&destinationTokenAccount=' + SOL)).status).toBe(400);
    expect((await h.get(buildPath({ destinationTokenAccount: USDC }))).status).toBe(403);
  });

  it('every quote excludes the venues that leave an account behind, and a caller cannot change that', async () => {
    const h = await harness();
    await h.get(quotePath());
    const call = h.calls.find((c) => c.url.pathname === '/swap/v1/quote')!;
    expect(call.url.searchParams.get('excludeDexes')).toBe(EXCLUDED_DEXES.join(','));
    expect((await h.get(quotePath({ excludeDexes: '' }))).status).toBe(400);
    expect((await h.get(quotePath({ dexes: 'Manifest' }))).status).toBe(400);
  });

  it('never caches a build', async () => {
    const h = await harness();
    const t = await buildToken(h);
    await h.get(buildPath({ signToken: t }));
    await h.get(buildPath({ signToken: t }));
    expect(h.calls.filter((c) => c.url.pathname === '/swap/v2/build')).toHaveLength(2);
  });

  it('refuses a build that injects an instruction', async () => {
    const h = await harness();
    const evil = clone(fixtures.buildUsdcSol.body) as Record<string, any>;
    evil.otherInstructions = [{ programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', accounts: [{ pubkey: SOL, isSigner: true, isWritable: true }], data: 'BA==' }];
    h.answer('/swap/v2/build', { status: 200, body: evil });
    const t = await buildToken(h);
    const r = await h.get(buildPath({ signToken: t }));
    expect(r.status).toBe(502);
  });

  it('answers route_too_large for a build over 64 account entries in one instruction, any other refusal stays upstream_answer_refused', async () => {
    const h = await harness();
    const big = clone(fixtures.buildUsdcSol.body) as Record<string, any>;
    const first = big.swapInstruction.accounts[0];
    big.swapInstruction.accounts = Array.from({ length: 65 }, () => ({ ...first, isSigner: false }));
    h.answer('/swap/v2/build', { status: 200, body: big });
    const t = await buildToken(h);
    const r = await h.get(buildPath({ signToken: t }));
    expect(r.status).toBe(502);
    expect(await body(r)).toEqual({ error: 'route_too_large' });
  });

  it('a build over 64 account entries that is also wrong otherwise answers upstream_answer_refused, not route_too_large', async () => {
    for (const spoil of [
      (b: Record<string, any>) => delete b.blockhashWithMetadata,
      (b: Record<string, any>) => (b.swapInstruction.programId = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
    ]) {
      const h = await harness();
      const big = clone(fixtures.buildUsdcSol.body) as Record<string, any>;
      const first = big.swapInstruction.accounts[0];
      big.swapInstruction.accounts = Array.from({ length: 65 }, () => ({ ...first, isSigner: false }));
      spoil(big);
      h.answer('/swap/v2/build', { status: 200, body: big });
      const t = await buildToken(h);
      const r = await h.get(buildPath({ signToken: t }));
      expect(r.status).toBe(502);
      expect(await body(r)).toEqual({ error: 'upstream_answer_refused' });
    }
  });

  it('is off without a usable sign token secret', async () => {
    const h = await harness({ SIGN_TOKEN_SECRET: 'too short' });
    expect((await body(await h.get(quotePath()))).signToken).toBeNull();
    const r = await h.get(buildPath({ signToken: '1796040000.' + 'A'.repeat(43) }));
    expect(r.status).toBe(503);
    expect(h.calls.filter((c) => c.url.pathname === '/swap/v2/build')).toHaveLength(0);
    expect(SECRET.length).toBeGreaterThanOrEqual(32);
  });
});

describe('budget, limits and Jupiter 429', () => {
  it('refreshes run out first; the reserved part still lets a signature through', async () => {
    const h = await harness();
    const t = await buildToken(h); // a buyer about to sign (2 calls); then 40 others refresh
    let ok = 0;
    let last: Response | null = null;
    for (let i = 1; i <= 40; i++) {
      last = await h.get(quotePath({ amount: String(1_000_000 * i) }), { ip: `198.51.100.${i}` });
      if (last.status === 200 || last.status === 502) ok++;
      else break;
    }
    expect(ok).toBe(34); // B - R = 36 in the window, the buyer's 2 included
    expect(last!.status).toBe(429);
    expect(Number(last!.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(last!.headers.get('access-control-expose-headers')).toBe('Retry-After');
    expect((await h.get(buildPath({ signToken: t }))).status).toBe(200);
  });

  it('limits one caller to K sign calls a minute, the fresh quote included', async () => {
    const h = await harness();
    const t = await buildToken(h);
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await h.get(buildPath({ signToken: t }))).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
  });

  it('256 /64s of one /56 share one K: they cannot take R', async () => {
    const h = await harness();
    let tokens = 0;
    for (let i = 0; i < 256; i++) {
      const ip = `2001:db8:1:ab${i.toString(16).padStart(2, '0')}::1`;
      const q = (await body(await h.get(quotePath(), { ip }))).signToken as string;
      const fresh = await body(await h.get(quotePath({ signToken: q, taker: TAKER }), { ip }));
      if (fresh.signTokenStage !== 'build') continue;
      tokens++;
      for (let k = 0; k < 4; k++) await h.get(buildPath({ signToken: fresh.signToken }), { ip });
    }
    const signCalls = h.calls.filter((c) => c.url.pathname === '/swap/v2/build').length + tokens;
    expect(signCalls).toBeLessThanOrEqual(4);
    // a real buyer elsewhere still gets through
    const t = await buildToken(h, '198.51.100.77');
    expect((await h.get(buildPath({ signToken: t }), { ip: '198.51.100.77' })).status).toBe(200);
  });

  it('limits each IP before the Durable Object: a flood of refused requests never reaches it', async () => {
    const h = await harness({}, 3);
    const s = [];
    for (let i = 0; i < 200; i++) s.push((await h.get(`/v1/prices?ids=${USDC}`)).status);
    expect(s.slice(0, 4)).toEqual([200, 200, 200, 429]);
    expect(s.filter((x) => x === 429)).toHaveLength(197);
    expect(h.gateCalls).toBe(1); // one miss; the other two were this isolate's cache hits
    expect((await h.get(`/v1/prices?ids=${USDC}`, { ip: '198.51.100.2' })).status).toBe(200);
  });

  it('serves cache hits from the isolate without reaching the Durable Object', async () => {
    const h = await harness();
    for (let i = 0; i < 100; i++) expect((await h.get(`/v1/prices?ids=${SOL},${USDC}`, { ip: `198.51.100.${i}` })).status).toBe(200);
    expect(h.gateCalls).toBe(1);
    expect(h.calls).toHaveLength(1);
  });

  it('one search, whatever the order of its mints', async () => {
    const h = await harness();
    await h.get(`/v1/tokens/search?query=${USDC},${SOL}`);
    await h.get(`/v1/tokens/search?query=${SOL},${USDC}`);
    expect(h.calls).toHaveLength(1);
  });

  it('the exact per-IP count in the Durable Object still holds behind the binding', async () => {
    const h = await harness({ PER_IP_RPM: '3' }, 1000);
    const s = [];
    for (let i = 0; i < 4; i++) s.push((await h.get(`/v1/prices?ids=${i === 0 ? USDC : SOL}${i > 1 ? ',' + USDC : ''}${i > 2 ? ',' + 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN' : ''}`)).status);
    expect(s).toEqual([200, 200, 200, 429]);
  });

  it('on Jupiter’s 429, answers Retry-After from x-ratelimit-reset and stops calling it', async () => {
    const h = await harness();
    const reset = Math.floor(h.clock.now / 1000) + 7;
    h.answer('/swap/v1/quote', { status: 429, body: { error: 'Too many requests' }, headers: { 'x-ratelimit-reset': String(reset) } });
    const r = await h.get(quotePath());
    expect(r.status).toBe(429);
    expect(r.headers.get('retry-after')).toBe('7');
    h.answer('/swap/v1/quote', { status: 200, body: fixtures.quoteUsdcSol.body });
    h.clock.now += 3_000;
    const r2 = await h.get(quotePath());
    expect(r2.status).toBe(429);
    expect(r2.headers.get('retry-after')).toBe('4');
    expect(h.calls).toHaveLength(1);
    h.clock.now += 4_000;
    expect((await h.get(quotePath())).status).toBe(200);
  });
});
