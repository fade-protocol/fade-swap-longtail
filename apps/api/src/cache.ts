// A small TTL cache bounded by total bytes: expired entries are swept (at most once a second),
// then the oldest entries go until the total fits. Used in the Durable Object (Jupiter's bodies,
// shared by every isolate) and in each isolate in front of it (the answers it serves).

const SWEEP_EVERY_MS = 1_000;

interface Entry<V> {
  until: number;
  bytes: number;
  value: V;
}

export class BoundedCache<V> {
  private readonly map = new Map<string, Entry<V>>();
  private total = 0;
  private lastSweep = 0;

  constructor(readonly maxBytes: number) {}

  get(key: string, now: number): V | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (e.until > now) return e.value;
    this.drop(key, e);
    return undefined;
  }

  /** Keeps `value` for `ttlMs`; an entry above a quarter of the cap is not kept at all. */
  set(key: string, value: V, bytes: number, ttlMs: number, now: number): void {
    const old = this.map.get(key);
    if (old) this.drop(key, old);
    if (ttlMs <= 0 || bytes > this.maxBytes / 4) return;
    this.sweep(now);
    this.map.set(key, { until: now + ttlMs, bytes, value });
    this.total += bytes;
    for (const [k, e] of this.map) {
      if (this.total <= this.maxBytes) break;
      this.drop(k, e);
    }
  }

  private sweep(now: number): void {
    if (now - this.lastSweep < SWEEP_EVERY_MS) return;
    this.lastSweep = now;
    for (const [k, e] of this.map) if (e.until <= now) this.drop(k, e);
  }

  private drop(key: string, e: Entry<V>): void {
    this.map.delete(key);
    this.total -= e.bytes;
  }

  get bytes(): number {
    return this.total;
  }

  get size(): number {
    return this.map.size;
  }
}

const enc = new TextEncoder();
export const utf8Bytes = (s: string): number => enc.encode(s).length;
