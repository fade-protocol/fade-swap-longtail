// Fade Swap's RPC proxy (docs/architecture.md §8, docs/mainnet-values.md): `POST /rpc`, the only
// RPC endpoint a mainnet bundle names. It forwards to the provider endpoint in the secret
// RPC_UPSTREAM_URL, which never leaves the Worker, only the six JSON-RPC methods the live engine
// calls (apps/web src/engine), each with its parameters checked and rebuilt, one request per call
// (no batch). Its own caps, counted by the RpcBudget Durable Object (a minute and a UTC day) and
// per IP before it, answer "Fade Swap is busy" rather than spend the provider's budget: the
// upstream is the network's one endpoint, shared with Fade's keeper and app proxy (founders,
// 7 December 2026, Fade's RPC Inventory §0), so these caps are what keep them from starving. The kill switch SWAP_PAUSED stops simulations and sends; reads
// go on, so the app can still show balances and say it is paused.
//
// What the browser calls, found from the code (src/engine/fade, src/engine/live):
//   getMultipleAccounts   fetchEncodedAccounts (Config, Vault, RevealerState, chain, integrator,
//                         balances, lookup tables) and the route's flags with a data slice
//   getTokenAccountsByOwner  heldTokens, as the token picker opens: the wallet's SPL Token
//                         accounts, their mint and amount only (a 72-byte slice)
//   getLatestBlockhash    prepareOpen
//   simulateTransaction   the pre-sign simulation (preflight.ts), its inner instructions
//                         asked: the CPIs the instruction trace counts (live/trace.ts)
//   sendTransaction       sendFirst, the swap's bytes once with the preflight on (once more a
//                         second later when the upstream does not know their blockhash yet);
//                         then sendChecked, skipPreflight, the same bytes again at most three
//                         times while the swap is not seen landed
//   getSignatureStatuses  followResult, every 0.4 s from the send until the swap lands (about a
//                         second since Alpenglow), at most 30 a swap
//
// The upstream URL holds the provider's credential: no answer, header or log line names it, and
// the Worker's observability records logs only, never traces (a trace would record the
// subrequest's URL; test/config.test.ts).
//
// The provider is given a bounded time (10 December 2026, docs/architecture.md §8) for its whole
// answer, the body included: a read gets 6 s. A read the provider has not answered within 2 s is
// asked a second time beside the first (a hedge: the first keeps running, the first 200 of the two is
// used and the other ended; a refusal of one, such as a 429 or a 500, ends neither and is used only
// when no 200 comes), and one that meets the provider's 502, 503 or 504 or cannot connect is asked
// again after a pause of 50 to 250 ms, at random. That second ask is counted against the per-IP limit
// and the caps as the first was before it is sent: refused there, a hedge leaves the first ask to
// answer and a failure answers busy; when either throws, nothing more is sent and the first ask's
// answer is used; and an answer of the first ask not worth another (a 200, a refusal) that comes
// while its hedge is being counted is used at once, the hedge never sent. It goes only within the
// retry budget (`RetryBudget`, held by each Worker instance: one at its start plus a fifth of the
// reads it sent), so an instance sends at most one second ask plus a fifth of its reads over its
// life (up to twice as many calls when it serves a single slow read, as a new instance may after a
// deploy), and the per-IP limit and the caps count every second ask. Each read is answered at the
// provider's own pace up to the 6 s. A status read gets one 2 s attempt (the page asks again 0.4 s
// later); a simulation or a send one 10 s attempt, never repeated here. Every answer carries a
// Server-Timing header (the per-IP limit, the caps' take, the provider's time) and every call one
// Workers Logs line: its method, statuses and durations, and what became of a second ask, nothing
// else.
import type { Env } from './config';
import { RpcConfigError, readRpcConfig, type RpcConfig } from './rpcConfig';
import type { RpcKind } from './rpcBudgetCore';

export const RPC_PATH = '/rpc';
export const MAX_RPC_BODY_BYTES = 16 * 1024;
export const MAX_RPC_ANSWER_BYTES = 4 * 1024 * 1024;
/** A read unanswered this long is asked a second time beside the first (a hedge), within the retry budget. */
export const READ_HEDGE_MS = 2_000;
/** A read's time in all, for its whole answer, body included, its second ask included. */
export const READ_DEADLINE_MS = 6_000;
/**
 * The pause before a read that failed (its gateway, no connection) is asked again, drawn at random
 * between these: never at once, and never all together after one failure of the provider.
 */
