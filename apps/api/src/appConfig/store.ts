// The settings store, kept in the AppConfig Durable Object's SQLite (one object per Worker, so one
// per network): the values a founder set from Fade admin for the registry's keys
// (@swapback/app-config), a version, and an append-only, hash-chained history of every change.
//
// - `config_values`: one row per key a founder set. A key with no row (or a stored value no longer
//   in its enum) is at its compiled default.
// - `config_meta`: one row, the version (0 until the first change) and when it last changed.
// - `config_history`: one row per change, never updated, never deleted. Each row's `hash` is
//   SHA-256 over the previous row's hash and every other column (an unkeyed chain: it detects a
//   bug or a hand edit, and each Telegram notice carries the head so that a rewrite of an
//   announced row no longer matches the chat).
//
// A change (`apply`) runs in one synchronous transaction: a `requestId` already in the history
// answers its stored change (no second write, so no second notice), a stale `expectedVersion` is a
// conflict, a value equal to the one in force changes nothing. The author is the caller's: the
// ConfigAdmin entrypoint passes the e-mail it verified from the founder's Access assertion, and
// nothing reaches this store over HTTP.
import {
  APP_CONFIG,
  APP_CONFIG_KEYS,
  appConfigDefaults,
  appConfigValueLabel,
  isAppConfigKey,
  parseAppConfigValue,
  type AppConfigKey,
  type AppConfigValues,
  type Criticality,
} from '@swapback/app-config';
import { sha256Hex } from './sha256';

export type Network = 'devnet' | 'mainnet';

/** The first row's `prev_hash`. */
export const GENESIS_HASH = '0'.repeat(64);
/** History rows a read returns at most, newest first. */
export const HISTORY_PAGE = 50;
/** The longest author kept (an e-mail is at most 254 characters). */
export const ACTOR_MAX = 254;
/** The head hash's characters a notice carries. */
export const HEAD_HASH_CHARS = 12;

/** The SQLite surface the store uses: the Durable Object's `ctx.storage.sql`, or a test's. */
export type StoreSql = {
  exec(query: string, ...bindings: (string | number | null)[]): { toArray(): unknown[] };
};

/** Runs `fn` as one transaction: `ctx.storage.transactionSync` in the Durable Object. */
export type Transaction = <T>(fn: () => T) => T;

/** One change, as the ConfigAdmin entrypoint checked it (configAdmin.ts `parseChangeRequest`). */
export type ChangeRequest = {
  network: Network;
  key: AppConfigKey;
  value: string;
  expectedVersion: number;
  /** The writer's idempotency key (a UUID): the same request sent twice changes once. */
  requestId: string;
  reason: string;
};

export type HistoryEntry = {
  seq: number;
  version: number;
  /** ISO time of the change. */
  at: string;
  /** The verified e-mail of the founder who made it. */
  actor: string;
  key: string;
  old: string;
  new: string;
  reason: string;
  requestId: string;
  prevHash: string;
  hash: string;
};

/** What Fade admin needs to show a change and announce it on Telegram. */
export type ChangeSummary = {
  network: Network;
  version: number;
  seq: number;
  at: string;
  actor: string;
  key: AppConfigKey;
  label: string;
  criticality: Criticality;
  old: string;
  new: string;
  oldLabel: string;
  newLabel: string;
  reason: string;
  requestId: string;
  /** The history's head after this change. */
  hash: string;
  /** The Telegram notice's text, plain, scaled to `criticality` (noticeText). */
  notice: string;
};

export type WriteError = 'unknown-setting' | 'bad-value' | 'no-change' | 'version-conflict' | 'request-id-reused' | 'bad-actor';

export type WriteResult =
  | { ok: true; replayed: boolean; version: number; change: ChangeSummary }
  | {
      ok: false;
      status: 400 | 409;
      error: WriteError;
      detail: string;
      /** The current version (a conflict's reader reloads at it). */
      version: number;
    };

export type Snapshot = { version: number; updatedAt: string | null; values: AppConfigValues };

export type ChainCheck = { ok: boolean; rows: number; brokenAtSeq: number | null };

type RawHistory = {
  seq: number;
  version: number;
  at: number;
  actor: string;
  key: string;
  old: string;
  new: string;
  reason: string;
  request_id: string;
  prev_hash: string;
  hash: string;
};

