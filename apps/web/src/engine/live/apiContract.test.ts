// The contract between the page's client of Fade Swap's Worker (api.ts) and the Worker itself
// (apps/api/src/handler.ts), run in process: every call api.ts makes goes to the Worker's own
// `handle`, through the Worker's own test harness (apps/api/test/helpers.ts: Jupiter stubbed with
// recorded answers, the Durable Object and the rate limiter in memory, a fixed clock). So the
// parameters the client sends are the ones the Worker accepts (it refuses any other), and the
// answers the Worker shapes are the ones the client reads: neither side can change its half alone.
// The hand-made Worker answers other tests use (testing.ts `workerBuild`) are held to the real ones.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { address, type Address } from '@solana/kit';
import { ApiError, fetchBuild, isRouteTooLarge, fetchPrices, fetchQuote, fetchTokenSearch, fetchTopTokens, parseBuild, type SwapAsk } from './api';
import { OK_BUILDS, recorded, recordedRequest, workerBuild } from './testing';

/** The Worker's harness, as far as this test uses it (apps/api/test/helpers.ts). */
type Upstream = { status: number; body: unknown; headers?: Record<string, string> };
type Harness = {
  calls: { url: URL }[];
  clock: { now: number };
  answer: (prefix: string, a: Upstream) => void;
  get: (path: string, init?: { ip?: string; origin?: string | null }) => Promise<Response>;
};
type WorkerHarness = {
  harness: (vars?: Record<string, string | undefined>, limiterLimit?: number) => Promise<Harness>;
  fixtures: { tokensSearch: { body: unknown[] }; quoteUsdcSol: { body: Record<string, unknown> } };
  ORIGIN: string;
  TAKER: string;
  USDC: string;
  SOL: string;
};

// Loaded by its path, not imported: the Worker's types are Cloudflare's (workers-types), which this
// package's TypeScript (DOM) does not load. Vitest runs the harness as the Worker's own tests do.
const HARNESS = new URL('../../../../api/test/helpers.ts', import.meta.url).href;
let W: WorkerHarness;
beforeAll(async () => {
  W = (await import(/* @vite-ignore */ HARNESS)) as WorkerHarness;
});

/** Where the page reaches the Worker: any host, the harness answers by path. */
const API = 'https://swap-api.contract.test';

/** Points the page's `fetch` at the Worker in process, from the page's origin; records each path. */
const connect = (h: Harness, seen: string[] = []) => {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.origin !== API) throw new Error(`the client reached ${url.origin}, not the Worker`);
    seen.push(`${url.pathname}${url.search}`);
    return h.get(`${url.pathname}${url.search}`, { origin: W.ORIGIN });
  });
  return seen;
};

afterEach(() => vi.unstubAllGlobals());

const usdcSolAsk = (): SwapAsk => ({ inputMint: address(W.USDC), outputMint: address(W.SOL), amount: 100_000_000n, slippageBps: 50, maxAccounts: 40 });

describe('tokens and prices', () => {
  it('the top list and a search: every token the Worker shapes is read, field for field', async () => {
    const h = await W.harness();
    const seen = connect(h);
    const top = await fetchTopTokens(API);
    const search = await fetchTokenSearch(API, `${W.USDC},${W.SOL}`);
    // what the Worker answered, read raw
    const raw = (await (await h.get('/v1/tokens/top?category=toporganicscore&interval=24h&limit=50')).json()) as { tokens: Record<string, unknown>[] };
    expect(raw.tokens.length).toBeGreaterThan(0);
    expect(top).toHaveLength(raw.tokens.length);
    expect(search).toHaveLength(raw.tokens.length);
    top.forEach((t, i) => {
      const r = raw.tokens[i]!;
      expect(t).toEqual({
        id: r.id,
        name: r.name,
        symbol: r.symbol,
        icon: typeof r.icon === 'string' && r.icon.startsWith('https://') ? r.icon : null,
        decimals: r.decimals,
        tokenProgram: r.tokenProgram ?? null,
        usdPrice: r.usdPrice ?? null,
        liquidity: r.liquidity ?? null,
        isVerified: r.isVerified === true,
        tags: r.tags ?? [],
        isSus: r.isSus === true,
        // Jupiter's audit, for the risk sheet only (D18): present when the Worker knows any of it
        ...([r.mintAuthorityDisabled, r.freezeAuthorityDisabled, r.topHoldersPct, r.holderCount].some((v) => v !== null && v !== undefined)
          ? { audit: { mintAuthorityDisabled: r.mintAuthorityDisabled ?? null, freezeAuthorityDisabled: r.freezeAuthorityDisabled ?? null, topHoldersPct: r.topHoldersPct ?? null, holders: r.holderCount ?? null } }
          : {}),
      });
    });
    expect(seen).toEqual(['/v1/tokens/top?category=toporganicscore&interval=24h&limit=50', `/v1/tokens/search?query=${encodeURIComponent(`${W.USDC},${W.SOL}`)}`]);
  });

  it('prices: the mints asked are the mints priced', async () => {
    const h = await W.harness();
    connect(h);
    const prices = await fetchPrices(API, [W.SOL, W.USDC, W.SOL]);
    expect(Object.keys(prices).sort()).toEqual([W.SOL, W.USDC].sort());
    for (const p of Object.values(prices)) expect(p).toBeGreaterThan(0);
  });
});

