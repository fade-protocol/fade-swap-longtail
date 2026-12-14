// The RPC proxy's own caps (rpc.ts), without the Durable Object: a fixed minute and a UTC day,
// for the whole Worker. Reads and simulations stop at READ_SHARE_BPS of each cap, so that the rest
// stays for the sends and status reads of swaps already signed. Pure: the Durable Object owns one
// instance, passes the clock and stores the day's count, so that a new instance keeps counting it.
//
// The day's count is stored by lease, as the Jupiter budget's are (budget.ts), not once per call: a
// durable write holds the call's answer until it is confirmed (about 140 ms on mainnet, measured
// 10 December 2026), and every swap makes four or five calls. A lease reserves `leaseSlots(cap)`
// calls (one per 2 000 of the daily cap) and is stored, with the count so far and the reservation
// (`upTo`), before the first call it covers; the next write is at the call after the lease is spent
// or 60 s old, or at `flush` (the Durable Object's alarm, LEASE_MS after the lease opened), which
// stores the exact count. So a buyer's reads within a minute of the last write wait for none: at
// 10 s and a lease of 10, nearly every visit paid one write (10 December 2026). A new instance
// restores the reservation as the day's count: it never counts fewer calls than were made, and at
// most `leaseSlots - 1` more (49 at the mainnet cap, 0.05 % of it).

/** read: account and blockhash reads; swap: the pre-sign simulation; send: the send and its status. */
export type RpcKind = 'read' | 'swap' | 'send';

export const READ_SHARE_BPS = 9_000;
const MINUTE_MS = 60_000;

export interface DayCount {
  /** The UTC day, `YYYY-MM-DD`. */
  day: string;
  n: number;
  /** The day's calls by kind (absent in a count stored before 7 December 2026). */
  byKind?: Record<RpcKind, number>;
  /**
   * The open lease's reservation: no more than `upTo` calls were made this day while it was the
   * stored count (absent when the count was stored exact, or before 10 December 2026).
   */
  upTo?: number;
}

/** A lease's life: the next call after it stores the count again; the alarm flushes it then. */
export const LEASE_MS = 60_000;

/** The calls one lease reserves: one per 2 000 of the daily cap (50 at the mainnet cap), at least one. */
export const leaseSlots = (dailyCap: number): number => Math.max(1, Math.ceil(dailyCap / 2_000));

/** A stored count as a new instance must read it: the reservation when it is higher. */
const restoredCount = (d: DayCount): number => {
  const n = Number.isFinite(d.n) && d.n > 0 ? d.n : 0;
  return typeof d.upTo === 'number' && Number.isFinite(d.upTo) && d.upTo > n ? d.upTo : n;
};

/** The past UTC days kept with today's, so that the admin reads this consumer's use per day. */
export const HISTORY_DAYS = 7;

/** One UTC day of forwarded calls, by kind: what the status route shows on devnet. */
export interface RpcDay {
  day: string;
  n: number;
  byKind: Record<RpcKind, number>;
}

const zeroKinds = (): Record<RpcKind, number> => ({ read: 0, swap: 0, send: 0 });
const kindsOf = (raw: unknown): Record<RpcKind, number> => {
  const out = zeroKinds();
  if (raw && typeof raw === 'object')
    for (const k of Object.keys(out) as RpcKind[]) {
      const v = (raw as Record<string, unknown>)[k];
      out[k] = typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
    }
  return out;
};

/** Valid past days of a stored history, newest first, `HISTORY_DAYS` at most. */
export function historyOf(raw: unknown): RpcDay[] {
  if (!Array.isArray(raw)) return [];
  return (raw as unknown[])
    .filter((d): d is RpcDay => !!d && typeof (d as RpcDay).day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test((d as RpcDay).day) && typeof (d as RpcDay).n === 'number')
    .map((d) => ({ day: d.day, n: Math.max(0, d.n), byKind: kindsOf(d.byKind) }))
    .sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0))
    .slice(0, HISTORY_DAYS);
}

/** The caps' counts for the status route (status.ts): this minute's and this UTC day's calls. */
export interface RpcCounts {
  minute: number;
  day: number;
}