/** A row's hash: SHA-256 over the previous hash and every other column, in a fixed order. */
export const historyHash = (r: Omit<RawHistory, 'hash'>): string =>
  sha256Hex(JSON.stringify([r.prev_hash, r.seq, r.version, r.at, r.actor, r.key, r.old, r.new, r.reason, r.request_id]));

const entryOf = (r: RawHistory): HistoryEntry => ({
  seq: Number(r.seq),
  version: Number(r.version),
  at: new Date(Number(r.at)).toISOString(),
  actor: r.actor,
  key: r.key,
  old: r.old,
  new: r.new,
  reason: r.reason,
  requestId: r.request_id,
  prevHash: r.prev_hash,
  hash: r.hash,
});

/** The author as a notice names it: the e-mail's local part, never the whole address. */
export const shortActor = (actor: string): string => actor.split('@')[0] || actor;

/**
 * The Telegram notice of one change: calm and informational, never the alert style, its detail
 * scaled to the key's criticality (founders, 9 December 2026). Plain text: no markup is parsed.
 */
export const noticeText = (c: Omit<ChangeSummary, 'notice'>): string => {
  const net = c.network === 'mainnet' ? 'mainnet' : 'devnet';
  const who = shortActor(c.actor);
  const change = `${c.label}: ${c.oldLabel} -> ${c.newLabel}`;
  const reason = `Reason: "${c.reason}"`;
  switch (c.criticality) {
    case 'info':
      return `Fade Swap ${net}, setting changed by ${who}. ${change}. ${reason}. (v${c.version})`;
    case 'notice':
      return `Fade Swap ${net}, setting changed by ${who}.\n${change}.\n${reason}.\nVersion ${c.version}, history in the admin.`;
    case 'important':
      return `Fade Swap ${net.toUpperCase()}, important setting changed by ${who}.\n${change}.\n${reason}.\nVersion ${c.version}, history head ${c.hash.slice(0, HEAD_HASH_CHARS)}: check the app on ${net}.`;
  }
};

