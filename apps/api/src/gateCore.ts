// What the Durable Object does, without the Durable Object: the exact per-IP limit, the shared
// cache, the budget and the one place that calls Jupiter with the key. Every call to Jupiter goes
// through one instance, so the budget counts all of them (docs/architecture.md §2). The Worker
// limits each IP and serves its own cache before it calls here (index.ts).
import { Budget, type CallKind, type Lease, type RefusalCounts } from './budget';
import { BoundedCache, utf8Bytes } from './cache';
import type { Config } from './config';

export interface GateCall {
  kind: CallKind;
  /** The per-IP key (an IPv6 address cut to its /56). */
  ip: string;
  /** Jupiter path and query, already validated and built by the Worker. */
  path: string;
  /** Answers cached for this long and shared between callers; 0 for no cache. */
  cacheTtlMs: number;
}

export interface GateAnswer {
  status: number;
  body: string;
  retryAfterSecs?: number;
  /** True when the answer is the Gate's cache, or a Jupiter call made for another request still in flight. */
  cached?: boolean;
  /**
   * True when the answer came from a Jupiter call made for this request, whatever it answered (its
   * 429 included). Neither this nor `cached`: the Gate refused the call itself, Jupiter not called
   * (its per-IP window, its budget, or the block after a Jupiter 429).
   */
  called?: boolean;
}

/** The gate's figures for the status route (status.ts): limits and counts, never a caller, a path or the key. */
export interface GateStatus {
  /** Requests a minute the Jupiter plan allows, and B, R, S, K and the per-IP limit derived from it. */
  planRpm: number;
  budget: number;
  reserved: number;
  signCap: number;
  perCallerReserved: number;
  perIpRpm: number;
  /** Jupiter calls in the sliding 60 s window, all and sign calls. */
  used: number;
  signUsed: number;
  /** Seconds left before anyone may call Jupiter again after its 429; 0 when not blocked. */
  blockedForSecs: number;
  /** Callers the exact per-IP windows hold in memory (a count, never a list). */
  trackedIps: number;
  /**
   * Refusals made inside this Durable Object, per reason, this fixed minute and the one before.
   * `ip` is the Durable Object's own exact per-IP window only: the Worker's `IP_LIMIT` binding
   * refuses first, at the edge, and those refusals never reach here and are counted nowhere. So
   * `ip: 0` does not mean no caller was rate limited.
   */
  refusals: { thisMinute: RefusalCounts; lastMinute: RefusalCounts };
}

const UPSTREAM_PATHS = ['/tokens/v2/search?', '/tokens/v2/toporganicscore/', '/tokens/v2/toptraded/', '/tokens/v2/toptrending/', '/price/v3?', '/swap/v1/quote?', '/swap/v2/build?'];
const TIMEOUT_MS = 8_000;
export const MAX_BODY_BYTES = 512 * 1024;
export const GATE_CACHE_BYTES = 16 * 1024 * 1024;
const RESET_FALLBACK_MS = 1_000;
const RESET_CAP_MS = 60_000;

const retryAfter = (ms: number): number => Math.max(1, Math.ceil(ms / 1000));

export class GateCore {
  private budget: Budget | null = null;
  readonly cache = new BoundedCache<GateAnswer>(GATE_CACHE_BYTES);
  private readonly inFlight = new Map<string, Promise<GateAnswer>>();

  /**
   * `restored`: the leases the previous instance recorded (budget.ts); `persist` records this
   * instance's, before the calls they cover.
   */
  constructor(
    private readonly fetcher: typeof fetch,
    private readonly now: () => number,
    private readonly restored: readonly Lease[] = [],
    private readonly persist: (leases: Lease[]) => void = () => {},
  ) {}

  private budgetFor(cfg: Config): Budget {
    const l = this.budget?.limits;
    if (!this.budget || l!.budget !== cfg.budget || l!.reserved !== cfg.reserved || l!.perCallerReserved !== cfg.perCallerReserved || l!.perIpRpm !== cfg.perIpRpm) {
      const limits = { budget: cfg.budget, reserved: cfg.reserved, perCallerReserved: cfg.perCallerReserved, perIpRpm: cfg.perIpRpm };
      this.budget = new Budget(limits, this.now(), this.budget ? [] : this.restored, this.persist);
    }
    return this.budget;
  }

