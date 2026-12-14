// The reward share a swap starts with (founders, 9 December 2026). In order:
// 1. the share the buyer picked himself, kept per wallet (or per device before he connects) under
//    `swapback.share.v2.<owner|device>`; a wallet with no pick of its own takes the device's;
// 2. the default the app's settings name (remoteConfig.ts, `defaultShare`): one share, or `random`,
//    one of the four drawn once per wallet and kept, for the study of docs/product-definition.md §3.3;
// 3. the compiled default, 100 %.
// Only explicit picks and random draws are stored: a default is never, so a wallet that picked
// nothing follows a change of the settings. The earlier `swapback.shape.*` draws (only the founders
// ever tested with them) are not read.
import type { AppConfigValue } from '@swapback/app-config';
import type { RemoteConfig } from '../remoteConfig';
import { readJson, writeJson } from '../storage';
import { SHAPES, type ShapeId } from './rewards';
import type { DefaultSource } from './types';


export interface ShareChoice {
  /** The share the swap starts with: the buyer's pick, else the default. */
  shape: ShapeId;
  /** The buyer picked `shape` himself. */
  explicit: boolean;
  defaultShape: ShapeId;
  defaultSource: DefaultSource;
}

interface Saved {
  chosen?: unknown;
  pickedAt?: unknown;
  /** A `random` default's draw, kept so it stays the same for this wallet. */
  assigned?: unknown;
  mode?: unknown;
}

/** The settings' share values as the app's shares. */
export const SHARE_OF: Record<Exclude<AppConfigValue<'defaultShare'>, 'random'>, ShapeId> = { '10': 'tenth', '25': 'quarter', '50': 'half', '100': 'full' };

export const shareKey = (owner: string | null) => `swapback.share.v2.${owner ?? 'device'}`;

const isShape = (v: unknown): v is ShapeId => SHAPES.some((s) => s.id === v);
const read = (owner: string | null): Saved => {
  const s = readJson<Saved | null>(shareKey(owner), null);
  return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
};

export const resolveShare = (owner: string | null, config: RemoteConfig, random: () => number = Math.random): ShareChoice => {
  const saved = read(owner);
  const setting = config.values.defaultShare;
  let defaultShape: ShapeId;
  let defaultSource: DefaultSource;
  if (setting === 'random') {
    defaultSource = 'random';
    if (isShape(saved.assigned)) defaultShape = saved.assigned;
    else {
      defaultShape = SHAPES[Math.min(SHAPES.length - 1, Math.floor(random() * SHAPES.length))].id;
      writeJson(shareKey(owner), { ...saved, assigned: defaultShape, mode: 'random' });
    }
  } else {
    defaultShape = SHARE_OF[setting];
    defaultSource = config.version === null ? 'compiled' : `config:v${config.version}`;
  }
  const picked = isShape(saved.chosen) ? saved.chosen : owner !== null ? read(null).chosen : undefined;
  return isShape(picked) ? { shape: picked, explicit: true, defaultShape, defaultSource } : { shape: defaultShape, explicit: false, defaultShape, defaultSource };
};

/** The buyer's own pick, kept for this wallet (or this device before he connects). */
export const saveSharePick = (owner: string | null, shape: ShapeId, nowMs: number = Date.now()): void =>
  writeJson(shareKey(owner), { ...read(owner), chosen: shape, pickedAt: nowMs });
