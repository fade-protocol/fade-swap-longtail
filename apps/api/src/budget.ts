// The global Jupiter budget (docs/architecture.md §2, after Fade: docs/product/swap-design.md §10).
// Jupiter counts a sliding 60 s window per organisation, so this does too: the times of the calls
// admitted in the last 60 s, at most B of them; refreshes stop at B - R, so R stays for the quote
// and build taken right before a signature; sign calls are capped at S = max(R, B/2) in the
// window, so callers without a refresh never take the whole budget; and at most K of them per
// caller. Pure: the Durable Object owns one instance and passes the clock.
//
// Across restarts the window is carried by leases: before admitting calls the budget records a
// lease of N slots (at most every N calls or 10 s), and a new instance counts every slot of every
// lease of the last 70 s as a call made at the lease's end. A lease that closed is stored with the
// calls it covered (written with the next lease), so only the open one counts all N. That is never later than the real
// calls, so the restored window never undercounts, and it costs at most about B/N + 6 writes a minute.

export type CallKind = 'refresh' | 'sign';

export interface BudgetLimits {
  budget: number;
  reserved: number;
  perCallerReserved: number;
  perIpRpm: number;
}

/** [start, slots]: up to `slots` Jupiter calls made in [start, start + LEASE_MS). */
export type Lease = [number, number];

export type RefusalReason = 'ip' | 'budget' | 'sign' | 'caller' | 'upstream';

export type Admission = { ok: true } | { ok: false; reason: RefusalReason; retryAfterMs: number };

export type RefusalCounts = Record<RefusalReason, number>;

export const WINDOW_MS = 60_000;
export const LEASE_MS = 10_000;
const PRUNE_AT = 5_000;
const PRUNE_EVERY_MS = 10_000;
const MAX_KEYS = 50_000;

/** Times in ascending order; drops those out of the window as it is read. */
class Stamps {
  private list: number[] = [];

  count(now: number): number {
    let i = 0;
    while (i < this.list.length && now - this.list[i]! >= WINDOW_MS) i++;
    if (i > 0) this.list = this.list.slice(i);
    return this.list.length;
  }

  /** How long until the count drops below `limit` (call right after `count`). */
  waitFor(limit: number, now: number): number {
    const oldest = this.list[this.list.length - limit];
    return oldest === undefined ? 0 : Math.max(1, oldest + WINDOW_MS - now);
  }

  push(t: number): void {
    this.list.push(t);
  }
}

/** Sliding windows per key, pruned at most every 10 s, and never more than MAX_KEYS keys. */
class Windows {
  private readonly hits = new Map<string, Stamps>();
  private lastPrune = 0;

  /** Records a hit for `key` unless it already has `limit` in the window; returns the wait. */
  take(key: string, limit: number, now: number): number {
    let s = this.hits.get(key);
    if (!s) {
      s = new Stamps();
      this.hits.set(key, s);
      this.prune(now);
    }
    if (s.count(now) >= limit) return s.waitFor(limit, now);
    s.push(now);
    return 0;
  }

  count(key: string, now: number): number {
    return this.hits.get(key)?.count(now) ?? 0;
  }

  private prune(now: number): void {
    if (this.hits.size <= PRUNE_AT || now - this.lastPrune < PRUNE_EVERY_MS) {
      if (this.hits.size <= MAX_KEYS) return;
    } else {
      this.lastPrune = now;
      for (const [k, s] of this.hits) if (s.count(now) === 0) this.hits.delete(k);
    }
    // Still over the cap: forget the oldest keys (each forgotten key only loses its own history).
    for (const k of this.hits.keys()) {
      if (this.hits.size <= MAX_KEYS) break;
      this.hits.delete(k);
    }
  }

  get size(): number {
    return this.hits.size;
  }
}

const noRefusal = (): RefusalCounts => ({ ip: 0, budget: 0, sign: 0, caller: 0, upstream: 0 });

/** Refusals per reason in the current fixed minute and the one before it: two counters, never a list. */
class MinuteCounts {
  private start = 0;
  private current = noRefusal();
  private previous = noRefusal();

  private roll(now: number): void {
    const start = now - (now % WINDOW_MS);
    if (start === this.start) return;
    this.previous = start - this.start === WINDOW_MS ? this.current : noRefusal();
    this.current = noRefusal();
    this.start = start;
  }

  add(reason: RefusalReason, now: number): void {
    this.roll(now);
    this.current[reason]++;
  }

  read(now: number): { thisMinute: RefusalCounts; lastMinute: RefusalCounts } {
    this.roll(now);
    return { thisMinute: { ...this.current }, lastMinute: { ...this.previous } };
  }
}

