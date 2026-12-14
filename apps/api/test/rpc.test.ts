import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/config';
import { ALLOWED_RPC_METHODS, BUSY, MAX_RPC_ANSWER_BYTES, MAX_RPC_BODY_BYTES, READ_DEADLINE_MS, READ_HEDGE_MS, READ_RETRY_PAUSE_MS, RETRY_SHARE_BPS, RETRY_TOKENS_MAX, RPC_METHODS, RetryBudget, STATUS_TIMEOUT_MS, SWAP_TIMEOUT_MS, handleRpc, readRpcCall, RpcRefused, type TakeRpc } from '../src/rpc';
import { HISTORY_DAYS, LEASE_MS, leaseSlots, READ_SHARE_BPS, RpcBudgetCore, type DayCount, type RpcDay, type RpcKind } from '../src/rpcBudgetCore';
import worker from '../src/index';
import { DAY_KEY, RpcBudget } from '../src/rpcBudget';
import { USDC, SOL, baseVars } from './helpers';
// recorded by apps/web src/engine/live/rpcCalls.test.ts from @solana/kit, as the live engine calls it
import engineCalls from './fixtures/engine-rpc-calls.json';

const SITE = 'https://swap.fade.finance';
/** Stands for the provider's endpoint and its key: a test value, never a real one. */
const UPSTREAM = 'https://rpc-provider.test/key-0123456789abcdef';
const TX = 'A'.repeat(400);
const SPL_TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const SIG = '5'.repeat(88);

/** One call of each method, as the live engine sends it (@solana/kit's wire form). */
export const ENGINE_CALLS: Record<string, unknown[]> = {
  getMultipleAccounts: [[USDC, SOL], { encoding: 'base64', dataSlice: { offset: 0, length: 166 } }],
  getTokenAccountsByOwner: [USDC, { programId: SPL_TOKEN }, { encoding: 'base64', dataSlice: { offset: 0, length: 72 }, commitment: 'confirmed' }],
  getLatestBlockhash: [{ commitment: 'confirmed' }],
  simulateTransaction: [TX, { encoding: 'base64', commitment: 'confirmed', sigVerify: false, replaceRecentBlockhash: false, accounts: { addresses: [USDC], encoding: 'base64' }, innerInstructions: true }],
  sendTransaction: [TX, { encoding: 'base64', skipPreflight: true }],
  getSignatureStatuses: [[SIG]],
};

