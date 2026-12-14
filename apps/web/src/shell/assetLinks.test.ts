import { describe, expect, it } from 'vitest';
import { ANDROID_APPS, assetLinks, assetLinksFindings } from './assetLinks';
// @ts-expect-error a script without types
import { assetLinksFindings as bundleFindings } from '../../scripts/check-bundle.mjs';

describe('the Android shell’s Digital Asset Links', () => {
  it('devnet: the statement for finance.fade.swap.devnet with its fingerprints', () => {
    const [statement, ...rest] = JSON.parse(assetLinks('devnet')!);
    expect(rest).toEqual([]);
    expect(statement).toEqual({
      relation: ['delegate_permission/common.handle_all_urls'],
      target: { namespace: 'android_app', package_name: 'finance.fade.swap.devnet', sha256_cert_fingerprints: [...ANDROID_APPS.devnet.sha256] },
    });
    expect(ANDROID_APPS.devnet.sha256.length).toBeGreaterThan(0);
  });

  it('mainnet: the statement for finance.fade.swap with exactly the release certificate’s fingerprint', () => {
    const release = 'A1:C9:62:25:8A:A2:F7:64:34:74:B4:8E:BE:E8:11:AD:70:DE:74:21:F3:F7:03:6D:01:78:93:71:58:60:BB:5C';
    expect(ANDROID_APPS.mainnet).toEqual({ packageName: 'finance.fade.swap', sha256: [release] });
    expect(JSON.parse(assetLinks('mainnet')!)).toEqual([
      {
        relation: ['delegate_permission/common.handle_all_urls'],
        target: { namespace: 'android_app', package_name: 'finance.fade.swap', sha256_cert_fingerprints: [release] },
      },
    ]);
    expect(assetLinksFindings('mainnet', ANDROID_APPS.mainnet)).toEqual([]);
  });

  it('no file for a network that lists no fingerprint, or that is neither mainnet nor devnet', () => {
    expect(assetLinks('testnet')).toBeNull();
  });

  it('refuses a malformed fingerprint, a repeated one, and another network’s package', () => {
    const fp = ANDROID_APPS.devnet.sha256[0]!;
    expect(assetLinksFindings('devnet', { packageName: 'finance.fade.swap.devnet', sha256: [fp.toLowerCase()] })).toHaveLength(1);
    expect(assetLinksFindings('devnet', { packageName: 'finance.fade.swap.devnet', sha256: [fp.replaceAll(':', '')] })).toHaveLength(1);
    expect(assetLinksFindings('devnet', { packageName: 'finance.fade.swap.devnet', sha256: [fp, fp] })).toHaveLength(1);
    expect(assetLinksFindings('mainnet', { packageName: 'finance.fade.swap.devnet', sha256: [] })).toHaveLength(1);
    expect(assetLinksFindings('devnet', { packageName: 'finance.fade.swap', sha256: [] })).toHaveLength(1);
    expect(assetLinksFindings('devnet', ANDROID_APPS.devnet)).toEqual([]);
  });

  it('the bundle check: the network’s own file, byte for byte, never missing nor another network’s', () => {
    expect(bundleFindings(assetLinks('devnet'), 'devnet')).toEqual([]);
    expect(bundleFindings(null, 'devnet')).toHaveLength(1);
    expect(bundleFindings(assetLinks('devnet')!.replace('.devnet', ''), 'devnet')).toHaveLength(1);
    expect(bundleFindings(assetLinks('mainnet'), 'mainnet')).toEqual([]);
    expect(bundleFindings(null, 'mainnet')).toHaveLength(1);
    expect(bundleFindings(assetLinks('devnet'), 'mainnet')).toHaveLength(1);
    expect(bundleFindings(assetLinks('mainnet'), 'devnet')).toHaveLength(1);
  });
});
