// The AppConfig Durable Object (`idFromName('config')`): the settings store of this Worker's
// network (store.ts), in its own SQLite. Reached by GET /v1/config (`snapshot`, read only) and by
// the ConfigAdmin entrypoint (`apply` and `read`, after it verified the founder): never by a path
// of its own.
import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../config';
import { AppConfigStore, HISTORY_PAGE, registryView, type ChainCheck, type ChangeRequest, type HistoryEntry, type Network, type Snapshot, type WriteResult } from './store';

export const APP_CONFIG_NAME = 'config';

/** The Worker's network, or null when NETWORK names neither (the template): nothing is served then. */
export const configNetwork = (env: Pick<Env, 'NETWORK'>): Network | null => (env.NETWORK === 'devnet' || env.NETWORK === 'mainnet' ? env.NETWORK : null);

export type AdminView = Snapshot & {
  network: Network;
  registry: ReturnType<typeof registryView>;
  history: HistoryEntry[];
  chain: ChainCheck;
};

export class AppConfig extends DurableObject<Env> {
  private storeOrNull: AppConfigStore | null = null;

  private store(): AppConfigStore {
    const network = configNetwork(this.env);
    if (!network) throw new Error('NETWORK is neither devnet nor mainnet');
    const ctx = this.ctx as DurableObjectState;
    this.storeOrNull ??= new AppConfigStore(ctx.storage.sql, (fn) => ctx.storage.transactionSync(fn), network);
    return this.storeOrNull;
  }

  /** Read only: what GET /v1/config serves. */
  async snapshot(): Promise<Snapshot> {
    return this.store().snapshot();
  }

  /** One change by `actor`, the e-mail ConfigAdmin verified. */
  async apply(request: ChangeRequest, actor: string): Promise<WriteResult> {
    return this.store().apply(request, actor, Date.now());
  }

  /** The admin's view: the values, the registry, the newest history rows and the chain's check. */
  async read(limit: number = HISTORY_PAGE): Promise<AdminView> {
    const store = this.store();
    return { ...store.snapshot(), network: configNetwork(this.env)!, registry: registryView(), history: store.history(limit), chain: store.verifyChain() };
  }
}