/** The first send (the web app's live/send.ts): the same method, the preflight on. */
export const ENGINE_FIRST_SEND: unknown[] = [TX, { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed' }];

const rpcBody = (method: string, params: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({ jsonrpc: '2.0', id: '7', method, params, ...extra });

/** The provider's answer to its `n`-th call (from 0), which may watch the call's signal. */
type Reply = (n: number, signal: AbortSignal) => Response | Promise<Response>;

interface H {
  env: Env;
  upstream: { url: string; init: RequestInit }[];
  takes: RpcKind[];
  /** The per-IP limit's counts, by key: every ask it was asked about, refused or not. */
  ipHits: Map<string, number>;
  call: (body: string, init?: { origin?: string | null; method?: string; ip?: string }) => Promise<Response>;
  answer: (r: Reply) => void;
}

/** A retry budget that never runs out: for the tests of what a second ask does, not of how many go. */
const unlimited = () => new RetryBudget(10_000, 1_000_000);

const harness = (vars: Record<string, string | undefined> = {}, take?: TakeRpc, ipLimit = 1_000_000, retries: RetryBudget = unlimited()): H => {
  const upstream: H['upstream'] = [];
  const takes: RpcKind[] = [];
  let reply: Reply = () => new Response('{"jsonrpc":"2.0","id":"7","result":{"value":null}}', { status: 200 });
  const hits = new Map<string, number>();
  const env = {
    ...baseVars,
    ALLOWED_ORIGINS: SITE,
    RPC_MINUTE_CAP: '1000',
    RPC_DAILY_CAP: '100000',
    RPC_PER_IP_RPM: '120',
    RPC_UPSTREAM_URL: UPSTREAM,
    ...vars,
  } as unknown as Env;
  env.RPC_IP_LIMIT = {
    limit: async ({ key }: { key: string }) => {
      const n = (hits.get(key) ?? 0) + 1;
      hits.set(key, n);
      return { success: n <= ipLimit };
    },
  } as RateLimit;
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    upstream.push({ url: String(input), init: init ?? {} });
    return reply(upstream.length - 1, init?.signal ?? new AbortController().signal);
  }) as typeof fetch;
  const takeRpc: TakeRpc = take ?? (async (kind) => {
    takes.push(kind);
    return { ok: true };
  });
  return {
    env,
    upstream,
    takes,
    ipHits: hits,
    answer: (r) => {
      reply = r;
    },
    call: (body, init = {}) => {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      const origin = init.origin === undefined ? SITE : init.origin;
      if (origin !== null) headers.origin = origin;
      const method = init.method ?? 'POST';
      const req = new Request(`${SITE}/rpc`, { method, headers, body: method === 'POST' ? body : undefined });
      return handleRpc(req, env, init.ip ?? '203.0.113.7', takeRpc, fetcher, retries);
    },
  };
};

const errorOf = async (r: Response) => ((await r.json()) as { error: { code: number; message: string } }).error;

afterEach(() => vi.restoreAllMocks());

describe('the RPC proxy’s allowlist', () => {
  it('forwards exactly the six methods the live engine calls', () => {
    expect([...ALLOWED_RPC_METHODS].sort()).toEqual(['getLatestBlockhash', 'getMultipleAccounts', 'getSignatureStatuses', 'getTokenAccountsByOwner', 'sendTransaction', 'simulateTransaction']);
    expect([...new Set(engineCalls.map((c) => c.method))].sort()).toEqual([...ALLOWED_RPC_METHODS].sort());
  });

  it.each(engineCalls.map((c) => [c.method, c] as const))('forwards the engine’s own %s call, as @solana/kit sends it, unchanged', async (_, c) => {
    const h = harness();
    const r = await h.call(JSON.stringify(c));
    expect(r.status).toBe(200);
    expect(JSON.parse(String(h.upstream[0]!.init.body))).toEqual(c);
  });

  it.each([...Object.entries(ENGINE_CALLS), ['sendTransaction', ENGINE_FIRST_SEND] as const])('forwards %s as the engine sends it, rebuilt from its checked fields', async (method, params) => {
    const h = harness();
    const r = await h.call(rpcBody(method, params));
    expect(r.status).toBe(200);
    expect(h.upstream).toHaveLength(1);
    expect(h.upstream[0]!.url).toBe(UPSTREAM);
    expect(h.upstream[0]!.init.redirect).toBe('manual');
    expect(JSON.parse(String(h.upstream[0]!.init.body))).toEqual({ jsonrpc: '2.0', id: '7', method, params });
  });

  it.each([
    'getProgramAccounts',
    'getAccountInfo',
    'getBalance',
    'getTransaction',
    'getSignaturesForAddress',
    'getParsedTokenAccountsByOwner',
    'getTokenAccountsByDelegate',
    'requestAirdrop',
    'getBlock',
    'accountSubscribe',
    'constructor',
    '__proto__',
    'hasOwnProperty',
    'toString',
    'GetMultipleAccounts',
  ])('never forwards %s', async (method) => {
    const h = harness();
    const r = await h.call(rpcBody(method, []));
    expect(r.status).toBe(400);
    expect((await errorOf(r)).message).toMatch(/not one Fade Swap forwards/);
    expect(h.upstream).toHaveLength(0);
    expect(h.takes).toHaveLength(0);
  });

  it.each([
    ['a batch', JSON.stringify([JSON.parse(rpcBody('getLatestBlockhash', []))])],
    ['a request with another key', rpcBody('getLatestBlockhash', [], { extra: 1 })],
    ['JSON-RPC 1.0', JSON.stringify({ jsonrpc: '1.0', id: 1, method: 'getLatestBlockhash', params: [] })],
    ['a long id', JSON.stringify({ jsonrpc: '2.0', id: 'x'.repeat(40), method: 'getLatestBlockhash', params: [] })],
    ['an object id', JSON.stringify({ jsonrpc: '2.0', id: {}, method: 'getLatestBlockhash', params: [] })],
    ['params that are not an array', rpcBody('getLatestBlockhash', { commitment: 'confirmed' })],
    ['jsonParsed accounts', rpcBody('getMultipleAccounts', [[USDC], { encoding: 'jsonParsed' }])],
    ['accounts without their encoding', rpcBody('getMultipleAccounts', [[USDC]])],
    ['101 accounts', rpcBody('getMultipleAccounts', [Array(101).fill(USDC), { encoding: 'base64' }])],
    ['an account that is not an address', rpcBody('getMultipleAccounts', [['not-an-address'], { encoding: 'base64' }])],
    ['an unknown config key', rpcBody('getMultipleAccounts', [[USDC], { encoding: 'base64', filters: [] }])],
    ['held tokens as jsonParsed', rpcBody('getTokenAccountsByOwner', [USDC, { programId: SPL_TOKEN }, { encoding: 'jsonParsed', dataSlice: { offset: 0, length: 72 } }])],
    ['held tokens without a data slice', rpcBody('getTokenAccountsByOwner', [USDC, { programId: SPL_TOKEN }, { encoding: 'base64' }])],
    ['held tokens past their amount', rpcBody('getTokenAccountsByOwner', [USDC, { programId: SPL_TOKEN }, { encoding: 'base64', dataSlice: { offset: 0, length: 165 } }])],
    ['held tokens from another offset', rpcBody('getTokenAccountsByOwner', [USDC, { programId: SPL_TOKEN }, { encoding: 'base64', dataSlice: { offset: 32, length: 40 } }])],
    ['held tokens without a config', rpcBody('getTokenAccountsByOwner', [USDC, { programId: SPL_TOKEN }])],
    ['Token-2022 accounts', rpcBody('getTokenAccountsByOwner', [USDC, { programId: TOKEN_2022 }, { encoding: 'base64', dataSlice: { offset: 0, length: 72 } }])],
    ['another program’s accounts', rpcBody('getTokenAccountsByOwner', [USDC, { programId: SOL }, { encoding: 'base64', dataSlice: { offset: 0, length: 72 } }])],
    ['token accounts by mint', rpcBody('getTokenAccountsByOwner', [USDC, { mint: USDC }, { encoding: 'base64', dataSlice: { offset: 0, length: 72 } }])],
    ['a filter with two keys', rpcBody('getTokenAccountsByOwner', [USDC, { programId: SPL_TOKEN, mint: USDC }, { encoding: 'base64', dataSlice: { offset: 0, length: 72 } }])],
    ['an owner that is not an address', rpcBody('getTokenAccountsByOwner', ['not-an-address', { programId: SPL_TOKEN }, { encoding: 'base64', dataSlice: { offset: 0, length: 72 } }])],
    ['a commitment that does not exist', rpcBody('getLatestBlockhash', [{ commitment: 'max' }])],
    ['a transaction above 4,096 bytes', rpcBody('sendTransaction', ['A'.repeat(5468), { encoding: 'base64' }])],
    ['a transaction that is not base64', rpcBody('sendTransaction', ['not base64!', { encoding: 'base64' }])],
    ['a base58 transaction', rpcBody('sendTransaction', [TX, { encoding: 'base58' }])],
    ['a rebroadcast request', rpcBody('sendTransaction', [TX, { encoding: 'base64', maxRetries: 3 }])],
    ['a simulation whose inner instructions flag is not a boolean', rpcBody('simulateTransaction', [TX, { encoding: 'base64', innerInstructions: 'yes' }])],
    ['a simulation of 65 accounts', rpcBody('simulateTransaction', [TX, { encoding: 'base64', accounts: { addresses: Array(65).fill(USDC), encoding: 'base64' } }])],
    ['a history search', rpcBody('getSignatureStatuses', [[SIG], { searchTransactionHistory: true }])],
    ['17 signatures', rpcBody('getSignatureStatuses', [Array(17).fill(SIG)])],
    ['too many parameters', rpcBody('getLatestBlockhash', [{}, {}])],
    ['a body that is not JSON', '{"jsonrpc":'],
  ])('refuses %s before any call', async (_, body) => {
    const h = harness();
    const r = await h.call(body);
    expect(r.status).toBe(400);
    expect(h.upstream).toHaveLength(0);
    expect(h.takes).toHaveLength(0);
  });

  it('refuses a body above its size before reading it as JSON', async () => {
    const h = harness();
    const r = await h.call(rpcBody('getLatestBlockhash', [], { pad: 'x'.repeat(MAX_RPC_BODY_BYTES) }));
    expect(r.status).toBe(413);
    expect(h.upstream).toHaveLength(0);
  });

  it('sends the request it checked, never the caller’s bytes: a duplicate key cannot smuggle another method upstream', async () => {
    const h = harness();
    // JSON.parse keeps the last "method", a parser upstream may keep the first
    const smuggled = '{"jsonrpc":"2.0","id":"7","method":"getProgramAccounts","params":["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"],"method":"getLatestBlockhash","params":[]}';
    expect((await h.call(smuggled)).status).toBe(200);
    const sent = String(h.upstream[0]!.init.body);
    expect(sent).toBe('{"jsonrpc":"2.0","id":"7","method":"getLatestBlockhash","params":[]}');
    expect(sent).not.toContain('getProgramAccounts');
  });

  it('rebuilds the request: a config key the method allows but the caller did not send is not added', () => {
    const c = readRpcCall(rpcBody('sendTransaction', [TX, { encoding: 'base64' }]));
    expect(JSON.parse(c.body)).toEqual({ jsonrpc: '2.0', id: '7', method: 'sendTransaction', params: [TX, { encoding: 'base64' }] });
    expect(() => readRpcCall(rpcBody('sendTransaction', [TX]))).toThrow(RpcRefused);
  });

  it('gives each method its kind for the caps', () => {
    expect(Object.fromEntries(Object.entries(RPC_METHODS).map(([m, x]) => [m, x.kind]))).toEqual({
      getMultipleAccounts: 'read',
      getTokenAccountsByOwner: 'read',
      getLatestBlockhash: 'read',
      simulateTransaction: 'swap',
      sendTransaction: 'send',
      getSignatureStatuses: 'send',
    });
  });
});

describe('the RPC proxy’s origin, methods and kill switch', () => {
  it('answers Fade Swap’s own origin only, and a POST only', async () => {
    const h = harness();
    expect((await h.call(rpcBody('getLatestBlockhash', []), { origin: null })).status).toBe(403);
    expect((await h.call(rpcBody('getLatestBlockhash', []), { origin: 'https://evil.example' })).status).toBe(403);
    expect((await h.call('', { method: 'GET' })).status).toBe(405);
    const pre = await h.call('', { method: 'OPTIONS' });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe(SITE);
    expect(pre.headers.get('access-control-allow-methods')).toBe('POST');
    expect(h.upstream).toHaveLength(0);
  });

  it('is off without its secret, and paused stops simulations and sends but not reads', async () => {
    const off = harness({ RPC_UPSTREAM_URL: undefined });
    const r = await off.call(rpcBody('getLatestBlockhash', []));
    expect(r.status).toBe(503);
    expect((await errorOf(r)).message).toBe('rpc_disabled');
    const paused = harness({ SWAP_PAUSED: 'true' });
    for (const m of ['simulateTransaction', 'sendTransaction', 'getSignatureStatuses']) expect((await paused.call(rpcBody(m, ENGINE_CALLS[m]))).status).toBe(503);
    expect((await paused.call(rpcBody('sendTransaction', ENGINE_FIRST_SEND))).status).toBe(503);
    expect((await paused.call(rpcBody('getMultipleAccounts', ENGINE_CALLS.getMultipleAccounts))).status).toBe(200);
    expect(paused.upstream).toHaveLength(1);
  });

  it('fails closed on a bad setting, naming the setting, never the upstream value', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const vars of [{ RPC_UPSTREAM_URL: 'http://rpc-provider.test/key-0123456789abcdef' }, { RPC_MINUTE_CAP: 'many' }, { RPC_DAILY_CAP: '5' }]) {
      const h = harness(vars);
      const r = await h.call(rpcBody('getLatestBlockhash', []));
      expect(r.status).toBe(503);
      expect(h.upstream).toHaveLength(0);
    }
    expect(errors.mock.calls.flat().join(' ')).not.toMatch(/key-0123456789abcdef/);
  });
});

