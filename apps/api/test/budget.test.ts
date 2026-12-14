import { describe, expect, it } from 'vitest';
import { Budget, LEASE_MS, WINDOW_MS, type CallKind, type Lease } from '../src/budget';

// The Free plan: 60 a minute, B = 48, R = 12, K = 4, S = 24.
const PLAN = 60;
const limits = { budget: 48, reserved: 12, perCallerReserved: 4, perIpRpm: 30 };
const T0 = 1_000_000;

const drain = (b: Budget, kind: CallKind, caller: (i: number) => string, now: number): number => {
  let n = 0;
  while (b.take(kind, caller(n), now).ok) n++;
  return n;
};

/** The most admitted calls in any 60 s window (each window starting at an admitted call). */
const worstWindow = (times: number[]): number => {
  const t = [...times].sort((a, b) => a - b);
  let worst = 0;
  for (let i = 0, j = 0; i < t.length; i++) {
    while (t[j]! <= t[i]! - WINDOW_MS) j++;
    worst = Math.max(worst, i - j + 1);
  }
  return worst;
};

describe('budget', () => {
  it('never admits more than B in any sliding 60 s window, across a restart, under an adversarial schedule', () => {
    let stored: Lease[] = [];
    const persist = (l: Lease[]) => void (stored = l);
    let b = new Budget(limits, T0, [], persist);
    const admitted: number[] = [];
    // Every 100 ms for 5 minutes: a refresh and three sign calls from rotating callers, plus a
    // burst of 100 of each at the start, after the restart and at every minute boundary.
    for (let t = T0; t < T0 + 5 * WINDOW_MS; t += 100) {
      if (t === T0 + 150_000) b = new Budget(limits, t, stored, persist);
      const burst = (t - T0) % WINDOW_MS === 0 || t === T0 + 150_000 ? 100 : 1;
      for (let k = 0; k < burst; k++) {
        if (b.take('refresh', `r${k}`, t).ok) admitted.push(t);
        for (let c = 0; c < 3; c++) if (b.take('sign', `s${(t / 100 + k * 3 + c) % 97}`, t).ok) admitted.push(t);
      }
    }
    expect(worstWindow(admitted)).toBeLessThanOrEqual(limits.budget);
    expect(worstWindow(admitted)).toBeLessThanOrEqual(PLAN);
    expect(admitted.length).toBeGreaterThan(3 * limits.budget); // it still serves
  });

  it('a restart counts the previous instance’s leases as calls', () => {
    let stored: Lease[] = [];
    const a = new Budget(limits, T0, [], (l) => void (stored = l));
    expect(drain(a, 'sign', (i) => `c${i}`, T0)).toBe(24);
    expect(drain(a, 'refresh', () => 'r', T0)).toBe(12);
    const b = new Budget(limits, T0 + 1_000, stored);
    expect(b.state(T0 + 1_000).inWindow).toBeGreaterThanOrEqual(36);
    expect(b.take('refresh', 'r', T0 + 1_000).ok).toBe(false);
    // a lease's slots count as made at the restart (no real call is later), so they stay a full minute
    expect(b.state(T0 + 1_000 + WINDOW_MS - 1).inWindow).toBeGreaterThan(0);
    expect(b.state(T0 + 1_000 + WINDOW_MS).inWindow).toBe(0);
    // and a lease older than its end plus a minute is dropped
    expect(new Budget(limits, T0 + LEASE_MS + WINDOW_MS, stored).state(T0 + LEASE_MS + WINDOW_MS).inWindow).toBe(0);
  });

  it('keeps R for signatures: refreshes stop at B - R, sign calls at S, all at B', () => {
    const b = new Budget(limits, T0);
    expect(drain(b, 'refresh', (i) => `r${i}`, T0)).toBe(36);
    expect(b.take('refresh', 'r', T0)).toMatchObject({ ok: false, reason: 'budget', retryAfterMs: WINDOW_MS });
    expect(drain(b, 'sign', (i) => `c${i}`, T0)).toBe(12);
    expect(b.take('sign', 'z', T0)).toMatchObject({ ok: false, reason: 'budget' });
    const c = new Budget(limits, T0);
    expect(drain(c, 'sign', (i) => `c${i}`, T0)).toBe(24);
    expect(c.take('sign', 'z', T0)).toMatchObject({ ok: false, reason: 'sign' });
    expect(drain(c, 'refresh', (i) => `r${i}`, T0)).toBe(12);
  });

  it('allows K sign calls per caller a minute', () => {
    const b = new Budget(limits, T0);
    expect(drain(b, 'sign', () => 'one', T0)).toBe(4);
    expect(b.take('sign', 'one', T0)).toMatchObject({ ok: false, reason: 'caller', retryAfterMs: WINDOW_MS });
    expect(b.take('sign', 'two', T0).ok).toBe(true);
    expect(b.take('sign', 'one', T0 + WINDOW_MS).ok).toBe(true);
  });

  it('frees a slot when the oldest call leaves the window', () => {
    const b = new Budget(limits, T0);
    for (let i = 0; i < 36; i++) expect(b.take('refresh', 'r', T0 + i * 1_000).ok).toBe(true);
    const r = b.take('refresh', 'r', T0 + 36_000);
    expect(r).toMatchObject({ ok: false, retryAfterMs: 24_000 });
    expect(b.take('refresh', 'r', T0 + 60_000).ok).toBe(true);
  });

  it('stops every call while Jupiter is rate limiting', () => {
    const b = new Budget(limits, T0);
    b.blockUntil(T0 + 5_000);
    expect(b.take('sign', 'a', T0 + 4_999)).toMatchObject({ ok: false, reason: 'upstream', retryAfterMs: 1 });
    expect(b.take('sign', 'a', T0 + 5_000).ok).toBe(true);
  });

  it('limits each IP over a sliding minute', () => {
    const b = new Budget(limits, T0);
    for (let i = 0; i < 30; i++) expect(b.admitIp('ip', T0 + i).ok).toBe(true);
    expect(b.admitIp('ip', T0 + 30)).toMatchObject({ ok: false, reason: 'ip', retryAfterMs: 60_000 - 30 });
    expect(b.admitIp('other', T0 + 30).ok).toBe(true);
    expect(b.admitIp('ip', T0 + 60_000).ok).toBe(true);
  });

  it('keeps its per-IP map bounded under a flood of distinct keys', () => {
    const b = new Budget(limits, T0);
    for (let i = 0; i < 70_000; i++) b.admitIp(`k${i}`, T0 + i);
    expect(b.state(T0 + 70_000).trackedIps).toBeLessThanOrEqual(50_000);
  });
});

