import { describe, expect, it } from 'vitest';
import wrangler from '../wrangler.jsonc?raw';

// Strips the // comments of wrangler.jsonc (none sits inside a string).
const config = JSON.parse(wrangler.replace(/^\s*\/\/.*$/gm, '')) as Record<string, any>;

describe('wrangler.jsonc', () => {
  const envs: [string, Record<string, any>][] = [['top level', config], ...Object.entries(config.env as Record<string, Record<string, any>>)];

  it.each(envs)('%s: the rate-limiting binding counts PER_IP_RPM a minute', (_, e) => {
    const rl = (e.ratelimits as { name: string; simple: { limit: number; period: number } }[]).find((r) => r.name === 'IP_LIMIT')!;
    expect(rl.simple).toEqual({ limit: Number(e.vars.PER_IP_RPM), period: 60 });
  });

  it.each(envs)('%s: the RPC proxy’s rate-limiting binding counts RPC_PER_IP_RPM a minute, under caps that bound it', (_, e) => {
    const rl = (e.ratelimits as { name: string; simple: { limit: number; period: number } }[]).find((r) => r.name === 'RPC_IP_LIMIT')!;
    expect(rl.simple).toEqual({ limit: Number(e.vars.RPC_PER_IP_RPM), period: 60 });
    expect(Number(e.vars.RPC_MINUTE_CAP)).toBeLessThanOrEqual(Number(e.vars.RPC_DAILY_CAP));
    expect(e.durable_objects.bindings).toEqual([
      { name: 'GATE', class_name: 'Gate' },
      { name: 'RPC_BUDGET', class_name: 'RpcBudget' },
      { name: 'COINGECKO_BUDGET', class_name: 'CoingeckoBudget' },
      { name: 'APP_CONFIG', class_name: 'AppConfig' },
    ]);
  });

  it('each Durable Object class is migrated once, in order, at the top level only (every environment shares it)', () => {
    expect(config.migrations).toEqual([
      { tag: 'v1', new_sqlite_classes: ['Gate'] },
      { tag: 'v2', new_sqlite_classes: ['RpcBudget'] },
      { tag: 'v3', new_sqlite_classes: ['CoingeckoBudget'] },
      { tag: 'v4', new_sqlite_classes: ['AppConfig'] },
    ]);
    for (const e of Object.values(config.env as Record<string, Record<string, unknown>>)) expect(e.migrations).toBeUndefined();
  });

  it('the settings entrypoint knows Fade admin’s Access team in devnet and mainnet, none in the template; its secrets are never vars', () => {
    expect(envs.map(([name, e]) => [name, e.vars.ACCESS_TEAM_DOMAIN])).toEqual([
      ['top level', ''],
      ['devnet', 'your-team.cloudflareaccess.com'],
      ['mainnet', 'your-team.cloudflareaccess.com'],
    ]);
    for (const [, e] of envs) {
      expect(Object.keys(e.vars)).not.toContain('ACCESS_AUD');
      expect(Object.keys(e.vars)).not.toContain('CONFIG_EDITORS');
    }
  });

  it.each(envs)('%s: CoinGecko’s rate-limiting binding counts COINGECKO_PER_IP_RPM a minute, under caps that bound it', (_, e) => {
    const rl = (e.ratelimits as { name: string; simple: { limit: number; period: number } }[]).find((r) => r.name === 'COINGECKO_IP_LIMIT')!;
    expect(rl.simple).toEqual({ limit: Number(e.vars.COINGECKO_PER_IP_RPM), period: 60 });
    expect(Number(e.vars.COINGECKO_MINUTE_CAP)).toBeLessThanOrEqual(Number(e.vars.COINGECKO_DAILY_CAP));
    expect(Object.keys(e.vars)).not.toContain('COINGECKO_API_KEY');
  });

  it('CoinGecko is on in env mainnet and devnet (the devnet demo shows mainnet data for its stand-in tokens, 14 December 2026), off at the top level', () => {
    expect(envs.map(([name, e]) => [name, e.vars.COINGECKO_ENABLED])).toEqual([
      ['top level', 'false'],
      ['devnet', 'true'],
      ['mainnet', 'true'],
    ]);
    // devnet's own budget, smaller than mainnet's: both spend the same plan's credits
    expect(config.env.devnet.vars).toMatchObject({ COINGECKO_MINUTE_CAP: '60', COINGECKO_DAILY_CAP: '2000', COINGECKO_PER_IP_RPM: '20' });
    // what the mainnet routes need besides the secret: its vars, its budget's Durable Object (migrated
    // at the top level, which every environment shares) and its own rate-limit namespace
    const m = config.env.mainnet;
    expect(m.vars).toMatchObject({ COINGECKO_MINUTE_CAP: '100', COINGECKO_DAILY_CAP: '5000', COINGECKO_PER_IP_RPM: '20' });
    expect(m.durable_objects.bindings).toContainEqual({ name: 'COINGECKO_BUDGET', class_name: 'CoingeckoBudget' });
    expect(m.ratelimits).toContainEqual({ name: 'COINGECKO_IP_LIMIT', namespace_id: '7308', simple: { limit: 20, period: 60 } });
    expect(config.migrations).toContainEqual({ tag: 'v3', new_sqlite_classes: ['CoingeckoBudget'] });
    expect(m.migrations).toBeUndefined();
  });

  it('rate-limit namespaces are Fade Swap’s own (7300-7399), one per environment and binding', () => {
    const ids = envs.map(([, e]) => (e.ratelimits as { namespace_id: string }[]).map((r) => r.namespace_id)).flat();
    expect(ids).toEqual(['7300', '7303', '7306', '7301', '7304', '7307', '7302', '7305', '7308']);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(Number(id) >= 7300 && Number(id) <= 7399).toBe(true);
  });

  it('two routes, each environment\'s own custom domain (devnet swap-api-devnet.fade.finance, mainnet swap.fade.finance); no secret value, mainnet open (unpaused at the opening, 9 December 2026), the top level paused', () => {
    expect(envs.map(([name, e]) => [name, e.routes, e.route])).toEqual([
      ['top level', undefined, undefined],
      ['devnet', [{ pattern: 'swap-api-devnet.fade.finance', custom_domain: true }], undefined],
      ['mainnet', [{ pattern: 'swap.fade.finance', custom_domain: true }], undefined],
    ]);
    // the only line that names mainnet's hostname as a route is env mainnet's, uncommented at the opening
    expect(wrangler.split('\n').filter((l) => /"pattern":\s*"swap\.fade\.finance"/.test(l))).toEqual([
      '      "routes": [{ "pattern": "swap.fade.finance", "custom_domain": true }],',
    ]);
    expect(config.env.devnet.vars.ALLOWED_ORIGINS.split(',')).toEqual(['http://localhost:5173', 'http://localhost:4173', 'https://swap-devnet.fade.finance']);
    for (const [, e] of envs) {
      expect(Object.keys(e.vars)).not.toContain('JUPITER_API_KEY');
      expect(Object.keys(e.vars)).not.toContain('SIGN_TOKEN_SECRET');
      expect(Object.keys(e.vars)).not.toContain('RPC_UPSTREAM_URL');
      // no value anywhere in the file looks like a provider endpoint or a key
      expect(wrangler).not.toMatch(/helius|quiknode|quicknode|alchemy|triton|rpcpool|syndica|api-key|apikey/i);
    }
    expect(config.env.mainnet.vars.SWAP_PAUSED).toBe('false');
    expect(config.vars.SWAP_PAUSED).toBe('true');
    // logs only: a trace would record the RPC proxy's subrequest URL, which holds the provider's key
    expect(config.observability).toEqual({ enabled: true });
    for (const [, e] of envs) if (e !== config) expect(e.observability).toBeUndefined();
    expect(config.workers_dev).toBe(false);
  });
});

describe('the main module', () => {
  it('exports only the fetch handler, the Durable Object classes and the ConfigAdmin entrypoint (workerd refuses anything else)', async () => {
    const mod = (await import('../src/index')) as Record<string, unknown>;
    expect(Object.keys(mod).sort()).toEqual(['AppConfig', 'CoingeckoBudget', 'ConfigAdmin', 'Gate', 'RpcBudget', 'default']);
    expect(typeof (mod.default as { fetch: unknown }).fetch).toBe('function');
  });
});