describe('the RPC proxy never shows its upstream', () => {
  it('answers with its own headers only, and words its failures without the URL', async () => {
    const logs = [vi.spyOn(console, 'warn').mockImplementation(() => {}), vi.spyOn(console, 'error').mockImplementation(() => {}), vi.spyOn(console, 'log').mockImplementation(() => {})];
    const h = harness();
    h.answer(() => new Response('{"jsonrpc":"2.0","id":"7","result":1}', { status: 200, headers: { 'set-cookie': 'provider=1', 'x-provider-node': 'n1' } }));
    const ok = await h.call(rpcBody('getLatestBlockhash', []));
    expect(ok.headers.get('set-cookie')).toBeNull();
    expect(ok.headers.get('x-provider-node')).toBeNull();
    const bodies: string[] = [];
    h.answer(() => {
      throw new TypeError(`fetch failed: ${UPSTREAM}`);
    });
    const unreachable = await h.call(rpcBody('getLatestBlockhash', []));
    expect(unreachable.status).toBe(502);
    bodies.push(await unreachable.text());
    h.answer(() => new Response(`upstream error at ${UPSTREAM}`, { status: 500 }));
    const failed = await h.call(rpcBody('getLatestBlockhash', []));
    expect(failed.status).toBe(502);
    bodies.push(await failed.text());
    h.answer(() => new Response(null, { status: 302, headers: { location: 'https://elsewhere.test/' } }));
    expect((await h.call(rpcBody('getLatestBlockhash', []))).status).toBe(502);
    for (const b of bodies) expect(b).not.toContain('rpc-provider.test');
    expect(logs.flatMap((l) => l.mock.calls.flat()).join(' ')).not.toContain('rpc-provider.test');
  });

  it('refuses an answer above its size', async () => {
    const h = harness();
    h.answer(() => new Response('x'.repeat(4 * 1024 * 1024 + 1), { status: 200 }));
    expect((await h.call(rpcBody('getLatestBlockhash', []))).status).toBe(502);
  });

  it('passes the provider’s 429 on as busy', async () => {
    const h = harness();
    h.answer(() => new Response('', { status: 429 }));
    const r = await h.call(rpcBody('getLatestBlockhash', []));
    expect(r.status).toBe(429);
    expect((await errorOf(r)).message).toBe(BUSY);
  });
});