describe('quote and build: the two-stage sign token', () => {
  it('a refresh quote reads as asked, with a quote-stage token the fresh quote turns into a build-stage one', async () => {
    const h = await W.harness();
    const seen = connect(h);
    const ask = usdcSolAsk();
    const refresh = await fetchQuote(API, ask);
    if (refresh.paused) throw new Error('paused');
    const q = W.fixtures.quoteUsdcSol.body;
    expect(refresh.quote).toMatchObject({ inAmount: 100_000_000n, outAmount: BigInt(q.outAmount as string), otherAmountThreshold: BigInt(q.otherAmountThreshold as string) });
    expect(refresh.quote.labels.length).toBeGreaterThan(0);
    expect(refresh.signTokenStage).toBe('quote');
    expect(refresh.signTokenExpiresAt).toBe(Math.floor(h.clock.now / 1000) + 60);

    const fresh = await fetchQuote(API, ask, { signToken: refresh.signToken!, taker: address(W.TAKER) });
    if (fresh.paused) throw new Error('paused');
    expect(fresh.signTokenStage).toBe('build');
    expect(fresh.quote).toEqual(refresh.quote);

    const build = await fetchBuild(API, { ...ask, taker: address(W.TAKER), transactionVersion: 1, signToken: fresh.signToken! });
    expect(build.transactionVersion).toBe(1);
    expect(build.quote.inAmount).toBe(100_000_000n);
    expect(new Set(build.routeMints)).toContain(W.USDC);
    expect(new Set(build.routeMints)).toContain(W.SOL);
    expect(build.lookupTables).toEqual([]);
    // every parameter the client sent was one the Worker takes (it answers 400 to any other)
    expect(seen.map((s) => s.split('?')[0])).toEqual(['/v1/quote', '/v1/quote', '/v1/build']);
  });

  it('a quote-stage token opens no build, and a build token is the taker’s own', async () => {
    const h = await W.harness();
    connect(h);
    const ask = usdcSolAsk();
    const refresh = await fetchQuote(API, ask);
    if (refresh.paused) throw new Error('paused');
    const asBuild = fetchBuild(API, { ...ask, taker: address(W.TAKER), transactionVersion: 1, signToken: refresh.signToken! });
    await expect(asBuild).rejects.toMatchObject({ status: 403, code: 'sign_token_invalid' });
    const fresh = await fetchQuote(API, ask, { signToken: refresh.signToken!, taker: address(W.TAKER) });
    if (fresh.paused) throw new Error('paused');
    const other = address('11111111111111111111111111111112');
    await expect(fetchBuild(API, { ...ask, taker: other, transactionVersion: 1, signToken: fresh.signToken! })).rejects.toMatchObject({ status: 403, code: 'sign_token_invalid' });
  });

  // Each build a Fade Swap swap may carry, recorded from Jupiter: through the Worker and back into
  // the client, it reads as the hand-made Worker answer of the other tests (testing.ts) reads.
  it.each(OK_BUILDS)('%s: the Worker’s build answer reads as the tests’ Worker answer does', async (name) => {
    const body = recorded(name);
    const req = new URL(recordedRequest(name));
    const ask: SwapAsk = {
      inputMint: address(body.inputMint),
      outputMint: address(body.outputMint),
      amount: BigInt(body.inAmount),
      slippageBps: body.slippageBps,
      maxAccounts: Number(req.searchParams.get('maxAccounts')),
    };
    const taker = address(req.searchParams.get('taker')!);
    const destination = req.searchParams.get('destinationTokenAccount');
    const h = await W.harness();
    // Jupiter's quote for the pair is the build's own quote fields
    h.answer('/swap/v1/quote', { status: 200, body });
    h.answer('/swap/v2/build', { status: 200, body });
    connect(h);
    const refresh = await fetchQuote(API, ask);
    if (refresh.paused) throw new Error('paused');
    const fresh = await fetchQuote(API, ask, { signToken: refresh.signToken!, taker });
    if (fresh.paused) throw new Error('paused');
    const build = await fetchBuild(API, {
      ...ask,
      taker,
      transactionVersion: body.transactionVersion,
      signToken: fresh.signToken!,
      ...(destination ? { destinationTokenAccount: address(destination) as Address } : {}),
    });
    expect(build).toEqual(parseBuild(workerBuild(body), { ...ask, transactionVersion: body.transactionVersion }));
    expect(fresh.quote.outAmount).toBe(BigInt(body.outAmount as string));
    // what reached Jupiter for the build: the client's ask, nothing it did not send
    const upstream = h.calls.map((c) => c.url).find((u) => u.pathname === '/swap/v2/build')!;
    expect(upstream.searchParams.get('taker')).toBe(taker);
    expect(upstream.searchParams.get('amount')).toBe(String(ask.amount));
    expect(upstream.searchParams.get('destinationTokenAccount')).toBe(destination);
  });
});