export const READ_RETRY_PAUSE_MS = [50, 250] as const;
/** A status read's one attempt: the page asks again 0.4 s later (engine/fade/results.ts). */
export const STATUS_TIMEOUT_MS = 2_000;
/** A simulation's or a send's one attempt, never repeated here: a send is the page's to repeat. */
export const SWAP_TIMEOUT_MS = 10_000;
/** The provider's own gateway failing, not the call: a read may be asked once more. */
const RETRIED_STATUSES = new Set([502, 503, 504]);

/** The share of a second ask (a hedge or a retry) each read sent earns, in basis points: a fifth. */
export const RETRY_SHARE_BPS = 2_000;
/** The second asks a Worker instance holds at most (and starts with one): a few at once, never a storm. */
export const RETRY_TOKENS_MAX = 5;

/**
 * The retry budget: how many reads may be asked a second time. A new instance holds one second ask,
 * so its first slow read is asked twice; each read sent earns `RETRY_SHARE_BPS` of one, each second
 * ask spends a whole one (given back when it is not sent), and `RETRY_TOKENS_MAX` at most are held.
 * One per Worker instance (isolate), as the Jupiter proxy's own cache is, so the bound holds per
 * instance, not for all of them: over its life an instance sends at most one second ask plus a fifth
 * of its reads. A provider slow on every call gets about a fifth more calls over a long slowdown, but
 * up to twice as many when each instance serves a single read (new instances after a deploy, at low
 * traffic), and an instance holding `RETRY_TOKENS_MAX` after a quiet stretch asks its next six slow
 * reads twice (the five held and what those reads earn). The starting one is kept (10 December 2026):
 * at today's low traffic, where an instance may serve only a few reads, it is what lets its first
 * slow read be hedged. Every second ask is counted against the per-IP limit and the caps as a first
 * ask is: they bound the total.
 */
export class RetryBudget {
  /** Second asks held, in basis points of one. */
  private held: number;

  constructor(
    private readonly shareBps = RETRY_SHARE_BPS,
    private readonly max = RETRY_TOKENS_MAX,
  ) {
    this.held = Math.min(1, max) * 10_000;
  }

  /** A read sent: its share of a second ask. */
  earn(): void {
    this.held = Math.min(this.max * 10_000, this.held + this.shareBps);
  }

  /** One second ask, when one is held. */
  spend(): boolean {
    if (this.held < 10_000) return false;
    this.held -= 10_000;
    return true;
  }

  /** A second ask not sent (refused, its count failed, or the first ask answered while it was counted): not spent. */
  giveBack(): void {
    this.held = Math.min(this.max * 10_000, this.held + 10_000);
  }
}

/** This Worker instance's retry budget. */
const isolateRetries = new RetryBudget();
/** The message every cap answers with (the app shows its own copy of it, live/engine.ts). */
export const BUSY = 'Fade Swap is busy';

export class RpcRefused extends Error {}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Params = Json[];

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/;
const isAddress = (v: unknown): v is string => typeof v === 'string' && v.length >= 32 && v.length <= 44 && BASE58.test(v);
const isSignature = (v: unknown): v is string => typeof v === 'string' && v.length >= 64 && v.length <= 88 && BASE58.test(v);
/** A v1 transaction is at most 4,096 bytes (SIMD-0385): 5,464 base64 characters. */
const MAX_TX_BASE64 = 5_464;
const isTx = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= MAX_TX_BASE64 && v.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(v);
const COMMITMENTS = ['processed', 'confirmed', 'finalized'];
const isUint = (v: unknown, max: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max;

type Check = (v: unknown) => boolean;
const commitment: Check = (v) => typeof v === 'string' && COMMITMENTS.includes(v);
const bool: Check = (v) => typeof v === 'boolean';
const slot: Check = (v) => isUint(v, Number.MAX_SAFE_INTEGER);
const base64: Check = (v) => v === 'base64';

/** A config object holding only `allowed` keys, each passing its check; `required` keys present. */
const config = (v: unknown, allowed: Record<string, Check>, required: string[] = []): { [k: string]: Json } => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new RpcRefused('the config is not an object');
  const out: { [k: string]: Json } = {};
  for (const [k, x] of Object.entries(v)) {
    const check = allowed[k];
    if (!check) throw new RpcRefused(`the config key ${k} is not allowed`);
    if (!check(x)) throw new RpcRefused(`the config key ${k} has a value that is not allowed`);
    out[k] = x as Json;
  }
  for (const k of required) if (!(k in out)) throw new RpcRefused(`the config key ${k} is required`);
  return out;
};