describe('the RPC proxy gives the provider a bounded time', () => {
  afterEach(() => vi.useRealTimers());
  const ok = () => new Response('{"jsonrpc":"2.0","id":"7","result":1}', { status: 200 });
  /** The provider answering `answer` after `ms` on the (fake) clock, or the ask's own end (its time up, or ended) first. */
  const after = (ms: number, signal: AbortSignal, answer: () => Response = ok) =>
    new Promise<Response>((resolve, reject) => {
      const t = setTimeout(() => resolve(answer()), ms);
      signal.addEventListener('abort', () => {
        clearTimeout(t);
        reject(signal.reason);
      });
    });
  /** A call run on the fake clock to its answer: the answer, and when it came (ms after the call). */
  const timed = async (p: Promise<Response>, runMs = 20_000) => {
    const t0 = Date.now();
    let at = -1;
    const answered = p.then((r) => {
      at = Date.now() - t0;
      return r;
    });
    await vi.advanceTimersByTimeAsync(runMs);
    return { r: await answered, at };
  };
  const quiet = () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  };
  const read = rpcBody('getMultipleAccounts', ENGINE_CALLS.getMultipleAccounts);

  it('gives a read 6 s for its whole answer, and asks it a second time beside the first after 2 s: the first answer is used, the other ended', async () => {
    expect([READ_HEDGE_MS, READ_DEADLINE_MS]).toEqual([2_000, 6_000]);
    quiet();
    vi.useFakeTimers();
    // the first ask stalls (a lost call), the second answers at once: answered 2 s in, not 6
    const stalled = harness();
    stalled.answer((n, signal) => after(n === 0 ? 60_000 : 230, signal));
    const a = await timed(stalled.call(read));
    expect(a.r.status).toBe(200);
    expect(a.at).toBe(READ_HEDGE_MS + 230);
    expect(stalled.upstream).toHaveLength(2);
    expect(stalled.takes).toEqual(['read', 'read']);
    expect(stalled.upstream[0]!.init.signal!.aborted).toBe(true);
    // the first answers before the second could: the first is used, never cut short
    const slow = harness();
    slow.answer((_, signal) => after(2_500, signal));
    const b = await timed(slow.call(read));
    expect(b.r.status).toBe(200);
    expect(b.at).toBe(2_500);
    expect(slow.upstream).toHaveLength(2);
    expect(slow.upstream[1]!.init.signal!.aborted).toBe(true);
    // a read answered within 2 s is asked once
    const fast = harness();
    fast.answer((_, signal) => after(1_900, signal));
    expect((await timed(fast.call(read))).at).toBe(1_900);
    expect(fast.upstream).toHaveLength(1);
    // no answer in 6 s from either: the read fails then, upstream_timeout
    const lost = harness();
    lost.answer((_, signal) => after(60_000, signal));
    const c = await timed(lost.call(read));
    expect(c.r.status).toBe(502);
    expect((await errorOf(c.r)).message).toBe('upstream_timeout');
    expect(c.at).toBe(READ_DEADLINE_MS);
    expect(lost.upstream).toHaveLength(2);
  });

  it.each([400, 429, 500])('a hedge answered %i ends no first ask: the first ask’s 200 at 2.5 s is used, as with no hedge', async (status) => {
    quiet();
    vi.useFakeTimers();
    const h = harness();
    h.answer((n, signal) => (n === 0 ? after(2_500, signal) : new Response('', { status })));
    const a = await timed(h.call(read));
    expect([a.r.status, a.at]).toEqual([200, 2_500]);
    expect(h.upstream).toHaveLength(2);
    expect(h.upstream[0]!.init.signal!.aborted).toBe(false);
  });

  it('the first ask lost, its hedge refused: the refusal answers at 6 s (busy for a 429), never upstream_timeout', async () => {
    quiet();
    vi.useFakeTimers();
    for (const [status, code, message] of [[429, 429, BUSY], [500, 502, 'upstream_failed']] as const) {
      const h = harness();
      h.answer((n, signal) => (n === 0 ? after(60_000, signal) : new Response('', { status })));
      const a = await timed(h.call(read));
      // the first ask could still have answered 200 until its 6 s: the refusal waits for it
      expect([a.r.status, a.at]).toEqual([code, READ_DEADLINE_MS]);
      expect((await errorOf(a.r)).message).toBe(message);
      expect(h.upstream).toHaveLength(2);
    }
  });

  it('a provider slow on every call: each read answered at its own pace up to 6 s; an instance asks a second time its first slow read, then one read in five (the retry budget)', async () => {
    expect([RETRY_SHARE_BPS, RETRY_TOKENS_MAX]).toEqual([2_000, 5]);
    quiet();
    vi.useFakeTimers();
    for (const ms of [2_500, 4_500, 5_900]) {
      const h = harness({}, undefined, 1_000_000, new RetryBudget());
      h.answer((_, signal) => after(ms, signal));
      const reads = 50;
      const hedged: number[] = [];
      for (let i = 1; i <= reads; i++) {
        const before = h.upstream.length;
        const { r, at } = await timed(h.call(read), 10_000);
        expect(r.status).toBe(200);
        expect(at).toBe(ms);
        if (h.upstream.length - before === 2) hedged.push(i);
      }
      // the one second ask held at the start, then each one the reads earned, a fifth of a read each:
      // the bound per instance, one plus a fifth of its reads
      expect(hedged).toEqual([1, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50]);
      expect(h.upstream).toHaveLength(reads + 1 + (reads * RETRY_SHARE_BPS) / 10_000);
      expect(h.takes).toHaveLength(h.upstream.length);
    }
  });

  it('an instance holding its five second asks after a quiet stretch asks its next six slow reads twice, then one read in five', async () => {
    quiet();
    vi.useFakeTimers();
    const h = harness({}, undefined, 1_000_000, new RetryBudget());
    h.answer((_, signal) => after(100, signal));
    for (let i = 0; i < 25; i++) expect((await timed(h.call(read))).r.status).toBe(200);
    expect(h.upstream).toHaveLength(25);
    h.answer((_, signal) => after(2_500, signal));
    const hedged: number[] = [];
    for (let i = 1; i <= 16; i++) {
      const before = h.upstream.length;
      expect((await timed(h.call(read), 10_000)).at).toBe(2_500);
      if (h.upstream.length - before === 2) hedged.push(i);
    }
    // RETRY_TOKENS_MAX held (not the six the 25 reads earned), plus what the slow reads earn
    expect(hedged).toEqual([1, 2, 3, 4, 5, 6, 11, 16]);
  });

  it('a second ask the caps or the per-IP limit refused is given back: the next slow read is still asked twice', async () => {
    quiet();
    vi.useFakeTimers();
    for (const refusing of ['ip', 'caps'] as const) {
      let takes = 0;
      let hits = 0;
      // one second ask held, none earned: only a token given back asks a read twice again
      const h = harness({}, async () => (++takes === 2 && refusing === 'caps' ? { ok: false, retryAfterSecs: 7 } : { ok: true }), 1_000_000, new RetryBudget(0, 1));
      h.env.RPC_IP_LIMIT = { limit: async () => ({ success: !(++hits === 2 && refusing === 'ip') }) } as RateLimit;
      h.answer((_, signal) => after(2_500, signal));
      const a = await timed(h.call(read));
      expect([a.r.status, a.at]).toEqual([200, 2_500]);
      expect(h.upstream).toHaveLength(1);
      expect((await timed(h.call(read))).r.status).toBe(200);
      expect(h.upstream).toHaveLength(3);
    }
  });

  it('a second ask is counted against the per-IP limit as the first was: one caller never gets more calls than RPC_PER_IP_RPM', async () => {
    quiet();
    vi.useFakeTimers();
    // a provider at 2.5 s on every call, one caller sending 130 reads: 120 reach it, no more
    const h = harness({}, undefined, 120, new RetryBudget());
    h.answer((_, signal) => after(2_500, signal));
    const pending = Array.from({ length: 130 }, () => h.call(read));
    await vi.advanceTimersByTimeAsync(10_000);
    const answers = (await Promise.all(pending)).map((r) => ({ r }));
    expect(h.upstream.length).toBeLessThanOrEqual(120);
    expect(answers.filter((a) => a.r.status === 200)).toHaveLength(120);
    expect(answers.filter((a) => a.r.status === 429)).toHaveLength(10);
    // the per-IP limit refusing a hedge: not sent, the first ask's answer used
    const one = harness({}, undefined, 1);
    one.answer((_, signal) => after(2_500, signal));
    const a = await timed(one.call(read));
    expect([a.r.status, a.at]).toEqual([200, 2_500]);
    expect(one.upstream).toHaveLength(1);
    expect(one.ipHits.get('203.0.113.7')).toBe(2);
    expect(one.takes).toEqual(['read']);
  });

  it('a read whose gateway fails (502, 503, 504) or that cannot connect: asked again after a random pause of 50 to 250 ms, counted again, never at once', async () => {
    expect(READ_RETRY_PAUSE_MS).toEqual([50, 250]);
    quiet();
    vi.useFakeTimers();
    for (const first of [() => new Response('', { status: 502 }), () => new Response('', { status: 503 }), () => new Response('', { status: 504 }), () => Promise.reject(new TypeError('fetch failed'))]) {
      for (const draw of [0, 0.999]) {
        vi.spyOn(Math, 'random').mockReturnValue(draw);
        const h = harness();
        const askedAt: number[] = [];
        h.answer((n, signal) => {
          askedAt.push(Date.now());
          return n === 0 ? first() : after(100, signal);
        });
        const { r } = await timed(h.call(read));
        expect(r.status).toBe(200);
        expect(h.upstream).toHaveLength(2);
        expect(h.takes).toEqual(['read', 'read']);
        expect(h.ipHits.get('203.0.113.7')).toBe(2);
        expect(askedAt[1]! - askedAt[0]!).toBe(draw === 0 ? 50 : 249);
        vi.mocked(Math.random).mockRestore();
      }
    }
    // the budget spent: the gateway's failure answered as is, not asked again
    const spent = harness({}, undefined, 1_000_000, new RetryBudget(0, 1));
    spent.answer(() => new Response('', { status: 503 }));
    expect((await timed(spent.call(read))).r.status).toBe(502);
    expect((await timed(spent.call(read))).r.status).toBe(502);
    expect(spent.upstream).toHaveLength(3);
  });

  it('a read is asked twice at most, never after any other answer; refused by the caps after a failure, busy', async () => {
    quiet();
    for (const status of [200, 400, 429, 500]) {
      const once = harness();
      once.answer(() => new Response(status === 200 ? '{"jsonrpc":"2.0","id":"7","result":1}' : '', { status }));
      await once.call(rpcBody('getLatestBlockhash', []));
      expect(once.upstream).toHaveLength(1);
    }
    // an answer too large, declared or read: refused, never asked again
    for (const big of [() => new Response('{}', { status: 200, headers: { 'content-length': String(MAX_RPC_ANSWER_BYTES + 1) } }), () => new Response(new Uint8Array(MAX_RPC_ANSWER_BYTES + 1), { status: 200 })]) {
      const once = harness();
      once.answer(big);
      const tooLarge = await once.call(read);
      expect(tooLarge.status).toBe(502);
      expect((await errorOf(tooLarge)).message).toBe('upstream_too_large');
      expect(once.upstream).toHaveLength(1);
    }
    vi.useFakeTimers();
    // the caps spent by the first ask, the gateway failing: busy, the provider not asked again
    let takes = 0;
    const spent = harness({}, async () => (takes++ === 0 ? { ok: true } : { ok: false, retryAfterSecs: 7 }));
    spent.answer(() => new Response('', { status: 503 }));
    const busy = (await timed(spent.call(read))).r;
    expect(busy.status).toBe(429);
    expect(busy.headers.get('retry-after')).toBe('7');
    expect(spent.upstream).toHaveLength(1);
    // the caps refusing a hedge: not sent, the first ask's answer used
    takes = 0;
    const hedgeRefused = harness({}, async () => (takes++ === 0 ? { ok: true } : { ok: false, retryAfterSecs: 7 }));
    hedgeRefused.answer((_, signal) => after(3_000, signal));
    const a = await timed(hedgeRefused.call(read));
    expect([a.r.status, a.at]).toEqual([200, 3_000]);
    expect(hedgeRefused.upstream).toHaveLength(1);
  });

  it('a second ask whose count fails (the per-IP limit or the caps’ Durable Object throwing): not sent, its token given back, the first ask’s answer used', async () => {
    quiet();
    vi.useFakeTimers();
    /** One second ask held and none earned (only a token given back asks a read twice again); the per-IP limit or the take throwing at its `n`-th call. */
    const failingCount = (where: 'ip' | 'caps', n: number) => {
      let takes = 0;
      let hits = 0;
      const h = harness(
        {},
        async () => {
          if (++takes === n && where === 'caps') throw new Error('the Durable Object is overloaded');
          return { ok: true };
        },
        1_000_000,
        new RetryBudget(0, 1),
      );
      h.env.RPC_IP_LIMIT = {
        limit: async () => {
          if (++hits === n && where === 'ip') throw new Error('the rate limit binding failed');
          return { success: true };
        },
      } as RateLimit;
      return h;
    };
    for (const where of ['ip', 'caps'] as const) {
      // the hedge's count fails at 2 s: the first ask's 200 at 2.5 s, as with no hedge
      const hedge = failingCount(where, 2);
      hedge.answer((_, signal) => after(2_500, signal));
      const a = await timed(hedge.call(read));
      expect([a.r.status, a.at]).toEqual([200, 2_500]);
      expect(hedge.upstream).toHaveLength(1);
      expect(JSON.parse(String(vi.mocked(console.log).mock.calls.at(-1)![0]))).toMatchObject({ status: 200, attempts: 1, again: 'failed' });
      // its token given back: the next slow read is hedged
      expect((await timed(hedge.call(read))).r.status).toBe(200);
      expect(hedge.upstream).toHaveLength(3);
      // a gateway's 503 whose retry's count fails: the 503 answered (upstream_failed), the token given back
      const retry = failingCount(where, 2);
      retry.answer((n) => new Response(n < 2 ? '' : '{"jsonrpc":"2.0","id":"7","result":1}', { status: n < 2 ? 503 : 200 }));
      const b = await timed(retry.call(read));
      expect(b.r.status).toBe(502);
      expect((await errorOf(b.r)).message).toBe('upstream_failed');
      expect(retry.upstream).toHaveLength(1);
      expect(JSON.parse(String(vi.mocked(console.warn).mock.calls.at(-1)![0]))).toMatchObject({ status: 502, upstream: 503, attempts: 1, again: 'failed' });
      expect((await timed(retry.call(read))).r.status).toBe(200);
      expect(retry.upstream).toHaveLength(3);
    }
  });

  it('a first answer that comes while its hedge is being counted is used at once: the hedge not sent, its token given back', async () => {
    quiet();
    vi.useFakeTimers();
    for (const slow of ['ip', 'caps'] as const) {
      let takes = 0;
      let hits = 0;
      const h = harness(
        {},
        async () => {
          // the hedge's take (the second) 300 ms away: a far Durable Object, a lease write
          if (++takes === 2 && slow === 'caps') await new Promise((r) => setTimeout(r, 300));
          return { ok: true };
        },
        1_000_000,
        new RetryBudget(0, 1),
      );
      h.env.RPC_IP_LIMIT = {
        limit: async () => {
          if (++hits === 2 && slow === 'ip') await new Promise((r) => setTimeout(r, 300));
          return { success: true };
        },
      } as RateLimit;
      // the provider answers at 2.1 s, while the hedge decided at 2 s is being counted (until 2.3 s)
      h.answer((_, signal) => after(2_100, signal));
      const a = await timed(h.call(read));
      expect([a.r.status, a.at]).toEqual([200, 2_100]);
      expect(h.upstream).toHaveLength(1);
      expect(JSON.parse(String(vi.mocked(console.log).mock.calls.at(-1)![0]))).toMatchObject({ status: 200, attempts: 1, again: null });
      // the count under way ends all the same: the per-IP limit and the caps counted a hedge never sent
      expect([hits, takes]).toEqual([2, 2]);
      // its token given back: the next slow read is hedged
      h.answer((_, signal) => after(2_500, signal));
      expect((await timed(h.call(read))).r.status).toBe(200);
      expect(h.upstream).toHaveLength(3);
    }
  });

  it('gives a status read one 2 s attempt, a simulation and a send one 10 s attempt: never asked again here', async () => {
    expect([STATUS_TIMEOUT_MS, SWAP_TIMEOUT_MS]).toEqual([2_000, 10_000]);
    quiet();
    vi.useFakeTimers();
    for (const [m, limit] of [['getSignatureStatuses', STATUS_TIMEOUT_MS], ['simulateTransaction', SWAP_TIMEOUT_MS], ['sendTransaction', SWAP_TIMEOUT_MS]] as const) {
      const h = harness();
      h.answer(() => new Response('', { status: 503 }));
      expect((await timed(h.call(rpcBody(m, ENGINE_CALLS[m])))).r.status).toBe(502);
      h.answer((_, signal) => after(60_000, signal));
      const lost = await timed(h.call(rpcBody(m, ENGINE_CALLS[m])));
      expect(lost.r.status).toBe(502);
      expect((await errorOf(lost.r)).message).toBe('upstream_timeout');
      expect(lost.at).toBe(limit);
      expect(h.upstream).toHaveLength(2);
      expect(h.takes).toHaveLength(2);
    }
  });

  it('says where each call’s time went: a Server-Timing header and one log line, durations and the method only', async () => {
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = harness({}, undefined, 1);
    const r = await h.call(rpcBody('getLatestBlockhash', []));
    expect(r.headers.get('server-timing')).toMatch(/^ip;dur=\d+, take;dur=\d+, upstream;dur=\d+;desc="1 attempt"$/);
    expect(r.headers.get('timing-allow-origin')).toBe(SITE);
    expect(logs).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(logs.mock.calls[0]![0]))).toEqual({ route: '/rpc', method: 'getLatestBlockhash', status: 200, upstream: 200, upstreamMs: expect.any(Number), attempts: 1, again: null, takeMs: expect.any(Number), ipMs: expect.any(Number) });
    // refused before the provider: a line too, the provider not named
    const refused = await h.call(rpcBody('getLatestBlockhash', []));
    expect(refused.status).toBe(429);
    expect(refused.headers.get('server-timing')).toMatch(/upstream;dur=0;desc="0 attempts"$/);
    expect(JSON.parse(String(logs.mock.calls[1]![0]))).toMatchObject({ method: 'getLatestBlockhash', status: 429, upstream: null, attempts: 0 });
    // the provider failing: a warning, its status, what became of the second ask, never its URL
    const failing = harness();
    failing.answer(() => {
      throw new TypeError(`fetch failed: ${UPSTREAM}`);
    });
    expect((await failing.call(read)).status).toBe(502);
    const spent = harness({}, undefined, 1_000_000, new RetryBudget(0, 1));
    spent.answer(() => new Response('', { status: 503 }));
    await spent.call(read);
    await spent.call(read);
    expect(warns).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String(warns.mock.calls[0]![0]))).toMatchObject({ method: 'getMultipleAccounts', status: 502, upstream: 'unreachable', attempts: 2, again: 'retry' });
    expect(JSON.parse(String(warns.mock.calls[2]![0]))).toMatchObject({ method: 'getMultipleAccounts', status: 502, upstream: 503, attempts: 1, again: 'budget' });
    expect(JSON.stringify([...logs.mock.calls, ...warns.mock.calls])).not.toContain('rpc-provider.test');
  });
});