export type RpcTake = { ok: true } | { ok: false; retryAfterSecs: number };

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export class RpcBudgetCore {
  private minute = { start: 0, n: 0 };
  private today: { day: string; n: number; byKind: Record<RpcKind, number> };
  /** The open lease: when it opened and the calls it still covers; null once stored exact. */
  private lease: { start: number; left: number } | null = null;
  private past: RpcDay[];

  constructor(
    private readonly now: () => number,
    restored: DayCount | null = null,
    private readonly persist: (d: DayCount) => void = () => {},
    restoredHistory: RpcDay[] = [],
    private readonly persistHistory: (h: RpcDay[]) => void = () => {},
  ) {
    this.past = historyOf(restoredHistory);
    const day = utcDay(now());
    if (restored && restored.day === day) this.today = { day, n: restoredCount(restored), byKind: kindsOf(restored.byKind) };
    else {
      this.today = { day, n: 0, byKind: zeroKinds() };
      if (restored) this.keep({ ...restored, n: restoredCount(restored) });
    }
  }

  private store(upTo?: number): void {
    const d: DayCount = { day: this.today.day, n: this.today.n, byKind: { ...this.today.byKind } };
    if (upTo !== undefined && upTo > d.n) d.upTo = upTo;
    this.persist(d);
  }

  /** A finished day, kept in the history (stored at once: a day changes once). */
  private keep(d: DayCount): void {
    if (d.n <= 0) return;
    this.past = historyOf([{ day: d.day, n: d.n, byKind: kindsOf(d.byKind) }, ...this.past.filter((p) => p.day !== d.day)]);
    this.persistHistory(this.past);
  }

  private roll(day: string): void {
    if (this.today.day === day) return;
    this.keep(this.today);
    this.today = { day, n: 0, byKind: zeroKinds() };
    this.lease = null;
  }

  take(kind: RpcKind, caps: { minuteCap: number; dailyCap: number }): RpcTake {
    const now = this.now();
    const start = now - (now % MINUTE_MS);
    if (this.minute.start !== start) this.minute = { start, n: 0 };
    const day = utcDay(now);
    this.roll(day);
    const share = (cap: number) => (kind === 'send' ? cap : Math.floor((cap * READ_SHARE_BPS) / 10_000));
    if (this.today.n >= share(caps.dailyCap)) {
      const tomorrow = Date.parse(`${day}T00:00:00Z`) + 86_400_000;
      return { ok: false, retryAfterSecs: Math.ceil((tomorrow - now) / 1000) };
    }
    if (this.minute.n >= share(caps.minuteCap)) return { ok: false, retryAfterSecs: Math.ceil((start + MINUTE_MS - now) / 1000) };
    this.minute.n++;
    this.today.n++;
    this.today.byKind[kind]++;
    if (!this.lease || this.lease.left === 0 || now - this.lease.start >= LEASE_MS) {
      // stored before the answer leaves: this call and the next `slots - 1` are covered
      const slots = leaseSlots(caps.dailyCap);
      this.lease = { start: now, left: slots };
      this.store(this.today.n + slots - 1);
    }
    this.lease.left--;
    return { ok: true };
  }

  /**
   * Stores the exact count and closes the lease (the Durable Object's alarm, LEASE_MS after a
   * lease opened), so that a restart after a quiet spell restores no reserved call, and a finished
   * day enters the history as it was counted. Does nothing when no lease is open.
   */
  flush(): void {
    if (!this.lease) return;
    this.roll(utcDay(this.now()));
    this.lease = null;
    this.store();
  }

  /** Read only: the counts as `take` would see them now, without starting a new minute or day. */
  counts(): RpcCounts {
    const now = this.now();
    return {
      minute: this.minute.start === now - (now % MINUTE_MS) ? this.minute.n : 0,
      day: this.today.day === utcDay(now) ? this.today.n : 0,
    };
  }

  /**
   * Read only: today's calls by kind and the past days kept, newest first (today first), for the
   * status route on devnet and Fade's admin (calls per consumer per day on a shared endpoint).
   */
  days(): RpcDay[] {
    const day = utcDay(this.now());
    const today: RpcDay = this.today.day === day ? { day, n: this.today.n, byKind: { ...this.today.byKind } } : { day, n: 0, byKind: zeroKinds() };
    const past = this.today.day === day || this.today.n === 0 ? this.past : historyOf([{ ...this.today }, ...this.past]);
    return [today, ...past.filter((p) => p.day !== day)];
  }
}