/** The config at `params[at]`, checked; absent is allowed only when nothing in it is required. */
const optionalConfig = (params: unknown[], at: number, allowed: Record<string, Check>, required: string[] = []): Params => {
  // a client that serializes an absent config as null: the same as none
  if (params.length > at && params[at] !== null) return [config(params[at], allowed, required)];
  if (required.length) throw new RpcRefused('the config is required');
  return [];
};

const arity = (params: unknown[], min: number, max: number) => {
  if (params.length < min || params.length > max) throw new RpcRefused(`${params.length} parameters`);
};

const dataSlice: Check = (v) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const keys = Object.keys(v);
  const s = v as { offset?: unknown; length?: unknown };
  return keys.length === 2 && isUint(s.offset, 10_485_760) && isUint(s.length, 10_485_760);
};

/** The legacy SPL Token program: the only one whose accounts the token picker lists. */
export const SPL_TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
/** A token account's mint and amount at most: offset 0, up to 72 bytes. */
const tokenSlice: Check = (v) => dataSlice(v) && (v as { offset: number }).offset === 0 && (v as { length: number }).length <= 72;

const simulatedAccounts: Check = (v) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const a = v as { addresses?: unknown; encoding?: unknown };
  return (
    Object.keys(v).every((k) => k === 'addresses' || k === 'encoding') &&
    a.encoding === 'base64' &&
    Array.isArray(a.addresses) &&
    a.addresses.length <= 64 &&
    a.addresses.every(isAddress)
  );
};

/** The methods the proxy forwards, each with the checks its parameters must pass, and its kind for the caps. */
export const RPC_METHODS: Record<string, { kind: RpcKind; params: (p: unknown[]) => Params }> = {
  getMultipleAccounts: {
    kind: 'read',
    params: (p) => {
      arity(p, 1, 2);
      const keys = p[0];
      if (!Array.isArray(keys) || keys.length < 1 || keys.length > 100 || !keys.every(isAddress)) throw new RpcRefused('the addresses are not 1 to 100 Solana addresses');
      return [keys, ...optionalConfig(p, 1, { encoding: base64, commitment, dataSlice, minContextSlot: slot }, ['encoding'])];
    },
  },
  getTokenAccountsByOwner: {
    kind: 'read',
    params: (p) => {
      arity(p, 3, 3);
      if (!isAddress(p[0])) throw new RpcRefused('the owner is not a Solana address');
      // the token picker's held tokens: the legacy SPL Token program's accounts only, never a mint
      // filter or another program, and only their mint and amount (a data slice of at most 72 bytes)
      const f = p[1] as { programId?: unknown } | null;
      if (!f || typeof f !== 'object' || Array.isArray(f) || Object.keys(f).length !== 1 || f.programId !== SPL_TOKEN_PROGRAM) throw new RpcRefused('the filter is not the SPL Token program');
      const cfg = config(p[2], { encoding: base64, commitment, dataSlice: tokenSlice, minContextSlot: slot }, ['encoding', 'dataSlice']);
      return [p[0], { programId: SPL_TOKEN_PROGRAM }, cfg];
    },
  },
  getLatestBlockhash: {
    kind: 'read',
    params: (p) => {
      arity(p, 0, 1);
      return optionalConfig(p, 0, { commitment, minContextSlot: slot });
    },
  },
  simulateTransaction: {
    kind: 'swap',
    params: (p) => {
      arity(p, 2, 2);
      if (!isTx(p[0])) throw new RpcRefused('the transaction is not a base64 transaction of at most 4,096 bytes');
      return [
        p[0],
        ...optionalConfig(
          p,
          1,
          { encoding: base64, commitment, sigVerify: bool, replaceRecentBlockhash: bool, accounts: simulatedAccounts, innerInstructions: bool, minContextSlot: slot },
          ['encoding'],
        ),
      ];
    },
  },
  sendTransaction: {
    kind: 'send',
    params: (p) => {
      arity(p, 2, 2);
      if (!isTx(p[0])) throw new RpcRefused('the transaction is not a base64 transaction of at most 4,096 bytes');
      // no maxRetries: the app never asks the provider to rebroadcast
      return [p[0], ...optionalConfig(p, 1, { encoding: base64, skipPreflight: bool, preflightCommitment: commitment, minContextSlot: slot }, ['encoding'])];
    },
  },
  getSignatureStatuses: {
    kind: 'send',
    params: (p) => {
      arity(p, 1, 2);
      const sigs = p[0];
      if (!Array.isArray(sigs) || sigs.length < 1 || sigs.length > 16 || !sigs.every(isSignature)) throw new RpcRefused('the signatures are not 1 to 16 signatures');
      // the history search scans the ledger: the app never asks for it
      return [sigs, ...optionalConfig(p, 1, { searchTransactionHistory: (v) => v === false })];
    },
  },
};

