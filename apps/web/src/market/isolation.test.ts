// CoinGecko is display only and disposable (docs/architecture.md §15): nothing that decides a swap
// (the engines, the composition of open_entry, the Jupiter check, the pre-sign simulation, the
// effects, the eligibility rule, the verifier) imports the market module, and the page never names
// CoinGecko's API: it reads market data from its own Worker.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(f) ? [p] : [];
  });

describe('the market module is display only', () => {
  it('no file under src/engine imports it', () => {
    const engine = files(join(src, 'engine'));
    expect(engine.length).toBeGreaterThan(20);
    for (const f of ['compose.ts', 'verify.ts', 'entryPlan.ts', 'live/jupiterCheck.ts', 'live/preflight.ts', 'live/effects.ts', 'live/engine.ts'])
      expect(engine).toContain(join(src, 'engine', f));
    const importers = engine.filter((f) => /from ['"][^'"]*market[/'"]|import\(['"][^'"]*market[/'"]/.test(readFileSync(f, 'utf8')));
    expect(importers.map((f) => relative(src, f))).toEqual([]);
  });

  it('only the swap screen, the token picker and a token’s risk sheet use it (D18: the sheet opens on Jupiter’s data, market data only adds rows)', () => {
    const users = files(src).filter((f) => !f.includes(`${join(src, 'market')}/`) && /from ['"][^'"]*\/market\//.test(readFileSync(f, 'utf8')));
    expect(users.map((f) => relative(src, f)).sort()).toEqual(['ui/RiskSheet.tsx', 'ui/SwapScreen.tsx', 'ui/TokenSheet.tsx', 'ui/tokenRisk.test.tsx', 'ui/tokenRisk.ts']);
  });

  it('stays in src/market: no file outside it reads the Worker’s market routes', () => {
    const readers = files(src).filter((f) => !/\.(test\.tsx?|d\.ts)$/.test(f) && /\/v1\/market\//.test(readFileSync(f, 'utf8')));
    expect(readers.map((f) => relative(src, f))).toEqual(['market/api.ts']);
  });

  it('every market data read goes through the capabilities: the store asks them before points and charts', () => {
    const store = readFileSync(join(src, 'market', 'store.ts'), 'utf8');
    for (const [load, feature] of [
      ['loadPoints', 'prices'],
      ['loadChart', 'chart'],
    ]) {
      const body = store.slice(store.indexOf(`export const ${load} =`));
      expect(body.split('\n')[1]).toContain(`if (!(await serves(apiUrl, '${feature}'))) return null;`);
    }
    // the components read data from the store only, never from the Worker directly
    const ui = readFileSync(join(src, 'market', 'Market.tsx'), 'utf8');
    expect(ui).not.toMatch(/fetchMarket|fetchChart|fetchCapabilities|\bfetch\(/);
  });

  it('the page never names CoinGecko’s API or its images', () => {
    for (const f of files(src)) if (!f.endsWith('.test.ts') && !f.endsWith('.test.tsx')) expect(readFileSync(f, 'utf8')).not.toMatch(/api\.coingecko|pro-api|coin-images|x-cg-/i);
  });
});
