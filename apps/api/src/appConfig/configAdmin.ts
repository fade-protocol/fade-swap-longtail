// ConfigAdmin: the named entrypoint Fade admin's service bindings name (`SWAP_CONFIG_DEVNET` and
// `SWAP_CONFIG_MAINNET`, `"service": "swapback-api-<net>", "entrypoint": "ConfigAdmin"`). The only
// way to change a setting: no public path writes one, and the Worker's `fetch` gains only the
// read-only GET /v1/config. A service binding works within one Cloudflare account only.
//
// `update(assertion, request)` and `read(assertion, opts)` each verify the founder's forwarded
// `Cf-Access-Jwt-Assertion` first (access.ts); the author of a change is the e-mail verified from
// it. The request is checked strictly here, whatever the admin checked: exactly the fields
// `{ network, key, value, expectedVersion, requestId, reason }`, the network this Worker's, the key
// in the registry, the value in its enum, the reason 3 to 280 characters of plain text; anything
// else is a 400. The store then answers a replayed `requestId` with its stored change, a stale
// `expectedVersion` with a 409, an unchanged value with a 400.
//
// A change's answer carries its summary, the key's criticality and the Telegram notice's text:
// Fade admin sends the notice to the founders' chat (its bot and chat, never this Worker's), once
// per change (`replayed` true: already announced). No second founder's confirmation, on mainnet
// either (founders, 9 December 2026): the settings are presentation only (@swapback/app-config).
//
// Each call logs one line: the method, the network, the status, the error and the version. Never
// the assertion, the e-mail or the reason.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { isAppConfigKey, parseAppConfigValue } from '@swapback/app-config';
import type { Env } from '../config';
import { accessJwks, verifyAssertion, type AccessDeps, type AccessEnv, type AccessRefusal } from './access';
import { APP_CONFIG_NAME, configNetwork, type AdminView } from './durableObject';
import { HISTORY_PAGE, type ChangeRequest, type Network, type WriteResult } from './store';

/** A request, as JSON, at most this long: a change and a 280-character reason fit many times over. */
export const MAX_REQUEST_CHARS = 4_096;
export const REASON_MIN = 3;
export const REASON_MAX = 280;
const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;
const FIELDS = ['network', 'key', 'value', 'expectedVersion', 'requestId', 'reason'] as const;

export type EntrypointRefusal = {
  ok: false;
  status: 400 | 403 | 503;
  error: 'access-refused' | 'not-configured' | 'bad-request' | 'network-mismatch';
  detail: string;
  version: null;
};

export type UpdateAnswer = WriteResult | EntrypointRefusal;
export type ReadAnswer = { ok: true; config: AdminView } | EntrypointRefusal;

/** The AppConfig object's methods this module calls (its stub, or a test's). */
export type ConfigObject = {
  apply(request: ChangeRequest, actor: string): Promise<WriteResult>;
  read(limit?: number): Promise<AdminView>;
};

export type ConfigAdminEnv = AccessEnv & { NETWORK?: string };
export type ConfigAdminDeps = AccessDeps & { store: () => ConfigObject };

const refuse = (status: EntrypointRefusal['status'], error: EntrypointRefusal['error'], detail: string): EntrypointRefusal => ({ ok: false, status, error, detail, version: null });

const accessRefusal = (reason: AccessRefusal): EntrypointRefusal =>
  reason === 'not-configured' || reason === 'jwks-unavailable' ? refuse(503, 'not-configured', reason) : refuse(403, 'access-refused', reason);

/**
 * A reason as kept: control, line-separator, zero-width and bidirectional-override characters
 * stripped (a reason reaches the history and the founders' chat, where a right-to-left override
 * could make it read as another change), the ends trimmed.
 */
export const cleanReason = (s: string): string =>
  // eslint-disable-next-line no-control-regex
  s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, '').trim();

