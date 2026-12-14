// The one Durable Object that counts every RPC call the proxy forwards (`idFromName('rpc')`), so
// that its caps hold for the whole Worker whatever isolate serves the call. It only counts: the
// Worker calls the provider itself. The day's count is stored by lease (rpcBudgetCore.ts), and an
// alarm stores it exact once a lease is LEASE_MS old.
import { DurableObject } from 'cloudflare:workers';
import { readRpcConfig } from './rpcConfig';
import type { Env } from './config';
import { LEASE_MS, RpcBudgetCore, type DayCount, type RpcCounts, type RpcDay, type RpcKind, type RpcTake } from './rpcBudgetCore';

export const DAY_KEY = 'rpc-day';
export const HISTORY_KEY = 'rpc-history';

export class RpcBudget extends DurableObject<Env> {
  private readonly core: RpcBudgetCore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const kv = ctx.storage.kv;
    const stored = kv.get<DayCount>(DAY_KEY);
    this.core = new RpcBudgetCore(
      () => Date.now(),
      stored && typeof stored.day === 'string' && typeof stored.n === 'number' ? stored : null,
      (d) => {
        kv.put(DAY_KEY, d);
        // an open lease: store the exact count once it is over (a later lease moves the alarm on)
        if (d.upTo !== undefined) void ctx.storage.setAlarm(Date.now() + LEASE_MS).catch(() => {});
      },
      kv.get<RpcDay[]>(HISTORY_KEY) ?? [],
      (h) => kv.put(HISTORY_KEY, h),
    );
  }

  async alarm(): Promise<void> {
    this.core.flush();
  }

  async take(kind: RpcKind): Promise<RpcTake> {
    return this.core.take(kind, readRpcConfig(this.env));
  }

  /** Read only: the counts for GET /v1/status; takes nothing. */
  async counts(): Promise<RpcCounts> {
    return this.core.counts();
  }

  /** Read only: the calls per UTC day by kind, today first (GET /v1/status on devnet). */
  async days(): Promise<RpcDay[]> {
    return this.core.days();
  }
}
