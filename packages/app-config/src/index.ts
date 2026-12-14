// Fade Swap's dynamic settings: the registry (one closed list of keys, each an enum), shared by
// the API Worker (apps/api: GET /v1/config, the AppConfig Durable Object, the ConfigAdmin
// entrypoint Fade admin calls) and the app, which reads GET /v1/config.
//
// Presentation and UX only. No key here may reach the money path: the amounts, the share's caps,
// the slippage, the quote and the build always come from the chain and the Worker's own vars, and
// the Worker never reads its own dynamic settings. A value is one of its key's enum values, mapped
// to a constant by whoever reads it: no free text is ever served publicly (a future text key needs
// its own go, a maximum length and a text-only rendering).
//
// Each key declares its `criticality`, the level of the Telegram notice Fade admin sends to the
// founders' chat after a change (founders, 9 December 2026: every change is announced, calmly,
// the text scaled to the level): `info`, `notice` or `important`.
//
// Adding a key: add it to APP_CONFIG with its default (the value in force until a founder changes
// it, and whenever the Worker cannot read its store). Removing one, or a value of one: a stored
// value that is no longer in the enum reads as the default.

/** The shape of GET /v1/config's answer; raised only for a change a client must not misread. */
export const APP_CONFIG_SCHEMA = 1;

export type Criticality = 'info' | 'notice' | 'important';
export const CRITICALITIES: readonly Criticality[] = ['info', 'notice', 'important'];

export type EnumSetting<V extends string> = {
  type: 'enum';
  values: readonly V[];
  default: V;
  criticality: Criticality;
  /** What the setting is, for the admin and the notice (never shown to a user of the app). */
  label: string;
  /** Each value as the admin and the notice name it. */
  valueLabels: Readonly<Record<V, string>>;
};

export const APP_CONFIG = {
  /**
   * The reward share preselected for a wallet that has not chosen one (the app's ShapeId: "10"
   * tenth, "25" quarter, "50" half, "100" full). "random": one of the four drawn once per wallet
   * and kept, for the study of docs/product-definition.md §3.3. The user can always pick another,
   * and the entry plan still decides what fits.
   */
  defaultShare: {
    type: 'enum',
    values: ['random', '10', '25', '50', '100'],
    default: '100',
    criticality: 'info',
    label: 'Default reward share',
    valueLabels: { random: 'random per wallet', '10': '10 %', '25': '25 %', '50': '50 %', '100': '100 %' },
  } satisfies EnumSetting<'random' | '10' | '25' | '50' | '100'>,
} as const;

export type AppConfigKey = keyof typeof APP_CONFIG;
export type AppConfigValue<K extends AppConfigKey> = (typeof APP_CONFIG)[K]['values'][number];
export type AppConfigValues = { [K in AppConfigKey]: AppConfigValue<K> };

export const APP_CONFIG_KEYS = Object.keys(APP_CONFIG) as AppConfigKey[];

export const isAppConfigKey = (k: unknown): k is AppConfigKey => typeof k === 'string' && Object.hasOwn(APP_CONFIG, k);

/** `raw` when it is one of `key`'s values, else null. */
export const parseAppConfigValue = <K extends AppConfigKey>(key: K, raw: unknown): AppConfigValue<K> | null => {
  const values = APP_CONFIG[key].values as readonly string[];
  return typeof raw === 'string' && values.includes(raw) ? (raw as AppConfigValue<K>) : null;
};

/** Every key at its default. */
export const appConfigDefaults = (): AppConfigValues => {
  const out = {} as Record<AppConfigKey, string>;
  for (const k of APP_CONFIG_KEYS) out[k] = APP_CONFIG[k].default;
  return out as AppConfigValues;
};

/**
 * `values` as the registry reads them, each key on its own: a missing value or one out of its
 * enum takes its default, an unknown key is dropped. Never throws.
 */
export const parseAppConfigValues = (values: unknown): AppConfigValues => {
  const out = appConfigDefaults() as Record<AppConfigKey, string>;
  if (!values || typeof values !== 'object' || Array.isArray(values)) return out as AppConfigValues;
  for (const k of APP_CONFIG_KEYS) {
    const v = parseAppConfigValue(k, (values as Record<string, unknown>)[k]);
    if (v !== null) out[k] = v;
  }
  return out as AppConfigValues;
};

/** A value as the admin and the notice name it (the raw value when the registry does not know it). */
export const appConfigValueLabel = (key: AppConfigKey, value: string): string =>
  (APP_CONFIG[key].valueLabels as Readonly<Record<string, string>>)[value] ?? value;

/** GET /v1/config's answer. `version` 0: no change was ever made, or the store did not answer. */
export type AppConfigDocument = {
  schema: typeof APP_CONFIG_SCHEMA;
  network: 'devnet' | 'mainnet';
  version: number;
  updatedAt: string | null;
  values: AppConfigValues;
};