describe('the RPC proxy’s own caps', () => {
  it('says Fade Swap is busy past the per-IP limit, before the Durable Object counts it', async () => {
    const h = harness({}, undefined, 2);
    expect((await h.call(rpcBody('getLatestBlockhash', []))).status).toBe(200);
    expect((await h.call(rpcBody('getLatestBlockhash', []))).status).toBe(200);
    const r = await h.call(rpcBody('getLatestBlockhash', []));
    expect(r.status).toBe(429);
    expect((await errorOf(r)).message).toBe(BUSY);
    expect(r.headers.get('retry-after')).toBe('60');
    expect(h.takes).toHaveLength(2);
    expect(h.upstream).toHaveLength(2);
    // another caller is not held back
    expect((await h.call(rpcBody('getLatestBlockhash', []), { ip: '198.51.100.1' })).status).toBe(200);
  });

  it('says Fade Swap is busy when the minute cap is spent: reads stop at their share, sends go on to the cap', async () => {
    const clock = { now: Date.UTC(2026, 11, 1, 12, 0, 0) };
    const core = new RpcBudgetCore(() => clock.now);
    const caps = { minuteCap: 10, dailyCap: 1000 };
    const h = harness({ RPC_MINUTE_CAP: '10', RPC_DAILY_CAP: '1000' }, async (kind) => core.take(kind, caps));
    const reads = Math.floor((10 * READ_SHARE_BPS) / 10_000);
    for (let i = 0; i < reads; i++) expect((await h.call(rpcBody('getLatestBlockhash', []))).status).toBe(200);
    const refused = await h.call(rpcBody('getLatestBlockhash', []));
    expect(refused.status).toBe(429);
    expect((await errorOf(refused)).message).toBe(BUSY);
    expect((await h.call(rpcBody('simulateTransaction', ENGINE_CALLS.simulateTransaction))).status).toBe(429);
    expect((await h.call(rpcBody('sendTransaction', ENGINE_CALLS.sendTransaction))).status).toBe(200);
    expect((await h.call(rpcBody('sendTransaction', ENGINE_CALLS.sendTransaction))).status).toBe(429);
    expect(h.upstream).toHaveLength(reads + 1);
    clock.now += 60_000;
    expect((await h.call(rpcBody('getLatestBlockhash', []))).status).toBe(200);
  });

  it('counts a UTC day, kept across a restart of its Durable Object', () => {
    const clock = { now: Date.UTC(2026, 11, 1, 23, 59, 0) };
    let stored: DayCount | null = null;
    const caps = { minuteCap: 100, dailyCap: 100 };
    const a = new RpcBudgetCore(() => clock.now, null, (d) => (stored = d));
    for (let i = 0; i < 50; i++) {
      expect(a.take('send', caps).ok).toBe(true);
      clock.now += 1_000;
    }
    // a new instance the same day goes on from the stored count
    const b = new RpcBudgetCore(() => clock.now, stored, (d) => (stored = d));
    expect(stored!.n).toBe(50);
    clock.now = Date.UTC(2026, 11, 2, 0, 30, 0);
    const c = new RpcBudgetCore(() => clock.now, { day: '2026-12-01', n: 100 });
    expect(c.take('read', caps).ok).toBe(true);
    // the day's cap, then busy until the next UTC day
    clock.now = Date.UTC(2026, 11, 1, 10, 0, 0);
    const d = new RpcBudgetCore(() => clock.now, { day: '2026-12-01', n: 90 });
    const r = d.take('read', caps);
    expect(r).toEqual({ ok: false, retryAfterSecs: 14 * 3600 });
    expect(d.take('send', caps).ok).toBe(true);
    expect(b).toBeDefined();
  });
});

