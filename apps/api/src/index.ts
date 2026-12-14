// The Worker's entry point. A Worker's main module may export only handlers, Durable Object
// classes and named entrypoints, so everything else lives in handler.ts (the Jupiter proxy, /v1/*), rpc.ts (the RPC
// proxy, /rpc), site.ts (the app's static files, env mainnet only) and coingecko/ (market data for
// display only, /v1/market/*, through coingecko/routes.ts only, off unless COINGECKO_ENABLED is "true";
// docs/architecture.md §15)
// and status.ts (what is on, off or paused, /v1/status, read only, for Fade's admin), and faucet.ts
// (the devnet demo's devnet USDC, /v1/faucet, env devnet only), and appConfig/ (the app's dynamic
// settings: GET /v1/config, read only, its AppConfig Durable Object, and ConfigAdmin, the named
// entrypoint Fade admin's service binding calls to change one; no public path writes a setting).
import { MARKET_PREFIX, handleMarket, marketStatus, type CoingeckoEnv } from './coingecko/routes';
import { APP_CONFIG_NAME } from './appConfig/durableObject';
import { CONFIG_PATH, handleConfig, isolateConfigMemo } from './appConfig/route';
import type { Env } from './config';
import { FAUCET_PATH, handleFaucet } from './faucet';
import { handle, ipKey } from './handler';
import { RPC_PATH, handleRpc } from './rpc';
import { serveSite } from './site';
import { STATUS_PATH, handleStatus } from './status';

export { AppConfig } from './appConfig/durableObject';
export { ConfigAdmin } from './appConfig/configAdmin';
export { CoingeckoBudget } from './coingecko/routes';
export { Gate } from './gate';
export { RpcBudget } from './rpcBudget';

export default {
  fetch: (request: Request, env: Env & CoingeckoEnv): Promise<Response> => {
    const { pathname } = new URL(request.url);
    if (pathname === RPC_PATH) {
      const budget = env.RPC_BUDGET.get(env.RPC_BUDGET.idFromName('rpc'));
      return handleRpc(request, env, ipKey(request.headers.get('cf-connecting-ip')), (kind) => budget.take(kind));
    }
    if (pathname === STATUS_PATH) {
      return handleStatus(request, env, ipKey(request.headers.get('cf-connecting-ip')), {
        gate: () => env.GATE.get(env.GATE.idFromName('global')).status(),
        rpc: () => env.RPC_BUDGET.get(env.RPC_BUDGET.idFromName('rpc')).counts(),
        rpcDays: () => env.RPC_BUDGET.get(env.RPC_BUDGET.idFromName('rpc')).days(),
        market: () => marketStatus(env),
      });
    }
    if (pathname === CONFIG_PATH) {
      return handleConfig(request, env, ipKey(request.headers.get('cf-connecting-ip')), {
        snapshot: () => env.APP_CONFIG.get(env.APP_CONFIG.idFromName(APP_CONFIG_NAME)).snapshot(),
        edge: typeof caches === 'undefined' ? null : caches.default,
        nowMs: Date.now(),
        memo: isolateConfigMemo,
      });
    }
    if (pathname === FAUCET_PATH) return handleFaucet(request, env, ipKey(request.headers.get('cf-connecting-ip')));
    if (pathname.startsWith(MARKET_PREFIX)) return handleMarket(request, env, ipKey(request.headers.get('cf-connecting-ip')));
    if (pathname.startsWith('/v1/')) return handle(request, env);
    return serveSite(request, env);
  },
} satisfies ExportedHandler<Env & CoingeckoEnv>;
