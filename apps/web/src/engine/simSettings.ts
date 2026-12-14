import { useSyncExternalStore } from 'react';
import { readJson, writeJson } from '../storage';

export type SimOutcome = 'comesBack' | 'noReturn' | 'realOdds';
export type SimDelay = 'instant' | 'seconds';

export interface SimSettings {
  outcome: SimOutcome;
  delay: SimDelay;
}

const KEY = 'swapback.sim';
const DEFAULTS: SimSettings = { outcome: 'comesBack', delay: 'seconds' };

let current: SimSettings = { ...DEFAULTS, ...readJson<Partial<SimSettings>>(KEY, {}) };
const listeners = new Set<() => void>();

export const getSimSettings = (): SimSettings => current;

export const setSimSettings = (patch: Partial<SimSettings>): void => {
  current = { ...current, ...patch };
  writeJson(KEY, current);
  listeners.forEach((l) => l());
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const useSimSettings = (): SimSettings => useSyncExternalStore(subscribe, getSimSettings);
