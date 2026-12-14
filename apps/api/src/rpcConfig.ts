// The RPC proxy's settings (rpc.ts), from the Worker's vars (wrangler.jsonc) and its secret. A
// setting out of its bounds fails closed: /rpc answers 503. No message here ever holds the
// upstream URL: it carries the provider's credential.
import type { Env } from './config';

export interface RpcConfig {
  /** Null when the secret is not set: /rpc answers "rpc_disabled". */
  upstreamUrl: string | null;
  dailyCap: number;
  minuteCap: number;
  perIpRpm: number;
  allowedOrigins: ReadonlySet<string>;
  paused: boolean;
}

export class RpcConfigError extends Error {}

const int = (raw: string | undefined, name: string, min: number, max: number): number => {
  if (raw === undefined || !/^\d{1,9}$/.test(raw)) throw new RpcConfigError(`${name} is not an integer`);
  const n = Number(raw);
  if (n < min || n > max) throw new RpcConfigError(`${name} is outside [${min}, ${max}]`);
  return n;
};

const upstream = (raw: string | undefined): string | null => {
  if (raw === undefined || raw.trim() === '') return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new RpcConfigError('RPC_UPSTREAM_URL is not a URL');
  }
  if (url.protocol !== 'https:') throw new RpcConfigError('RPC_UPSTREAM_URL is not https');
  return url.toString();
};

export const readRpcConfig = (env: Env): RpcConfig => {
  if (env.SWAP_PAUSED !== 'true' && env.SWAP_PAUSED !== 'false') throw new RpcConfigError('SWAP_PAUSED is not "true" or "false"');
  const minuteCap = int(env.RPC_MINUTE_CAP, 'RPC_MINUTE_CAP', 10, 1_000_000);
  const dailyCap = int(env.RPC_DAILY_CAP, 'RPC_DAILY_CAP', 10, 100_000_000);
  if (dailyCap < minuteCap) throw new RpcConfigError('RPC_DAILY_CAP is below RPC_MINUTE_CAP');
  const origins = (env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const o of origins) {
    let u: URL;
    try {
      u = new URL(o);
    } catch {
      throw new RpcConfigError(`ALLOWED_ORIGINS entry ${o} is not an origin`);
    }
    if (u.origin !== o) throw new RpcConfigError(`ALLOWED_ORIGINS entry ${o} is not an origin`);
  }
  return {
    upstreamUrl: upstream(env.RPC_UPSTREAM_URL),
    dailyCap,
    minuteCap,
    perIpRpm: int(env.RPC_PER_IP_RPM, 'RPC_PER_IP_RPM', 1, 100_000),
    allowedOrigins: new Set(origins),
    paused: env.SWAP_PAUSED === 'true',
  };
};