describe('the Worker’s routes', () => {
  it('sends /rpc to the proxy and its budget, /v1/* to the Jupiter proxy, and serves no page without assets', async () => {
    const takes: RpcKind[] = [];
    const env = {
      ...baseVars,
      ALLOWED_ORIGINS: SITE,
      RPC_MINUTE_CAP: '1000',
      RPC_DAILY_CAP: '100000',
      RPC_PER_IP_RPM: '120',
      RPC_BUDGET: { idFromName: () => ({}), get: () => ({ take: async (k: RpcKind) => (takes.push(k), { ok: false, retryAfterSecs: 3 }) }) },
      RPC_IP_LIMIT: { limit: async () => ({ success: true }) },
      RPC_UPSTREAM_URL: UPSTREAM,
    } as unknown as Env;
    const rpc = await worker.fetch(new Request(`${SITE}/rpc`, { method: 'POST', headers: { origin: SITE }, body: rpcBody('getLatestBlockhash', []) }), env);
    expect(rpc.status).toBe(429);
    expect(takes).toEqual(['read']);
    const page = await worker.fetch(new Request(`${SITE}/`), env);
    expect(page.status).toBe(404);
    const v1 = await worker.fetch(new Request(`${SITE}/v1/nothing`), env);
    expect(v1.status).toBe(404);
    expect(await v1.json()).toEqual({ error: 'not_found' });
  });
});

