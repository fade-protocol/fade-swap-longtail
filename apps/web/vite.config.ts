import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { E2E_VALUES_FILE, MAINNET_ENV, MAINNET_VALUES_FILE, e2eNonPlaceholders, mainnetPlaceholders, parseMainnetValues, readMainnetConfig, unsuppliedValues } from './src/engine/live/config.ts';
import { checkIdl } from '../../packages/fade/scripts/idl.mjs';
import { ASSET_LINKS_PATH, assetLinks } from './src/shell/assetLinks.ts';
import { siteUrlOf } from './src/shell/siteUrl.ts';

const ogVersion = createHash('sha256').update(readFileSync('public/og-card.png')).digest('hex').slice(0, 10);

// Fade's devnet keeper answers Fade's own origins only on its faucet route: the dev and preview
// servers forward it server-side, with no Origin header, for the devnet build's wallet check.
const fadeApi = {
  '/fade-api': {
    target: 'https://api.fade.finance',
    changeOrigin: true,
    rewrite: (path: string) => path.replace(/^\/fade-api/, ''),
    configure: (proxy: { on: (event: 'proxyReq', cb: (req: { removeHeader: (h: string) => void }) => void) => void }) =>
      proxy.on('proxyReq', (req) => req.removeHeader('origin')),
  },
};

// The network a build runs on (src/network.ts): `mainnet` unless VITE_FADE_NETWORK says `devnet`. The
// simulated engine runs in the dev server only (`pnpm dev`): no build can carry it.
const NETWORKS = ['mainnet', 'devnet', 'simulated'];
const resolveNetwork = (command: 'build' | 'serve', asked: string | undefined): string => {
  const network = asked || (command === 'build' ? 'mainnet' : 'simulated');
  if (!NETWORKS.includes(network)) throw new Error(`VITE_FADE_NETWORK=${network}: expected one of ${NETWORKS.join(', ')}`);
  if (command === 'build' && network === 'simulated') throw new Error('the simulated engine runs in the dev server only: build mainnet or devnet');
  return network;
};

/** Set once this process has put the values file's content in its environment. */
let applied = false;

