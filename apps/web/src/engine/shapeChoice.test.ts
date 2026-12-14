// The share a swap starts with (shapeChoice.ts): the buyer's own pick, else the settings' default,
// else 100 %; only picks and random draws kept, and the earlier draws never read.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { COMPILED_CONFIG, type RemoteConfig } from '../remoteConfig';
import { memoryStorage } from '../testStorage';
import { resolveShare, saveSharePick, shareKey } from './shapeChoice';

const at = (defaultShare: RemoteConfig['values']['defaultShare'], version: number | null = 5): RemoteConfig => ({ values: { defaultShare }, version });
const OWNER = 'Buyer1111111111111111111111111111111111111';

beforeEach(() => vi.stubGlobal('localStorage', memoryStorage()));

describe('the share a swap starts with', () => {
  it('is 100 % from the compiled default, and nothing is stored for it', () => {
    expect(resolveShare(OWNER, COMPILED_CONFIG)).toEqual({ shape: 'full', explicit: false, defaultShape: 'full', defaultSource: 'compiled' });
    expect(localStorage.length).toBe(0);
  });

  it('follows the settings, with their version, while the wallet picked nothing', () => {
    expect(resolveShare(OWNER, at('25', 3))).toEqual({ shape: 'quarter', explicit: false, defaultShape: 'quarter', defaultSource: 'config:v3' });
    expect(resolveShare(OWNER, at('10', 4)).shape).toBe('tenth');
    expect(resolveShare(OWNER, at('50', 0))).toMatchObject({ shape: 'half', defaultSource: 'config:v0' });
    expect(localStorage.length).toBe(0);
  });

  it('keeps an explicit pick over any later setting, per wallet', () => {
    saveSharePick(OWNER, 'half', 42);
    expect(JSON.parse(localStorage.getItem(shareKey(OWNER))!)).toEqual({ chosen: 'half', pickedAt: 42 });
    expect(resolveShare(OWNER, at('10', 8))).toEqual({ shape: 'half', explicit: true, defaultShape: 'tenth', defaultSource: 'config:v8' });
    expect(resolveShare('Other111111111111111111111111111111111111', at('10', 8)).shape).toBe('tenth');
  });

  it('a pick made before connecting carries to a wallet that has none of its own', () => {
    saveSharePick(null, 'quarter');
    expect(resolveShare(null, COMPILED_CONFIG)).toMatchObject({ shape: 'quarter', explicit: true });
    expect(resolveShare(OWNER, COMPILED_CONFIG)).toMatchObject({ shape: 'quarter', explicit: true });
    saveSharePick(OWNER, 'tenth');
    expect(resolveShare(OWNER, COMPILED_CONFIG)).toMatchObject({ shape: 'tenth', explicit: true });
  });

  it('random: one draw per wallet, kept, the same at every start', () => {
    const first = resolveShare(OWNER, at('random'), () => 0.3);
    expect(first).toEqual({ shape: 'quarter', explicit: false, defaultShape: 'quarter', defaultSource: 'random' });
    expect(JSON.parse(localStorage.getItem(shareKey(OWNER))!)).toEqual({ assigned: 'quarter', mode: 'random' });
    expect(resolveShare(OWNER, at('random'), () => 0.99).shape).toBe('quarter');
    // a pick keeps the draw beside it
    saveSharePick(OWNER, 'full', 1);
    expect(JSON.parse(localStorage.getItem(shareKey(OWNER))!)).toEqual({ assigned: 'quarter', mode: 'random', chosen: 'full', pickedAt: 1 });
    expect(resolveShare(OWNER, at('random'))).toEqual({ shape: 'full', explicit: true, defaultShape: 'quarter', defaultSource: 'random' });
    // the settings back on one share: the draw is no longer the default
    expect(resolveShare('Fresh111111111111111111111111111111111111', at('50', 6)).defaultShape).toBe('half');
  });

  it('never reads the earlier swapback.shape.* draws, and a broken record is none', () => {
    localStorage.setItem(`swapback.shape.${OWNER}`, JSON.stringify({ defaultShape: 'tenth', chosen: 'tenth' }));
    expect(resolveShare(OWNER, COMPILED_CONFIG)).toMatchObject({ shape: 'full', explicit: false });
    localStorage.setItem(shareKey(OWNER), JSON.stringify({ chosen: 'all', assigned: 3 }));
    expect(resolveShare(OWNER, COMPILED_CONFIG)).toMatchObject({ shape: 'full', explicit: false });
    localStorage.setItem(shareKey(OWNER), '[1]');
    expect(resolveShare(OWNER, COMPILED_CONFIG)).toMatchObject({ shape: 'full', explicit: false });
  });
});
