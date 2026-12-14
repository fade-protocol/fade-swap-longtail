// The one Durable Object every Jupiter call goes through (`idFromName('global')`). The budget's
// window, the per-IP and per-caller windows and the shared cache live in memory; only the budget's
// leases are stored (budget.ts), so that a new instance counts the calls of the previous one.
import { DurableObject } from 'cloudflare:workers';
import type { Lease } from './budget';
import { readConfig, type Env } from './config';
import { GateCore, type GateAnswer, type GateCall, type GateStatus } from './gateCore';

export const LEASES_KEY = 'leases';

export class Gate extends DurableObject<Env> {
  private readonly core: GateCore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const kv = ctx.storage.kv;
    const stored = kv.get<Lease[]>(LEASES_KEY);
    this.core = new GateCore(
      (input, init) => fetch(input, init),
      () => Date.now(),
      Array.isArray(stored) ? stored : [],
      (leases) => kv.put(LEASES_KEY, leases),
    );
  }

  async call(c: GateCall): Promise<GateAnswer> {
    return this.core.call(readConfig(this.env), this.env.JUPITER_API_KEY, c);
  }

  /** Read only: the budget's figures for GET /v1/status; it calls nothing and records nothing. */
  async status(): Promise<GateStatus> {
    return this.core.status(readConfig(this.env));
  }
}