export const ALLOWED_RPC_METHODS = Object.keys(RPC_METHODS);

export interface RpcCall {
  id: string | number;
  method: string;
  kind: RpcKind;
  /** The request to send upstream, rebuilt from the checked fields only. */
  body: string;
}

/** The one JSON-RPC request a body holds, checked and rebuilt; throws RpcRefused otherwise. */
export const readRpcCall = (text: string): RpcCall => {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new RpcRefused('the body is not JSON');
  }
  if (Array.isArray(v)) throw new RpcRefused('a batch is not allowed');
  if (!v || typeof v !== 'object') throw new RpcRefused('the body is not a JSON-RPC request');
  const r = v as Record<string, unknown>;
  for (const k of Object.keys(r)) if (!['jsonrpc', 'id', 'method', 'params'].includes(k)) throw new RpcRefused(`the request key ${k} is not allowed`);
  if (r.jsonrpc !== '2.0') throw new RpcRefused('not JSON-RPC 2.0');
  const id = r.id;
  if (!((typeof id === 'string' && /^[0-9A-Za-z_-]{1,32}$/.test(id)) || isUint(id, Number.MAX_SAFE_INTEGER))) throw new RpcRefused('the id is not a short string or an integer');
  if (typeof r.method !== 'string' || !Object.hasOwn(RPC_METHODS, r.method)) throw new RpcRefused('the method is not one Fade Swap forwards');
  const m = RPC_METHODS[r.method]!;
  const params = r.params === undefined ? [] : r.params;
  if (!Array.isArray(params)) throw new RpcRefused('the params are not an array');
  const checked = m.params(params);
  return { id: id as string | number, method: r.method, kind: m.kind, body: JSON.stringify({ jsonrpc: '2.0', id, method: r.method, params: checked }) };
};

const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };

const rpcError = (cors: Record<string, string>, status: number, id: string | number | null, code: number, message: string, extra: Record<string, string> = {}): Response =>
  new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }), { status, headers: { ...HEADERS, ...cors, ...extra } });

export const busy = (cors: Record<string, string>, id: string | number | null, retryAfterSecs: number): Response =>
  rpcError(cors, 429, id, -32005, BUSY, { 'retry-after': String(Math.max(1, Math.ceil(retryAfterSecs))) });

/** What the caps answer: the Durable Object's take, mockable. */
export type TakeRpc = (kind: RpcKind) => Promise<{ ok: true } | { ok: false; retryAfterSecs: number }>;

const readBody = async (request: Request): Promise<string | null> => {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_RPC_BODY_BYTES) return null;
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > MAX_RPC_BODY_BYTES) return null;
  return new TextDecoder().decode(bytes);
};

/**
 * One ask of the provider: its status and, on a 200, its whole body, both within the ask's time; or
 * why there is none (never the error's text: it can quote the URL).
 */