export default defineConfig(({ command, mode }) => {
  // read by Vite's env loading after this file runs, so the app's import.meta.env sees the resolved value
  process.env.VITE_FADE_NETWORK = resolveNetwork(command, process.env.VITE_FADE_NETWORK);
  // a mainnet bundle without its configuration is the stub that refuses every swap: built only when
  // asked for (MAINNET_STUB=1), into dist-stub, never where a deployable bundle goes
  const stub = process.env.VITE_FADE_NETWORK === 'mainnet' && process.env.MAINNET_STUB === '1';
  // the end-to-end suite's live bundle (MAINNET_E2E=1, `pnpm build:mainnet-e2e`): the live engine
  // with the suite's own values (E2E_VALUES_FILE), every one of them a placeholder, into dist-e2e;
  // its requests never leave the browser, the suite answers them (e2e/live)
  const e2e = process.env.VITE_FADE_NETWORK === 'mainnet' && process.env.MAINNET_E2E === '1';
  if (stub && e2e) throw new Error('MAINNET_STUB=1 and MAINNET_E2E=1 ask for two different bundles: set one');
  if (process.env.VITE_FADE_NETWORK === 'mainnet') {
    if (command === 'build' && mode !== 'production') throw new Error(`a mainnet build runs in the production mode, not ${mode}`);
    // the mainnet values come from one place, MAINNET_VALUES_FILE (docs/mainnet-values.md): never
    // from the shell or a .env file, so that what is reviewed is what is built
    const here = fileURLToPath(new URL('.', import.meta.url));
    const elsewhere = applied ? [] : Object.values(MAINNET_ENV).filter((n) => ({ ...loadEnv(mode, here, 'VITE_'), ...process.env })[n] !== undefined);
    if (elsewhere.length) throw new Error(`${elsewhere.join(', ')} set outside ${MAINNET_VALUES_FILE}: the mainnet values are read from that file only (docs/mainnet-values.md)`);
    if (command === 'build' && e2e) {
      if (process.env.MAINNET_VALUES || process.env.FADE_IDL) throw new Error('MAINNET_E2E=1 builds with the suite\'s own values (e2e/live/values.json) and the pinned client: unset MAINNET_VALUES and FADE_IDL');
      const values = parseMainnetValues(readFileSync(fileURLToPath(new URL(E2E_VALUES_FILE, import.meta.url)), 'utf8'));
      const cfg = readMainnetConfig(values)!;
      const real = e2eNonPlaceholders(cfg);
      if (real.length) throw new Error(`the end-to-end bundle takes placeholder values only: ${real.join('; ')}`);
      for (const [name, value] of Object.entries(values)) process.env[name] = value;
      applied = true;
      console.warn('mainnet end-to-end build into dist-e2e: placeholder values that reach nothing, for the test suite only, not deployable');
    }
    if (command === 'build' && !stub && !e2e) {
      // MAINNET_VALUES names another values file: for the tests only, which build with fixture values
      const file = process.env.MAINNET_VALUES || fileURLToPath(new URL(MAINNET_VALUES_FILE, import.meta.url));
      const values = parseMainnetValues(readFileSync(file, 'utf8'));
      const unsupplied = unsuppliedValues(values);
      if (unsupplied.length)
        throw new Error(`mainnet build without its configuration: ${MAINNET_VALUES_FILE} leaves ${unsupplied.join(', ')} empty (docs/mainnet-values.md); MAINNET_STUB=1 builds a stub that refuses every swap and is never deployed`);
      // fails closed: a malformed or devnet configuration fails the build (src/engine/live/config.ts)
      const cfg = readMainnetConfig(values)!;
      // placeholders are for the tests: a build that would carry one is refused before it is written
      const placeholders = mainnetPlaceholders(cfg);
      if (placeholders.length) throw new Error(`mainnet build with placeholder values: ${placeholders.join('; ')}`);
      // the Fade client is generated from the IDL Fade publishes for the program this bundle talks to
      const fadeIdl = process.env.FADE_IDL;
      if (!fadeIdl) throw new Error("mainnet build without FADE_IDL: name Fade's IDL at the mainnet program's commit (<fade>/apps/landing/public/idl/fade.json), docs/mainnet-values.md");
      // relative to where the command was typed (pnpm runs this from apps/web and sets INIT_CWD)
      const idl = checkIdl(resolve(process.env.INIT_CWD ?? process.cwd(), fadeIdl));
      if (idl.length) throw new Error(`mainnet build with a Fade IDL that is not the program's:\n  ${idl.join('\n  ')}`);
      // read by Vite's env loading after this file runs, as VITE_FADE_NETWORK is
      for (const [name, value] of Object.entries(values)) process.env[name] = value;
      applied = true;
    }
    if (stub) console.warn('mainnet stub build into dist-stub: swaps are not available in this bundle, which is not deployable');
  } else {
    // the mainnet configuration never reaches another network's bundle
    for (const name of Object.values(MAINNET_ENV)) delete process.env[name];
  }
  // og:url and og:image, absolute in a deployable build (src/shell/siteUrl.ts)
  const publicUrl = siteUrlOf({ publicUrl: process.env.PUBLIC_URL, network: process.env.VITE_FADE_NETWORK ?? '', command, testBundle: stub || e2e, swapApiUrl: process.env.VITE_MAINNET_SWAP_API_URL });
  return {
  // the generated Fade client reads it to word its errors
  define: { 'process.env.NODE_ENV': JSON.stringify(mode === 'production' ? 'production' : 'development') },
  build: { outDir: stub ? 'dist-stub' : e2e ? 'dist-e2e' : 'dist' },
  plugins: [
    react(),
    { name: 'public-url', transformIndexHtml: (html) => html.replaceAll('%PUBLIC_URL%', publicUrl).replaceAll('%OG_VERSION%', ogVersion) },
    // the Android shell's Digital Asset Links for this build's network (src/shell/assetLinks.ts)
    {
      name: 'asset-links',
      apply: 'build',
      generateBundle() {
        const source = assetLinks(process.env.VITE_FADE_NETWORK!);
        if (source !== null) this.emitFile({ type: 'asset', fileName: ASSET_LINKS_PATH, source });
      },
    },
  ],
  server: { port: 5173, allowedHosts: ['.trycloudflare.com'], proxy: fadeApi },
  preview: { port: 4173, strictPort: true, allowedHosts: ['.trycloudflare.com'], proxy: fadeApi },
  };
});