describe('the RPC counter keeps its days (one endpoint may serve several of Fade\'s consumers)', () => {
  it('counts each day by kind, keeps the past days across a restart, today first, 7 before at most', () => {
    const clock = { now: Date.UTC(2026, 11, 1, 12, 0, 0) };
    const caps = { minuteCap: 1_000, dailyCap: 100_000 };
    let stored: DayCount | null = null;
    let history: RpcDay[] = [];
    const make = () =>
      new RpcBudgetCore(
        () => clock.now,
        stored,
        (d) => (stored = d),
        history,
        (h) => (history = h),
      );
    let core = make();
    for (let d = 0; d < HISTORY_DAYS + 3; d++) {
      for (let i = 0; i <= d; i++) core.take('read', caps);
      core.take('send', caps);
      core.flush(); // the alarm, LEASE_MS after the lease opened: the day is stored exact
      clock.now += 86_400_000;
      core = make();
    }
    core.take('swap', caps);
    const days = core.days();
    expect(days[0]).toEqual({ day: '2026-12-11', n: 1, byKind: { read: 0, swap: 1, send: 0 } });
    expect(days).toHaveLength(HISTORY_DAYS + 1);
    expect(days[1]).toEqual({ day: '2026-12-10', n: 11, byKind: { read: 10, swap: 0, send: 1 } });
    expect(days.at(-1)!.day).toBe('2026-12-04');
    // the caps are unchanged by the history: counts() is what it was
    expect(core.counts()).toEqual({ minute: 1, day: 1 });
  });

  it('stores the day by lease, not once per call: every `leaseSlots` calls or 60 s, and exact at the alarm', () => {
    const clock = { now: Date.UTC(2026, 11, 10, 12, 0, 0) };
    const caps = { minuteCap: 1_000, dailyCap: 100_000 };
    const slots = leaseSlots(caps.dailyCap);
    expect(slots).toBe(50);
    expect(LEASE_MS).toBe(60_000);
    const saved: DayCount[] = [];
    const core = new RpcBudgetCore(() => clock.now, null, (d) => saved.push(d));
    for (let i = 0; i < 125; i++) expect(core.take('read', caps).ok).toBe(true);
    // stored before the 1st, the 51st and the 101st call, each time with what it reserves
    expect(saved).toEqual([
      { day: '2026-12-10', n: 1, byKind: { read: 1, swap: 0, send: 0 }, upTo: 50 },
      { day: '2026-12-10', n: 51, byKind: { read: 51, swap: 0, send: 0 }, upTo: 100 },
      { day: '2026-12-10', n: 101, byKind: { read: 101, swap: 0, send: 0 }, upTo: 150 },
    ]);
    // a buyer's reads 59 s after the lease opened write nothing
    clock.now += LEASE_MS - 1_000;
    core.take('read', caps);
    expect(saved).toHaveLength(3);
    // a lease 60 s old is renewed at the next call, though it has slots left
    clock.now += 1_000;
    core.take('send', caps);
    expect(saved).toHaveLength(4);
    expect(saved[3]).toMatchObject({ n: 127, upTo: 176 });
    // the alarm stores the exact count and closes the lease; a second alarm writes nothing
    core.flush();
    expect(saved[4]).toEqual({ day: '2026-12-10', n: 127, byKind: { read: 126, swap: 0, send: 1 } });
    core.flush();
    expect(saved).toHaveLength(5);
    expect(core.counts().day).toBe(127);
  });

  it('a restart never counts fewer calls than were made, and at most a lease more', () => {
    const clock = { now: Date.UTC(2026, 11, 10, 12, 0, 0) };
    const caps = { minuteCap: 1_000, dailyCap: 100_000 };
    let stored: DayCount | null = null;
    const a = new RpcBudgetCore(() => clock.now, null, (d) => (stored = d));
    for (let i = 0; i < 13; i++) a.take('read', caps);
    // evicted before its alarm: the new instance counts the whole reservation
    const b = new RpcBudgetCore(() => clock.now, stored, (d) => (stored = d));
    const restored = b.counts().day;
    expect(restored).toBeGreaterThanOrEqual(13);
    expect(restored - 13).toBeLessThan(leaseSlots(caps.dailyCap));
    expect(restored).toBe(50);
    // after the alarm the count is exact
    b.flush();
    b.take('read', caps);
    b.flush();
    expect(new RpcBudgetCore(() => clock.now, stored).counts().day).toBe(51);
    // the cap holds across a restart in the middle of a lease
    const near = { minuteCap: 100_000, dailyCap: 100_000 };
    const share = Math.floor((near.dailyCap * READ_SHARE_BPS) / 10_000);
    const c = new RpcBudgetCore(() => clock.now, { day: '2026-12-10', n: share - 5, upTo: share + 4 });
    expect(c.take('read', near).ok).toBe(false);
    // a reservation stored on a day now over enters the history as the day's count
    clock.now += 86_400_000;
    const d = new RpcBudgetCore(() => clock.now, { day: '2026-12-10', n: 3, byKind: { read: 3, swap: 0, send: 0 }, upTo: 12 });
    expect(d.days()[1]).toEqual({ day: '2026-12-10', n: 12, byKind: { read: 3, swap: 0, send: 0 } });
  });

  it('the alarm after midnight puts the finished day in the history, exact', () => {
    const clock = { now: Date.UTC(2026, 11, 10, 23, 59, 55) };
    const caps = { minuteCap: 1_000, dailyCap: 100_000 };
    let stored: DayCount | null = null;
    let history: RpcDay[] = [];
    const core = new RpcBudgetCore(() => clock.now, null, (d) => (stored = d), [], (h) => (history = h));
    for (let i = 0; i < 3; i++) core.take('swap', caps);
    clock.now += LEASE_MS;
    core.flush();
    expect(history).toEqual([{ day: '2026-12-10', n: 3, byKind: { read: 0, swap: 3, send: 0 } }]);
    expect(stored).toEqual({ day: '2026-12-11', n: 0, byKind: { read: 0, swap: 0, send: 0 } });
  });

  it('the Durable Object writes once per lease, sets its alarm then, and stores the count exact at the alarm', async () => {
    const m = new Map<string, unknown>();
    const writes: string[] = [];
    const alarms: number[] = [];
    const ctx = {
      storage: {
        kv: { get: (k: string) => m.get(k), put: (k: string, v: unknown) => (writes.push(k), void m.set(k, v)) },
        setAlarm: async (at: number) => void alarms.push(at),
      },
    } as unknown as DurableObjectState;
    const env = { ...baseVars, RPC_MINUTE_CAP: '1000', RPC_DAILY_CAP: '100000', RPC_PER_IP_RPM: '120' } as unknown as Env;
    const rpc = new RpcBudget(ctx, env);
    for (let i = 0; i < 5; i++) expect((await rpc.take('read')).ok).toBe(true);
    expect(writes).toEqual([DAY_KEY]);
    expect(alarms).toHaveLength(1);
    expect((m.get(DAY_KEY) as DayCount).upTo).toBe(50);
    // the alarm is set for when the lease is over
    expect(alarms[0]! - Date.now()).toBeGreaterThan(LEASE_MS - 5_000);
    expect(alarms[0]! - Date.now()).toBeLessThanOrEqual(LEASE_MS);
    await rpc.alarm();
    expect(writes).toEqual([DAY_KEY, DAY_KEY]);
    expect(m.get(DAY_KEY)).toMatchObject({ n: 5, byKind: { read: 5, swap: 0, send: 0 } });
    expect((m.get(DAY_KEY) as DayCount).upTo).toBeUndefined();
    expect(alarms).toHaveLength(1);
    expect(await new RpcBudget(ctx, env).counts()).toMatchObject({ day: 5 });
  });

  it('reads a count stored before the history as a day without kinds', () => {
    const clock = { now: Date.UTC(2026, 11, 2, 1, 0, 0) };
    const core = new RpcBudgetCore(() => clock.now, { day: '2026-12-01', n: 40 });
    expect(core.days()).toEqual([
      { day: '2026-12-02', n: 0, byKind: { read: 0, swap: 0, send: 0 } },
      { day: '2026-12-01', n: 40, byKind: { read: 0, swap: 0, send: 0 } },
    ]);
  });
});