type Attempt = { status: number; bytes: ArrayBuffer | null } | { failed: 'timeout' | 'unreachable' | 'too_large' };

/** A read's answer worth a second ask: no answer in time, no connection, or the provider's gateway failing. */
const worthAgain = (a: Attempt): boolean => ('failed' in a ? a.failed !== 'too_large' : RETRIED_STATUSES.has(a.status));

/** An ask under way: its answer (never a rejection), and its end when another ask answered first. */
interface Ask {
  answer: Promise<Attempt>;
  end: () => void;
}

/**
 * The answer of asks racing (a read's first ask and its hedge): the first 200, the others then
 * ended. A refusal (an answer neither a 200 nor worth another ask: a 429, a 500, a redirect, an
 * answer too large) ends no other ask, which may still answer 200: the first refusal is kept and used
 * only when every ask has ended without a 200, so a hedge never costs a read its first ask's 200.
 * When every ask ended worth another (no answer in time, no connection, the gateway failing), the
 * last of them.
 */
const firstOk = (asks: readonly Ask[]): Promise<Attempt> =>
  new Promise((resolve) => {
    let left = asks.length;
    let refusal: Attempt | null = null;
    for (const a of asks)
      void a.answer.then((r) => {
        left -= 1;
        const ok = 'status' in r && r.status === 200;
        if (!ok && !worthAgain(r)) refusal ??= r;
        if (!ok && left > 0) return;
        for (const other of asks) if (other !== a) other.end();
        resolve(ok ? r : (refusal ?? r));
      });
  });

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/**
 * What became of a read's second ask: sent beside the first, sent after its failure, or not sent and
 * why ('failed': its count threw, the per-IP limit or the caps' Durable Object failing).
 */
type Again = 'hedge' | 'retry' | 'budget' | 'ip' | 'caps' | 'failed' | null;

/** Where a call's time went, for its Server-Timing header and its log line. */
interface Timing {
  ipMs: number;
  takeMs: number;
  /** From the first ask of the provider to the answer used. */
  upstreamMs: number;
  /** The asks of the provider made. */
  attempts: number;
  /** The provider's status of the answer used, or why it gave none; null when the call never reached it. */
  upstream: number | 'timeout' | 'unreachable' | 'too_large' | null;
  again: Again;
}

const serverTiming = (t: Timing): string =>
  [`ip;dur=${t.ipMs}`, `take;dur=${t.takeMs}`, `upstream;dur=${t.upstreamMs};desc="${t.attempts} attempt${t.attempts === 1 ? '' : 's'}"`].join(', ');

/**
 * `POST /rpc`. `ipKey` is the caller's key (handler.ts `ipKey`), `take` counts the call against
 * the caps, `fetcher` reaches the provider, `retries` is the retry budget (this instance's).
 */