/** What the status route reads (status.ts): counts and limits only, never a caller. */
export interface BudgetState {
  inWindow: number;
  signsInWindow: number;
  blockedForMs: number;
  trackedIps: number;
  refusals: { thisMinute: RefusalCounts; lastMinute: RefusalCounts };
}

export class Budget {
  private readonly calls = new Stamps();
  private readonly signs = new Stamps();
  private readonly ips = new Windows();
  private readonly callers = new Windows();
  private blockedUntil = 0;
  private readonly refused = new MinuteCounts();
  private leases: Lease[] = [];
  private lease: { start: number; left: number } | null = null;
  readonly signCap: number;
  private readonly leaseSlots: number;

  constructor(
    readonly limits: BudgetLimits,
    now: number,
    restored: readonly Lease[] = [],
    private readonly persist: (leases: Lease[]) => void = () => {},
  ) {
    this.signCap = Math.max(limits.reserved, Math.floor(limits.budget / 2));
    this.leaseSlots = Math.max(1, Math.ceil(limits.budget / 10));
    const live = restored.filter(([start, slots]) => Number.isFinite(start) && Number.isInteger(slots) && slots > 0 && start + LEASE_MS + WINDOW_MS > now);
    const phantoms = live.flatMap(([start, slots]) => Array<number>(Math.min(slots, limits.budget)).fill(Math.min(start + LEASE_MS, now))).sort((a, b) => a - b);
    for (const t of phantoms) this.calls.push(t);
    this.leases = live.map(([s, n]) => [s, n]);
  }

  /** Every request that reaches the Durable Object, cache hits included. */
  admitIp(ip: string, now: number): Admission {
    const wait = this.ips.take(ip, this.limits.perIpRpm, now);
    return wait > 0 ? this.refuse('ip', wait, now) : { ok: true };
  }

  /** One call to Jupiter. */
  take(kind: CallKind, caller: string, now: number): Admission {
    const a = this.admit(kind, caller, now);
    return a.ok ? a : this.refuse(a.reason, a.retryAfterMs, now);
  }

  private refuse(reason: RefusalReason, retryAfterMs: number, now: number): Admission {
    this.refused.add(reason, now);
    return { ok: false, reason, retryAfterMs };
  }

  private admit(kind: CallKind, caller: string, now: number): Admission {
    if (now < this.blockedUntil) return { ok: false, reason: 'upstream', retryAfterMs: this.blockedUntil - now };
    const { budget, reserved, perCallerReserved } = this.limits;
    const n = this.calls.count(now);
    if (kind === 'refresh') {
      if (n >= budget - reserved) return { ok: false, reason: 'budget', retryAfterMs: this.calls.waitFor(budget - reserved, now) };
    } else {
      if (n >= budget) return { ok: false, reason: 'budget', retryAfterMs: this.calls.waitFor(budget, now) };
      if (this.signs.count(now) >= this.signCap) return { ok: false, reason: 'sign', retryAfterMs: this.signs.waitFor(this.signCap, now) };
      const wait = this.callers.take(caller, perCallerReserved, now);
      if (wait > 0) return { ok: false, reason: 'caller', retryAfterMs: wait };
      this.signs.push(now);
    }
    this.useSlot(now);
    this.calls.push(now);
    return { ok: true };
  }

  private useSlot(now: number): void {
    if (!this.lease || this.lease.left === 0 || now - this.lease.start >= LEASE_MS) {
      // the lease that closes is stored with the calls it really covered, in the same write as the
      // new one: only the open lease counts all its slots after a restart, not every lease of the
      // last 70 s (one call in each of seven 10 s leases would have restored 7 * N calls and refused
      // every refresh for up to a minute after a restart or a deploy)
      const closing = this.lease;
      if (closing) for (const l of this.leases) if (l[0] === closing.start) l[1] = this.leaseSlots - closing.left;
      this.lease = { start: now, left: this.leaseSlots };
      this.leases = this.leases.filter(([s]) => s + LEASE_MS + WINDOW_MS > now);
      this.leases.push([now, this.leaseSlots]);
      this.persist(this.leases.map(([s, n]) => [s, n]));
    }
    this.lease.left--;
  }

  /** Jupiter answered 429: nobody calls it again before its window frees a slot. */
  blockUntil(until: number): void {
    this.blockedUntil = Math.max(this.blockedUntil, until);
  }

  state(now: number): BudgetState {
    return {
      inWindow: this.calls.count(now),
      signsInWindow: this.signs.count(now),
      blockedForMs: Math.max(0, this.blockedUntil - now),
      trackedIps: this.ips.size,
      refusals: this.refused.read(now),
    };
  }
}
