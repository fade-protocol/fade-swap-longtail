// Renders design/og-card.html to public/og-card.png (1200 x 630) with a headless Chromium.
//   CHROME=/path/to/chrome-headless-shell pnpm design:og-card
// CHROME defaults to `chromium`; Playwright's chrome-headless-shell gives the same pixels. The page
// loads Inter and Poppins from Google Fonts, so it needs the network.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const html = fileURLToPath(new URL('./og-card.html', import.meta.url));
const png = fileURLToPath(new URL('../public/og-card.png', import.meta.url));
execFileSync(
  process.env.CHROME || 'chromium',
  ['--headless', '--no-sandbox', '--hide-scrollbars', '--force-device-scale-factor=1', '--window-size=1200,630', '--virtual-time-budget=10000', `--screenshot=${png}`, `file://${html}`],
  { stdio: 'inherit' },
);
console.log(`og-card: wrote ${png}`);
