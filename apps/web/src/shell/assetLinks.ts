// /.well-known/assetlinks.json (Digital Asset Links): the statement that the Android shell
// (the Android shell repository) speaks for this site, which a wallet reads over Mobile Wallet
// Adapter to verify the app that asks it to sign. One per network, for that network's package
// (the Android shell config/flavors.json `applicationId`), listing the SHA-256 fingerprints of the
// certificates its APKs are signed with: public values, read with `./gradlew signingReport` (a debug
// build) or `keytool -list -v` (a release keystore), never the keys.
//
// vite.config.ts writes the file into a build's dist when its network lists a fingerprint, and no
// file otherwise (the site then answers 404). Served as a static file: on devnet by the Worker
// swapback-devnet (apps/web/wrangler.devnet.jsonc), on mainnet by the API Worker's assets
// (apps/api/src/site.ts); `.json` is served as application/json, and wrangler uploads `.well-known`.

export interface AndroidApp {
  /** The flavor's applicationId, permanent once its App NFT is minted (mainnet). */
  packageName: string;
  /** Upper-case colon-separated SHA-256 fingerprints of the signing certificates. */
  sha256: readonly string[];
}

export const ANDROID_APPS: Readonly<Record<'mainnet' | 'devnet', AndroidApp>> = {
  mainnet: {
    packageName: 'finance.fade.swap',
    sha256: [
      // the release certificate (the Android shell docs/founder-steps.md §2: the keystore's alias
      // fade-swap, `keytool -list -v`, 9 December 2026), which signs every mainnet APK
      'A1:C9:62:25:8A:A2:F7:64:34:74:B4:8E:BE:E8:11:AD:70:DE:74:21:F3:F7:03:6D:01:78:93:71:58:60:BB:5C',
    ],
  },
  devnet: {
    packageName: 'finance.fade.swap.devnet',
    sha256: [
      // the debug certificate of the build machine (`./gradlew signingReport`, devnetDebug,
      // 9 December 2026): the sideloaded devnet APK is a debug build until the devnet keystore exists
      'A8:31:7B:65:42:6E:1E:D6:36:47:E6:CE:FC:DE:6C:26:2E:B7:4D:29:28:CF:53:0D:D5:6F:49:14:69:03:68:F9',
    ],
  },
};

export const ASSET_LINKS_PATH = '.well-known/assetlinks.json';

const FINGERPRINT = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;
const PACKAGE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

/** What is wrong with a network's entry: one line per finding, empty when it may be served. */
export const assetLinksFindings = (network: string, app: AndroidApp): string[] => {
  const found: string[] = [];
  if (!PACKAGE.test(app.packageName)) found.push(`${network}: ${app.packageName} is not a package name`);
  if (network === 'mainnet' && app.packageName !== 'finance.fade.swap') found.push(`mainnet: the package is finance.fade.swap, not ${app.packageName}`);
  if (network === 'devnet' && app.packageName !== 'finance.fade.swap.devnet') found.push(`devnet: the package is finance.fade.swap.devnet, not ${app.packageName}`);
  for (const f of app.sha256) if (!FINGERPRINT.test(f)) found.push(`${network}: ${JSON.stringify(f)} is not an upper-case colon-separated SHA-256 fingerprint`);
  if (new Set(app.sha256).size !== app.sha256.length) found.push(`${network}: a fingerprint is listed twice`);
  return found;
};

/** The file's statements for a network, or null when it lists no fingerprint (no file is written). */
export const assetLinks = (network: string): string | null => {
  if (network !== 'mainnet' && network !== 'devnet') return null;
  const app = ANDROID_APPS[network];
  const found = assetLinksFindings(network, app);
  if (found.length) throw new Error(`assetlinks.json: ${found.join('; ')}`);
  if (!app.sha256.length) return null;
  const statements = [
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: { namespace: 'android_app', package_name: app.packageName, sha256_cert_fingerprints: [...app.sha256] },
    },
  ];
  return `${JSON.stringify(statements, null, 2)}\n`;
};
