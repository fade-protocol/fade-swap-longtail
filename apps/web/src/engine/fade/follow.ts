// An entry's result from Fade's keeper API, never from the chain: the wallet history
// (GET /v1/wallet/:owner, open to any origin; the keeper keeps each wallet's view a few seconds and
// says `max-age=15`, so it is read with `no-store`) lists the buyer's own entries with their end.
// The keeper's GET /v1/entries/:entry answers a commit-reveal entry on mainnet since 9 December
// 2026, but not to Fade Swap's origin (G9, docs/architecture.md §12), so it is not used here.

export interface WalletEntryRow {
  entry: string;
  integrator: string;
  recipient: string;
  price: string;
  maxReward: string;
  openedAt: number;
  openSig: string;
  order?: string;
  orderKind?: string;
  end?: { kind: string; reward?: string; pending?: boolean; at: number; signature: string } | null;
}

export interface WalletView {
  owner: string;
  integrator: string;
  usdcAccount: string;
  syncing: boolean;
  through: number | null;
  entries: { rows: WalletEntryRow[]; totals: { entries: number } };
}

export type EntryEnd =
  | { kind: 'rewarded'; reward: bigint; pending: boolean; signature: string }
  | { kind: 'noReward'; signature: string }
  | { kind: 'returned'; signature: string };

export const endOf = (row: WalletEntryRow): EntryEnd | null => {
  const e = row.end;
  if (!e) return null;
  if (e.kind === 'settled') {
    const reward = BigInt(e.reward ?? '0');
    return reward > 0n ? { kind: 'rewarded', reward, pending: !!e.pending, signature: e.signature } : { kind: 'noReward', signature: e.signature };
  }
  // every other end (expired, refunded) returned the entry's cost
  return { kind: 'returned', signature: e.signature };
};

const isRow = (r: unknown): r is WalletEntryRow =>
  !!r && typeof r === 'object' && typeof (r as WalletEntryRow).entry === 'string' && typeof (r as WalletEntryRow).openSig === 'string';

export const fetchWallet = async (apiUrl: string, owner: string, signal?: AbortSignal): Promise<WalletView> => {
  // never the browser's copy: the answer says `max-age=15`, which would hold a result back 15 s
  const res = await fetch(`${apiUrl}/v1/wallet/${owner}`, { signal, cache: 'no-store' });
  if (!res.ok) throw new Error(`wallet history: HTTP ${res.status}`);
  const body = (await res.json()) as WalletView;
  if (!body || !body.entries || !Array.isArray(body.entries.rows)) throw new Error('wallet history: unexpected answer');
  return { ...body, entries: { ...body.entries, rows: body.entries.rows.filter(isRow) } };
};

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new Error('aborted'));
    });
  });

/**
 * Waits for `entry`'s end in `owner`'s history: a read every `everyMs`, at most `tries` reads,
 * then null (the result shows in the history later). Used by devnet's wallet check only.
 */
export const followEntry = async (
  apiUrl: string,
  owner: string,
  entry: string,
  opts: { everyMs?: number; tries?: number; signal?: AbortSignal } = {},
): Promise<{ row: WalletEntryRow; end: EntryEnd } | null> => {
  const every = opts.everyMs ?? 5_000;
  const tries = opts.tries ?? 24;
  for (let i = 0; i < tries; i++) {
    await sleep(i === 0 ? 3_000 : every, opts.signal);
    const view = await fetchWallet(apiUrl, owner, opts.signal).catch(() => null);
    const row = view?.entries.rows.find((r) => r.entry === entry);
    const end = row ? endOf(row) : null;
    if (row && end) return { row, end };
  }
  return null;
};