describe('every refusal the Worker answers, as the client reads it', () => {
  it('the kill switch: a quote reads paused, a build is refused as paused', async () => {
    const h = await W.harness({ SWAP_PAUSED: 'true' });
    connect(h);
    expect(await fetchQuote(API, usdcSolAsk())).toEqual({ paused: true });
    await expect(fetchBuild(API, { ...usdcSolAsk(), taker: address(W.TAKER), transactionVersion: 1, signToken: 'x' })).rejects.toMatchObject({ status: 503, code: 'paused' });
    expect(h.calls).toHaveLength(0);
  });

  it('busy: the per-IP limit carries its Retry-After to the client', async () => {
    const h = await W.harness({}, 1);
    connect(h);
    await fetchQuote(API, usdcSolAsk());
    const e = await fetchQuote(API, usdcSolAsk()).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e).toMatchObject({ status: 429, code: 'rate_limited', retryAfterSecs: 60 });
  });

  it('no route, and a failed or refused Jupiter answer', async () => {
    const h = await W.harness();
    connect(h);
    h.answer('/swap/v1/quote', { status: 400, body: { error: 'No routes found', errorCode: 'NO_ROUTES_FOUND' } });
    await expect(fetchQuote(API, usdcSolAsk())).rejects.toMatchObject({ status: 422, code: 'no_route' });
    h.clock.now += 60_000;
    h.answer('/swap/v1/quote', { status: 500, body: {} });
    await expect(fetchQuote(API, { ...usdcSolAsk(), amount: 200_000_000n })).rejects.toMatchObject({ status: 502, code: 'upstream_failed' });
    // an answer for another amount: the Worker refuses it before the client could
    h.answer('/swap/v1/quote', { status: 200, body: { ...W.fixtures.quoteUsdcSol.body, inAmount: '1' } });
    await expect(fetchQuote(API, { ...usdcSolAsk(), amount: 300_000_000n })).rejects.toMatchObject({ status: 502, code: 'upstream_answer_refused' });
  });

  it('a recorded build over Jupiter’s 64 account entries (USDC to USDT, 10 USD, at 40): the Worker answers route_too_large, the client reads a size refusal', async () => {
    const name = 'm4/usdc-usdt-10-ma40';
    const body = recorded(name);
    const req = new URL(recordedRequest(name));
    const ask: SwapAsk = { inputMint: address(body.inputMint), outputMint: address(body.outputMint), amount: BigInt(body.inAmount), slippageBps: body.slippageBps, maxAccounts: 40 };
    const taker = address(req.searchParams.get('taker')!);
    const h = await W.harness();
    h.answer('/swap/v1/quote', { status: 200, body });
    h.answer('/swap/v2/build', { status: 200, body });
    connect(h);
    const refresh = await fetchQuote(API, ask);
    if (refresh.paused) throw new Error('paused');
    const fresh = await fetchQuote(API, ask, { signToken: refresh.signToken!, taker });
    if (fresh.paused) throw new Error('paused');
    const e = await fetchBuild(API, { ...ask, taker, transactionVersion: 1, signToken: fresh.signToken!, destinationTokenAccount: address(req.searchParams.get('destinationTokenAccount')!) }).catch((x: unknown) => x);
    expect(e).toMatchObject({ status: 502, code: 'route_too_large' });
    expect(isRouteTooLarge(e)).toBe(true);
    // the client's own parser refuses the same answer the same way, had the Worker passed it
    expect(isRouteTooLarge((() => { try { return parseBuild(workerBuild(body), { ...ask, transactionVersion: 1 }); } catch (x) { return x; } })())).toBe(true);
  });

  it('a slippage above the Worker’s cap is a bad request', async () => {
    const h = await W.harness();
    connect(h);
    await expect(fetchQuote(API, { ...usdcSolAsk(), slippageBps: 301 })).rejects.toMatchObject({ status: 400, code: 'bad_request' });
    expect(h.calls).toHaveLength(0);
  });

  it('a build with no sign token secret set: build disabled, and the quotes carry no token', async () => {
    const h = await W.harness({ SIGN_TOKEN_SECRET: undefined });
    connect(h);
    expect(await fetchQuote(API, usdcSolAsk())).toMatchObject({ paused: false, signToken: null, signTokenStage: null, signTokenExpiresAt: null });
    await expect(fetchBuild(API, { ...usdcSolAsk(), taker: address(W.TAKER), transactionVersion: 1, signToken: 'x' })).rejects.toMatchObject({ status: 503, code: 'build_disabled' });
  });
});