describe('budget leases', () => {
  it('a restart counts a closed lease’s calls made, and the open lease’s slots in full: light traffic is not read as a full budget', () => {
    // the mainnet budget: B = 480, R = 120, N = 48 slots a lease
    const big = { budget: 480, reserved: 120, perCallerReserved: 40, perIpRpm: 30 };
    let stored: Lease[] = [];
    const a = new Budget(big, T0, [], (l) => void (stored = l));
    // one refresh every 10 s for 70 s: eight leases of one call each
    for (let i = 0; i < 8; i++) expect(a.take('refresh', 'r', T0 + i * LEASE_MS).ok).toBe(true);
    expect(stored.slice(0, -1).every(([, n]) => n === 1)).toBe(true);
    expect(stored.at(-1)![1]).toBe(48);
    const restart = T0 + 7 * LEASE_MS + 1_000;
    const b = new Budget(big, restart, stored);
    // 6 closed leases still in the window (1 each) and the open one (48): never 8 * 48 = 384, over B - R = 360
    expect(b.state(restart).inWindow).toBeLessThanOrEqual(7 + 48);
    expect(b.state(restart).inWindow).toBeGreaterThanOrEqual(8 - 2);
    expect(b.take('refresh', 'r', restart).ok).toBe(true);
  });

  it('never undercounts: a lease closed by its N calls is stored with N', () => {
    let stored: Lease[] = [];
    const a = new Budget(limits, T0, [], (l) => void (stored = l));
    // N = 5 slots (B = 48): 7 calls open a second lease, the first stored with its 5
    expect(drain(a, 'refresh', () => 'r', T0)).toBe(36);
    expect(stored.reduce((n, [, s]) => n + s, 0)).toBeGreaterThanOrEqual(36);
    expect(new Budget(limits, T0 + 1, stored).state(T0 + 1).inWindow).toBeGreaterThanOrEqual(36);
  });
});