export class AppConfigStore {
  constructor(
    private readonly sql: StoreSql,
    private readonly transaction: Transaction,
    private readonly network: Network,
  ) {
    this.sql.exec('CREATE TABLE IF NOT EXISTS config_values (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS config_meta (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, updated_at INTEGER)');
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS config_history (
        seq INTEGER PRIMARY KEY,
        version INTEGER NOT NULL,
        at INTEGER NOT NULL,
        actor TEXT NOT NULL,
        key TEXT NOT NULL,
        old TEXT NOT NULL,
        new TEXT NOT NULL,
        reason TEXT NOT NULL,
        request_id TEXT NOT NULL UNIQUE,
        prev_hash TEXT NOT NULL,
        hash TEXT NOT NULL
      )`,
    );
    this.sql.exec('INSERT OR IGNORE INTO config_meta (id, version, updated_at) VALUES (1, 0, NULL)');
  }

  private meta(): { version: number; updatedAt: number | null } {
    const r = this.sql.exec('SELECT version, updated_at FROM config_meta WHERE id = 1').toArray()[0] as { version: number; updated_at: number | null } | undefined;
    return { version: Number(r?.version ?? 0), updatedAt: r?.updated_at === null || r?.updated_at === undefined ? null : Number(r.updated_at) };
  }

  /** The values in force: each stored value still in its enum, else the key's default. */
  private values(): AppConfigValues {
    const out = appConfigDefaults() as Record<AppConfigKey, string>;
    for (const row of this.sql.exec('SELECT key, value FROM config_values').toArray() as { key: string; value: string }[]) {
      if (!isAppConfigKey(row.key)) continue;
      const v = parseAppConfigValue(row.key, row.value);
      if (v !== null) out[row.key] = v;
    }
    return out as AppConfigValues;
  }

  snapshot(): Snapshot {
    const m = this.meta();
    return { version: m.version, updatedAt: m.updatedAt === null ? null : new Date(m.updatedAt).toISOString(), values: this.values() };
  }

  /** The newest `limit` rows, newest first. */
  history(limit: number = HISTORY_PAGE): HistoryEntry[] {
    const n = Math.max(1, Math.min(HISTORY_PAGE, Math.floor(limit)));
    return (this.sql.exec('SELECT * FROM config_history ORDER BY seq DESC LIMIT ?', n).toArray() as RawHistory[]).map(entryOf);
  }

  /** Recomputes the whole chain: the first row that does not follow, or none. */
  verifyChain(): ChainCheck {
    const rows = this.sql.exec('SELECT * FROM config_history ORDER BY seq').toArray() as RawHistory[];
    let prev = GENESIS_HASH;
    for (const r of rows) {
      const { hash, ...rest } = r;
      const raw = { ...rest, seq: Number(rest.seq), version: Number(rest.version), at: Number(rest.at) };
      if (r.prev_hash !== prev || historyHash(raw) !== hash) return { ok: false, rows: rows.length, brokenAtSeq: Number(r.seq) };
      prev = hash;
    }
    return { ok: true, rows: rows.length, brokenAtSeq: null };
  }

  private summary(r: RawHistory): ChangeSummary {
    const key = r.key as AppConfigKey;
    const def = APP_CONFIG[key];
    const base = {
      network: this.network,
      version: Number(r.version),
      seq: Number(r.seq),
      at: new Date(Number(r.at)).toISOString(),
      actor: r.actor,
      key,
      label: def.label,
      criticality: def.criticality,
      old: r.old,
      new: r.new,
      oldLabel: appConfigValueLabel(key, r.old),
      newLabel: appConfigValueLabel(key, r.new),
      reason: r.reason,
      requestId: r.request_id,
      hash: r.hash,
    };
    return { ...base, notice: noticeText(base) };
  }

  /** One change by `actor` (an e-mail the caller verified), at `nowMs`. */
  apply(req: ChangeRequest, actor: string, nowMs: number): WriteResult {
    return this.transaction((): WriteResult => {
      const { version } = this.meta();
      const fail = (status: 400 | 409, error: WriteError, detail: string): WriteResult => ({ ok: false, status, error, detail, version });
      if (typeof actor !== 'string' || !actor.includes('@') || actor.length > ACTOR_MAX) return fail(400, 'bad-actor', 'the author is not an e-mail');
      if (!isAppConfigKey(req.key)) return fail(400, 'unknown-setting', 'the key is not a setting');
      const value = parseAppConfigValue(req.key, req.value);
      if (value === null) return fail(400, 'bad-value', `the value is not one of ${req.key}'s`);

      // the same request again: its stored change, nothing written (so nothing announced twice)
      const prior = this.sql.exec('SELECT * FROM config_history WHERE request_id = ?', req.requestId).toArray()[0] as RawHistory | undefined;
      if (prior) {
        if (prior.key !== req.key || prior.new !== value || prior.actor !== actor) return fail(409, 'request-id-reused', 'this requestId made another change');
        return { ok: true, replayed: true, version, change: this.summary(prior) };
      }
      if (req.expectedVersion !== version) return fail(409, 'version-conflict', `the settings are at version ${version}`);
      const old = this.values()[req.key];
      if (old === value) return fail(400, 'no-change', `${req.key} is already ${value}`);

      const head = this.sql.exec('SELECT seq, hash FROM config_history ORDER BY seq DESC LIMIT 1').toArray()[0] as { seq: number; hash: string } | undefined;
      const row: Omit<RawHistory, 'hash'> = {
        seq: head ? Number(head.seq) + 1 : 1,
        version: version + 1,
        at: nowMs,
        actor,
        key: req.key,
        old,
        new: value,
        reason: req.reason,
        request_id: req.requestId,
        prev_hash: head ? head.hash : GENESIS_HASH,
      };
      const full: RawHistory = { ...row, hash: historyHash(row) };
      this.sql.exec(
        'INSERT INTO config_history (seq, version, at, actor, key, old, new, reason, request_id, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        full.seq,
        full.version,
        full.at,
        full.actor,
        full.key,
        full.old,
        full.new,
        full.reason,
        full.request_id,
        full.prev_hash,
        full.hash,
      );
      this.sql.exec('INSERT INTO config_values (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', req.key, value);
      this.sql.exec('UPDATE config_meta SET version = ?, updated_at = ? WHERE id = 1', full.version, nowMs);
      return { ok: true, replayed: false, version: full.version, change: this.summary(full) };
    });
  }
}

/** The registry as the admin shows it: each key, its values with their labels, default and level. */
export const registryView = () =>
  APP_CONFIG_KEYS.map((key) => {
    const def = APP_CONFIG[key];
    return {
      key,
      label: def.label,
      criticality: def.criticality,
      default: def.default as string,
      values: (def.values as readonly string[]).map((v) => ({ value: v, label: appConfigValueLabel(key, v) })),
    };
  });