// GET /v1/status (apps/api/src/status.ts) is public: whoever reads it, the page or anyone else,
// reads what the Worker answers on its own settings. Run on env mainnet's vars as wrangler.jsonc
// sets them, the answer holds booleans and modes only: no budget, cap or count of any section,
// whatever the counters hold; devnet's answer keeps them.
type StatusModule = {
  handleStatus: (
    request: Request,
    env: Record<string, unknown>,
    ip: string,
    sources: { gate: () => Promise<unknown>; rpc: () => Promise<unknown>; market?: () => Promise<unknown> },
    nowMs?: number,
    cache?: { body: string | null; atMs: number; detail: string | null },
  ) => Promise<Response>;
};
const STATUS = new URL('../../../../api/src/status.ts', import.meta.url).href;
const WRANGLER = new URL('../../../../api/wrangler.jsonc?raw', import.meta.url).href;

describe('GET /v1/status, as any caller reads it', () => {
  const GATE = {
    planRpm: 600,
    budget: 480,
    reserved: 120,
    signCap: 240,
    perCallerReserved: 4,
    perIpRpm: 30,
    used: 77,
    signUsed: 11,
    blockedForSecs: 9,
    trackedIps: 5,
    refusals: { thisMinute: { ip: 1, budget: 2, sign: 3, caller: 4, upstream: 5 }, lastMinute: { ip: 6, budget: 7, sign: 8, caller: 9, upstream: 10 } },
  };
  const MARKET = { state: 'ok', minuteCap: 100, dailyCap: 5000, perIpRpm: 20, used: { minute: 3, day: 4 }, blockedForSecs: 0 };

  const answer = async (network: 'devnet' | 'mainnet') => {
    const { handleStatus } = (await import(/* @vite-ignore */ STATUS)) as StatusModule;
    const raw = ((await import(/* @vite-ignore */ WRANGLER)) as { default: string }).default;
    const config = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, '')) as { env: Record<string, { vars: Record<string, string> }> };
    const env = {
      ...config.env[network]!.vars,
      SWAP_PAUSED: 'false',
      JUPITER_API_KEY: 'jupiter-key-for-the-contract-test',
      SIGN_TOKEN_SECRET: 'sign-token-secret-for-the-contract-test-0123456789',
      RPC_UPSTREAM_URL: 'https://rpc.contract.test/',
      IP_LIMIT: { limit: async () => ({ success: true }) },
    };
    const sources = { gate: async () => GATE, rpc: async () => ({ minute: 12, day: 3456 }), market: async () => MARKET };
    const res = await handleStatus(new Request('https://swap-api.contract.test/v1/status'), env, '203.0.113.0', sources, Date.UTC(2026, 11, 6), { body: null, atMs: 0, detail: null });
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  };

  const figures = (v: unknown, path = '$'): string[] =>
    typeof v === 'number' ? [path] : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => figures(x, `${path}.${k}`)) : [];

  it('on mainnet: booleans and modes only, no figure anywhere', async () => {
    const body = await answer('mainnet');
    expect(figures(body)).toEqual([]);
    expect(body).toEqual({
      service: 'swapback-api',
      detail: 'flags',
      at: '2026-12-06T00:00:00.000Z',
      swap: { state: 'ok', paused: false, jupiterKey: true, buildRoute: true },
      jupiter: { state: 'ok', blocked: true },
      rpc: { state: 'ok' },
      market: { state: 'ok', blocked: false },
    });
  });

  it('on devnet: the limits and counts', async () => {
    const body = await answer('devnet');
    expect(body.detail).toBe('counts');
    expect(body.jupiter).toEqual({ state: 'ok', ...GATE });
    expect((body.rpc as { used: unknown }).used).toEqual({ minute: 12, day: 3456 });
  });
});
