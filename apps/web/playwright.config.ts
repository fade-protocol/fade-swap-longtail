// The web app's end-to-end suite (e2e/, `pnpm test:e2e`, a step of `pnpm verify`). One server per
// bundle a test can meet:
//   simulated     the dev server with VITE_FADE_NETWORK=simulated (vite.config.ts lets no build
//                 carry the simulated engine, so it runs where it always runs: `pnpm dev`)
//   mainnet-stub  `vite preview` of dist-stub, the mainnet bundle without its configuration that the
//                 gate builds just before this step (`pnpm build:mainnet-stub`)
//   mainnet-live  `vite preview` of dist-e2e, the mainnet live engine built with the suite's own
//                 placeholder values (`pnpm build:mainnet-e2e`, e2e/live/values.json), whose
//                 Worker, RPC and Fade API the tests answer (e2e/live/world.ts)
//   devnet        `vite preview` of dist, the devnet demo's bundle, which the gate builds before this
//                 step (`pnpm build:devnet`); its specs answer what it asks at load
// Every test is offline and starts at one fixed time (e2e/fixtures.ts). It drives the system
// Chrome (E2E_CHANNEL to change it, "chromium" for Playwright's own).
import { defineConfig, devices } from '@playwright/test';
import { RESOLVER_RULE } from './e2e/mode.ts';

function e2ePort(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined || value === '') return fallback;
  const port = Number(value);
  if (!/^\d+$/.test(value) || port < 1 || port > 65535) throw new Error(`${name} must be a TCP port (1 to 65535), not "${value}"`);
  return port;
}

// From the environment, never picked here: Playwright evaluates this file in the runner and again in
// each worker, and a port chosen in it would differ between them (scripts/verify.sh picks them once).
const SIM_PORT = e2ePort('SWAP_E2E_SIM_PORT', 5188);
const STUB_PORT = e2ePort('SWAP_E2E_STUB_PORT', 4188);
const LIVE_PORT = e2ePort('SWAP_E2E_LIVE_PORT', 4189);
const DEVNET_PORT = e2ePort('SWAP_E2E_DEVNET_PORT', 4190);
if (new Set([SIM_PORT, STUB_PORT, LIVE_PORT, DEVNET_PORT]).size !== 4)
  throw new Error('SWAP_E2E_SIM_PORT, SWAP_E2E_STUB_PORT, SWAP_E2E_LIVE_PORT and SWAP_E2E_DEVNET_PORT must differ');
const SIM_URL = `http://localhost:${SIM_PORT}`;
const STUB_URL = `http://localhost:${STUB_PORT}`;
const LIVE_URL = `http://localhost:${LIVE_PORT}`;
const DEVNET_URL = `http://localhost:${DEVNET_PORT}`;

const channel = process.env.E2E_CHANNEL ?? 'chrome';
const browser = channel === 'chromium' ? {} : { channel };
// The browser resolves no host name but localhost: a connection that no route sees (the app's
// <link rel="preconnect">, Chrome's own services) cannot reach the network either. The routes
// (e2e/fixtures.ts) answer before any name is resolved.
const offline = { launchOptions: { args: [`--host-resolver-rules=${RESOLVER_RULE}`] } };
const desktop = { ...devices['Desktop Chrome'], ...browser, ...offline, viewport: { width: 1440, height: 900 } };
const phone = { ...devices['Pixel 7'], ...browser, ...offline, viewport: { width: 390, height: 844 } };