/** The request, checked field by field, or why it is refused (always a 400). */
export const parseChangeRequest = (raw: unknown, network: Network): ChangeRequest | { error: 'bad-request' | 'network-mismatch'; detail: string } => {
  const bad = (detail: string) => ({ error: 'bad-request' as const, detail });
  let size: number;
  try {
    size = JSON.stringify(raw)?.length ?? 0;
  } catch {
    return bad('the request is not plain data');
  }
  if (size > MAX_REQUEST_CHARS) return bad(`the request is over ${MAX_REQUEST_CHARS} characters`);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return bad('no request');
  const r = raw as Record<string, unknown>;
  const extra = Object.keys(r).filter((k) => !(FIELDS as readonly string[]).includes(k));
  if (extra.length) return bad(`unknown field ${extra[0]!.slice(0, 32)}`);
  if (r.network !== network) return { error: 'network-mismatch', detail: `this Worker serves ${network}` };
  if (!isAppConfigKey(r.key)) return bad('key is not a setting');
  const value = parseAppConfigValue(r.key, r.value);
  if (value === null) return bad(`value is not one of ${r.key}'s`);
  if (typeof r.expectedVersion !== 'number' || !Number.isSafeInteger(r.expectedVersion) || r.expectedVersion < 0) return bad('expectedVersion is not a version');
  if (typeof r.requestId !== 'string' || !REQUEST_ID.test(r.requestId)) return bad('requestId is not an id');
  if (typeof r.reason !== 'string' || r.reason.length > REASON_MAX * 4) return bad('reason is not text');
  const reason = cleanReason(r.reason);
  if (reason.length < REASON_MIN || reason.length > REASON_MAX) return bad(`reason is not ${REASON_MIN} to ${REASON_MAX} characters`);
  return { network, key: r.key, value, expectedVersion: r.expectedVersion, requestId: r.requestId, reason };
};

const logCall = (method: 'update' | 'read', env: ConfigAdminEnv, a: { ok: boolean; status?: number; error?: string; version?: number | null }): void =>
  console.log(
    JSON.stringify({
      route: `ConfigAdmin.${method}`,
      network: configNetwork(env),
      status: a.ok ? 200 : (a.status ?? null),
      ...(a.ok ? {} : { error: a.error ?? null }),
      version: a.version ?? null,
    }),
  );

const gate = async (env: ConfigAdminEnv, deps: AccessDeps, assertion: unknown): Promise<{ email: string; network: Network } | EntrypointRefusal> => {
  const network = configNetwork(env);
  if (!network) return refuse(503, 'not-configured', 'NETWORK is neither devnet nor mainnet');
  const access = await verifyAssertion(assertion, env, deps);
  return access.ok ? { email: access.email, network } : accessRefusal(access.reason);
};

/** One change by the founder `assertion` names: the store's answer, or a refusal. */
export const configUpdate = async (env: ConfigAdminEnv, deps: ConfigAdminDeps, assertion: unknown, request: unknown): Promise<UpdateAnswer> => {
  let answer: UpdateAnswer;
  try {
    const who = await gate(env, deps, assertion);
    if ('ok' in who) answer = who;
    else {
      const req = parseChangeRequest(request, who.network);
      answer = 'error' in req ? refuse(400, req.error, req.detail) : await deps.store().apply(req, who.email);
    }
  } catch (e) {
    logCall('update', env, { ok: false, status: 500, error: 'store-failed' });
    throw e;
  }
  logCall('update', env, answer);
  return answer;
};

/** The settings, the registry and the newest history rows, for a verified editor only (the history names the founders). */
export const configRead = async (env: ConfigAdminEnv, deps: ConfigAdminDeps, assertion: unknown, opts: unknown = {}): Promise<ReadAnswer> => {
  let answer: ReadAnswer;
  try {
    const who = await gate(env, deps, assertion);
    if ('ok' in who) answer = who;
    else {
      const o = (opts && typeof opts === 'object' ? opts : {}) as Record<string, unknown>;
      const limit = o.limit === undefined ? HISTORY_PAGE : o.limit;
      if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > HISTORY_PAGE) answer = refuse(400, 'bad-request', `limit is not 1 to ${HISTORY_PAGE}`);
      else answer = { ok: true, config: await deps.store().read(limit) };
    }
  } catch (e) {
    logCall('read', env, { ok: false, status: 500, error: 'store-failed' });
    throw e;
  }
  logCall('read', env, answer.ok ? { ok: true, version: answer.config.version } : answer);
  return answer;
};

const workerDeps = (env: Env): ConfigAdminDeps => ({
  keys: accessJwks,
  now: () => Date.now(),
  store: () => env.APP_CONFIG.get(env.APP_CONFIG.idFromName(APP_CONFIG_NAME)) as unknown as ConfigObject,
});

/** Fade admin's entrypoint (`"entrypoint": "ConfigAdmin"`): each method verifies the assertion first. */
export class ConfigAdmin extends WorkerEntrypoint<Env> {
  async update(assertion: unknown, request: unknown): Promise<UpdateAnswer> {
    return configUpdate(this.env, workerDeps(this.env), assertion, request);
  }

  async read(assertion: unknown, opts?: unknown): Promise<ReadAnswer> {
    return configRead(this.env, workerDeps(this.env), assertion, opts);
  }
}