export const handleRpc = async (
  request: Request,
  env: Env,
  ip: string,
  take: TakeRpc,
  fetcher: typeof fetch = (input, init) => fetch(input, init),
  retries: RetryBudget = isolateRetries,
): Promise<Response> => {
  let cfg: RpcConfig;
  try {
    cfg = readRpcConfig(env);
  } catch (e) {
    // the message names a setting, never a value: RPC_UPSTREAM_URL is a secret
    if (e instanceof RpcConfigError) console.error(`rpc config: ${e.message}`);
    return rpcError({}, 503, null, -32000, 'misconfigured');
  }
  // the browser always sends Origin on a POST: only Fade Swap's own pages may use this proxy
  const origin = request.headers.get('origin');
  if (origin === null || !cfg.allowedOrigins.has(origin)) return rpcError({}, 403, null, -32000, 'origin_not_allowed', { vary: 'Origin' });
  // timing-allow-origin: the page may read the Server-Timing durations (never more) of its own calls
  const cors = { 'access-control-allow-origin': origin, vary: 'Origin', 'access-control-expose-headers': 'Retry-After', 'timing-allow-origin': origin };
  if (request.method === 'OPTIONS')
    return new Response(null, {
      status: 204,
      headers: { ...cors, 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type, solana-client', 'access-control-max-age': '600' },
    });
  if (request.method !== 'POST') return rpcError(cors, 405, null, -32600, 'method_not_allowed', { allow: 'POST, OPTIONS' });
  if (!cfg.upstreamUrl) return rpcError(cors, 503, null, -32000, 'rpc_disabled');
  const upstreamUrl = cfg.upstreamUrl;

  const text = await readBody(request);
  if (text === null) return rpcError(cors, 413, null, -32600, 'too_large');
  let call: RpcCall;
  try {
    call = readRpcCall(text);
  } catch (e) {
    if (e instanceof RpcRefused) return rpcError(cors, 400, null, -32600, `refused: ${e.message}`);
    throw e;
  }

  const timing: Timing = { ipMs: 0, takeMs: 0, upstreamMs: 0, attempts: 0, upstream: null, again: null };
  /** The answer, with its Server-Timing header, and the call's one log line. */
  const done = (res: Response): Response => {
    res.headers.set('server-timing', serverTiming(timing));
    const line = JSON.stringify({ route: RPC_PATH, method: call.method, status: res.status, upstream: timing.upstream, upstreamMs: timing.upstreamMs, attempts: timing.attempts, again: timing.again, takeMs: timing.takeMs, ipMs: timing.ipMs });
    // a provider that failed the call is a warning; anything else (a cap's refusal included) is a record
    if (timing.upstream !== null && timing.upstream !== 200) console.warn(line);
    else console.log(line);
    return res;
  };
  /** The per-IP limit, counting this call (or its second ask) as one. */
  const ipAllows = async (): Promise<boolean> => {
    const t = Date.now();
    const { success } = await env.RPC_IP_LIMIT.limit({ key: ip });
    timing.ipMs += Date.now() - t;
    return success;
  };
  const counted = async (): Promise<{ ok: true } | { ok: false; retryAfterSecs: number }> => {
    const t = Date.now();
    const taken = await take(call.kind);
    timing.takeMs += Date.now() - t;
    return taken;
  };
  /** One ask of the provider, its whole answer within `ms`; `end` stops it, its answer then unused. */
  const ask = (ms: number): Ask => {
    timing.attempts += 1;
    // a timer, not AbortSignal.timeout: one signal for both the time limit and the end
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(new DOMException('The provider took too long', 'TimeoutError')), ms);
    const answer = (async (): Promise<Attempt> => {
      try {
        const res = await fetcher(upstreamUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: call.body,
          // the body too: a provider that sends its headers in time and then stalls is timed out
          signal: ctl.signal,
          // a redirect would carry the request elsewhere: never followed
          redirect: 'manual',
        });
        const declared = Number(res.headers.get('content-length'));
        if (res.status !== 200 || (Number.isFinite(declared) && declared > MAX_RPC_ANSWER_BYTES)) {
          await res.body?.cancel().catch(() => undefined);
          return res.status !== 200 ? { status: res.status, bytes: null } : { failed: 'too_large' };
        }
        const bytes = await res.arrayBuffer();
        return bytes.byteLength > MAX_RPC_ANSWER_BYTES ? { failed: 'too_large' } : { status: 200, bytes };
      } catch (e) {
        return { failed: (e as { name?: unknown } | null)?.name === 'TimeoutError' ? 'timeout' : 'unreachable' };
      } finally {
        clearTimeout(timer);
      }
    })();
    return { answer, end: () => ctl.abort(new DOMException('Another ask answered first', 'AbortError')) };
  };
  /**
   * Whether a read's second ask may be sent: counted against the per-IP limit and the caps as the
   * first ask was. Refused by either, it is not sent; nor when either throws (its binding or the caps'
   * Durable Object failing: 'failed'), which never fails the read. Never rejects. The retry budget is
   * the caller's: spent before the count, given back whenever the second ask is not sent.
   */
  const admit = async (): Promise<{ ok: true } | { ok: false; why: 'failed' } | { ok: false; why: 'ip' | 'caps'; retryAfterSecs: number }> => {
    try {
      if (!(await ipAllows())) return { ok: false, why: 'ip', retryAfterSecs: 60 };
      const taken = await counted();
      return taken.ok ? { ok: true } : { ok: false, why: 'caps', retryAfterSecs: taken.retryAfterSecs };
    } catch {
      return { ok: false, why: 'failed' };
    }
  };

  if (cfg.paused && call.kind !== 'read') return done(rpcError(cors, 503, call.id, -32000, 'Fade Swap is paused'));

  // per IP first: a refused caller never reaches the Durable Object
  if (!(await ipAllows())) return done(busy(cors, call.id, 60));
  const taken = await counted();
  if (!taken.ok) return done(busy(cors, call.id, taken.retryAfterSecs));

  const started = Date.now();
  let got: Attempt;
  if (call.kind !== 'read') got = await ask(call.method === 'getSignatureStatuses' ? STATUS_TIMEOUT_MS : SWAP_TIMEOUT_MS).answer;
  else {
    retries.earn();
    const deadline = started + READ_DEADLINE_MS;
    const left = () => Math.max(1, deadline - Date.now());
    const first = ask(READ_DEADLINE_MS);
    let hedgeTimer: ReturnType<typeof setTimeout> | null = null;
    // the first ask's answer within READ_HEDGE_MS, or null while it has none
    const early = await Promise.race([first.answer, new Promise<null>((r) => (hedgeTimer = setTimeout(() => r(null), READ_HEDGE_MS)))]);
    clearTimeout(hedgeTimer);
    if (early !== null && !worthAgain(early)) got = early;
    else if (!retries.spend()) {
      // no second ask held (the retry budget): the first ask's answer, whatever it is
      timing.again = 'budget';
      got = early ?? (await first.answer);
    } else if (early === null) {
      // no answer yet: a second ask beside the first (a hedge), sent once counted. The first ask runs
      // on meanwhile: an answer of its own not worth another ask (a 200, a refusal) that comes while
      // the hedge is being counted is used at once, the hedge not sent and its token given back. The
      // count under way ends all the same, so the per-IP limit and the caps may count a hedge never
      // sent: one call too many in the caller's minute (at RPC_PER_IP_RPM, refused one call sooner)
      // and in the caps' minute and day, never one too few.
      const firstAnswer = new Promise<{ answered: Attempt }>((resolve) => void first.answer.then((r) => (worthAgain(r) ? undefined : resolve({ answered: r }))));
      const won = await Promise.race([admit(), firstAnswer]);
      if ('answered' in won) {
        retries.giveBack();
        got = won.answered;
      } else if (won.ok) {
        // the first 200 of the two used, the other ended: a refusal of one ends neither, and the
        // first is never cut short, so a provider slow on every call still answers at its own pace
        timing.again = 'hedge';
        got = await firstOk([first, ask(left())]);
      } else {
        // refused, or its count failed: not sent, the first ask's answer used
        retries.giveBack();
        timing.again = won.why;
        got = await first.answer;
      }
    } else {
      // its gateway failing or no connection: asked again once counted, after a random pause, never
      // at once
      const again = await admit();
      timing.again = again.ok ? 'retry' : again.why;
      if (again.ok) {
        const [least, most] = READ_RETRY_PAUSE_MS;
        await sleep(Math.min(least + Math.floor(Math.random() * (most - least)), Math.max(0, deadline - Date.now())));
        got = await ask(left()).answer;
      } else {
        retries.giveBack();
        // its count failed: the first ask's failure answered as it came; refused: busy
        if (again.why === 'failed') got = early;
        else {
          timing.upstream = 'failed' in early ? early.failed : early.status;
          timing.upstreamMs = Date.now() - started;
          return done(busy(cors, call.id, again.retryAfterSecs));
        }
      }
    }
  }
  timing.upstream = 'failed' in got ? got.failed : got.status;
  timing.upstreamMs = Date.now() - started;

  if ('failed' in got) return done(rpcError(cors, 502, call.id, -32000, `upstream_${got.failed}`));
  if (got.status === 429) return done(busy(cors, call.id, 5));
  if (got.status !== 200 || !got.bytes) return done(rpcError(cors, 502, call.id, -32000, 'upstream_failed'));
  // the provider's body as is, under this Worker's headers only (none of the provider's)
  return done(new Response(got.bytes, { status: 200, headers: { ...HEADERS, ...cors } }));
};