  status(cfg: Config): GateStatus {
    const budget = this.budgetFor(cfg);
    const s = budget.state(this.now());
    return {
      planRpm: cfg.planRpm,
      budget: cfg.budget,
      reserved: cfg.reserved,
      signCap: budget.signCap,
      perCallerReserved: cfg.perCallerReserved,
      perIpRpm: cfg.perIpRpm,
      used: s.inWindow,
      signUsed: s.signsInWindow,
      blockedForSecs: Math.ceil(s.blockedForMs / 1000),
      trackedIps: s.trackedIps,
      refusals: s.refusals,
    };
  }

  async call(cfg: Config, apiKey: string | undefined, c: GateCall): Promise<GateAnswer> {
    if (!UPSTREAM_PATHS.some((p) => c.path.startsWith(p))) return { status: 400, body: '{"error":"bad_path"}' };
    const budget = this.budgetFor(cfg);
    const now = this.now();
    const ip = budget.admitIp(c.ip, now);
    if (!ip.ok) return { status: 429, body: '{"error":"rate_limited"}', retryAfterSecs: retryAfter(ip.retryAfterMs) };

    const shared = c.cacheTtlMs > 0 && c.kind === 'refresh';
    if (shared) {
      const hit = this.cache.get(c.path, now);
      if (hit) return { ...hit, cached: true };
      const pending = this.inFlight.get(c.path);
      if (pending) return { ...(await pending), cached: true };
    }

    const admitted = budget.take(c.kind, c.ip, now);
    if (!admitted.ok) return { status: 429, body: '{"error":"busy"}', retryAfterSecs: retryAfter(admitted.retryAfterMs) };

    // the answer as the Jupiter call made for this request brought it: what the cache keeps and the
    // requests sharing the call in flight read, without `called` (theirs is `cached`)
    const run = this.upstream(cfg, apiKey, c.path, budget);
    if (!shared) return { ...(await run), called: true };
    this.inFlight.set(c.path, run);
    try {
      const answer = await run;
      if (answer.status === 200) this.cache.set(c.path, answer, utf8Bytes(answer.body) + c.path.length, c.cacheTtlMs, this.now());
      return { ...answer, called: true };
    } finally {
      this.inFlight.delete(c.path);
    }
  }

  private async upstream(cfg: Config, apiKey: string | undefined, path: string, budget: Budget): Promise<GateAnswer> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (apiKey) headers['x-api-key'] = apiKey;
    let res: Response;
    try {
      res = await this.fetcher(`${cfg.jupiterBaseUrl}${path}`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'manual' });
    } catch {
      return { status: 502, body: '{"error":"upstream_unreachable"}' };
    }
    if (res.status === 429) {
      const reset = Number(res.headers.get('x-ratelimit-reset'));
      const now = this.now();
      const wait = Number.isFinite(reset) && reset > 0 ? Math.min(RESET_CAP_MS, Math.max(RESET_FALLBACK_MS, reset * 1000 - now)) : RESET_FALLBACK_MS;
      budget.blockUntil(now + wait);
      return { status: 429, body: '{"error":"busy"}', retryAfterSecs: retryAfter(wait) };
    }
    const declared = Number(res.headers.get('content-length'));
    if (declared > MAX_BODY_BYTES) return { status: 502, body: '{"error":"upstream_too_large"}' };
    const bytes = await res.arrayBuffer();
    if (bytes.byteLength > MAX_BODY_BYTES) return { status: 502, body: '{"error":"upstream_too_large"}' };
    const body = new TextDecoder().decode(bytes);
    if (res.status === 200) return { status: 200, body };
    if (res.status === 400 || res.status === 404 || res.status === 422) return { status: 422, body };
    return { status: 502, body: '{"error":"upstream_failed"}' };
  }
}