// Transaction specs (a swap, the wallet) run on the desktop project only; page and layout specs on both.
export default defineConfig({
  testDir: 'e2e',
  // *.e2e.ts, so that vitest (which takes *.test.* and *.spec.*) never runs them
  testMatch: '**/*.e2e.ts',
  // explicit deadlines: a wait ends on a condition, never a sleep
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  reporter: [['list']],
  use: { trace: 'retain-on-failure', ...browser, ...offline },
  projects: [
    { name: 'simulated', testMatch: ['simulated.e2e.ts', 'simulated-screens.e2e.ts', 'simulated-swap.e2e.ts', 'simulated-result.e2e.ts', 'guard.e2e.ts', 'wallet.e2e.ts', 'simulated-phone.e2e.ts', 'simulated-token-facts.e2e.ts', 'sheet-position.e2e.ts', 'simulated-token-risk.e2e.ts'], use: { ...desktop, baseURL: SIM_URL } },
    { name: 'simulated-phone', testMatch: ['simulated.e2e.ts', 'simulated-screens.e2e.ts', 'shell.e2e.ts', 'simulated-token-facts.e2e.ts', 'sheet-position.e2e.ts'], use: { ...phone, baseURL: SIM_URL } },
    { name: 'mainnet-stub', testMatch: ['mainnet-stub.e2e.ts', 'legal.e2e.ts', 'fade-links.e2e.ts'], use: { ...desktop, baseURL: STUB_URL } },
    { name: 'mainnet-stub-phone', testMatch: ['mainnet-stub.e2e.ts', 'legal.e2e.ts', 'fade-links.e2e.ts'], use: { ...phone, baseURL: STUB_URL } },
    { name: 'mainnet-live', testMatch: ['live.e2e.ts', 'live-states.e2e.ts'], use: { ...desktop, baseURL: LIVE_URL } },
    { name: 'devnet', testMatch: ['fade-links.e2e.ts', 'know-before-you-swap.e2e.ts'], use: { ...desktop, baseURL: DEVNET_URL } },
    { name: 'devnet-phone', testMatch: ['fade-links.e2e.ts', 'know-before-you-swap.e2e.ts'], use: { ...phone, baseURL: DEVNET_URL } },
  ],
  webServer: [
    {
      command: `pnpm exec vite --port ${SIM_PORT} --strictPort`,
      env: { VITE_FADE_NETWORK: 'simulated' },
      url: SIM_URL,
      reuseExistingServer: false,
      stdout: 'ignore',
      timeout: 120_000,
    },
    {
      // the stub as the gate built it: never rebuilt here, refused when missing
      command: `test -f dist-stub/index.html || { echo 'dist-stub is missing: run pnpm build:mainnet-stub first' >&2; exit 1; }; pnpm exec vite preview --port ${STUB_PORT} --strictPort`,
      env: { VITE_FADE_NETWORK: 'mainnet', MAINNET_STUB: '1' },
      url: STUB_URL,
      reuseExistingServer: false,
      stdout: 'ignore',
      timeout: 120_000,
    },
    {
      // the suite's live bundle as the gate built it: never rebuilt here, refused when missing
      command: `test -f dist-e2e/index.html || { echo 'dist-e2e is missing: run pnpm build:mainnet-e2e first' >&2; exit 1; }; pnpm exec vite preview --port ${LIVE_PORT} --strictPort`,
      env: { VITE_FADE_NETWORK: 'mainnet', MAINNET_E2E: '1' },
      url: LIVE_URL,
      reuseExistingServer: false,
      stdout: 'ignore',
      timeout: 120_000,
    },
    {
      // the devnet bundle as the gate built it: never rebuilt here, refused when missing or when dist
      // holds another build (a deployable mainnet one, `pnpm build`), told apart by its og:url, which
      // PUBLIC_URL also changes (scripts/verify.sh unsets it)
      command: `grep -q 'og:url" content="https://swap-devnet.fade.finance/"' dist/index.html 2>/dev/null || { echo 'dist/index.html is missing or its og:url is not https://swap-devnet.fade.finance/ (another build, or one with PUBLIC_URL set): run pnpm build:devnet first, without PUBLIC_URL' >&2; exit 1; }; pnpm exec vite preview --port ${DEVNET_PORT} --strictPort`,
      env: { VITE_FADE_NETWORK: 'devnet' },
      url: DEVNET_URL,
      reuseExistingServer: false,
      stdout: 'ignore',
      timeout: 120_000,
    },
  ],
});
