// CoinGecko is disposable (src/coingecko/, docs/architecture.md §15): only the Worker's entry point
// imports that folder, and only its routes.ts, so the Jupiter proxy, its gate, its answers and the
// RPC proxy never read it; the folder reaches none of them either; the null provider works without
// CoinGecko; and the answers recorded with the key do not hold it.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const src = join(import.meta.dirname, '..', 'src');
const folder = join(src, 'coingecko');

// any path into the folder (or the old single file), with or without .js or .ts, static, re-exported or dynamic
const IMPORTS_COINGECKO = /(?:\bfrom|\bimport\s*\(|\bimport)\s*['"][^'"]*\/coingecko(?:\.[jt]s)?(?:\/[^'"]*)?['"]/;
const specifiers = (text) => [...text.matchAll(/(?:\bfrom|\bimport\s*\(|\bimport)\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
const files = (dir) =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
const inFolder = (f) => f.startsWith(`${folder}/`);

describe('CoinGecko, disposable', () => {
  it('the folder holds the provider interface, CoinGecko, the null provider and the routes', () => {
    expect(files(folder).map((f) => relative(folder, f)).sort()).toEqual(['cg.ts', 'null.ts', 'provider.ts', 'routes.ts']);
  });

  it('only the entry point imports the folder, and only its routes', () => {
    const importers = files(src).filter((f) => !inFolder(f) && IMPORTS_COINGECKO.test(readFileSync(f, 'utf8')));
    expect(importers.map((f) => relative(src, f))).toEqual(['index.ts']);
    const fromIndex = specifiers(readFileSync(join(src, 'index.ts'), 'utf8')).filter((s) => /coingecko/.test(s));
    expect([...new Set(fromIndex)]).toEqual(['./coingecko/routes']);
  });

  it('the folder reaches none of the swap path: the Jupiter proxy, its gate, its answers, the RPC proxy', () => {
    for (const f of files(folder)) {
      const outside = specifiers(readFileSync(f, 'utf8')).filter((s) => s.startsWith('../'));
      for (const s of outside) expect(s, `${relative(src, f)} imports ${s}`).toMatch(/^\.\.\/(cache|encode|status)$/);
    }
  });

  it('the null provider and the interface stand without CoinGecko', () => {
    for (const f of ['null.ts', 'provider.ts']) {
      const text = readFileSync(join(folder, f), 'utf8');
      expect(specifiers(text).filter((s) => /cg|coingecko|cloudflare/.test(s)), f).toEqual([]);
      expect(text).not.toMatch(/pro-api|x-cg-|COINGECKO_/);
    }
  });

  it('only cg.ts names CoinGecko’s API, its key header or its settings', () => {
    const naming = files(src).filter((f) => /pro-api\.coingecko|x-cg-pro-api-key|COINGECKO_API_KEY/.test(readFileSync(f, 'utf8')));
    expect(naming.map((f) => relative(src, f))).toEqual(['coingecko/cg.ts']);
  });

  it('the import check sees every way to import it', () => {
    for (const s of [
      "import { WSOL } from './coingecko.js';",
      'import { WSOL } from "./coingecko";',
      "const cg = await import('./coingecko');",
      "const cg = await import( './coingecko.ts' );",
      "export { CoingeckoBudget } from './coingecko';",
      "import { x } from '../coingecko';",
      "import './coingecko';",
      "import { handleMarket } from './coingecko/routes';",
      "export { CoingeckoBudget } from './coingecko/cg.ts';",
      "const p = await import('./coingecko/null');",
    ])
      expect(s).toMatch(IMPORTS_COINGECKO);
    for (const s of ["import { x } from './coingeckoFixtures';", "// see coingecko.ts", "import { x } from './handler';"]) expect(s).not.toMatch(IMPORTS_COINGECKO);
  });

  it('no recorded answer holds a key', () => {
    const dir = join(import.meta.dirname, 'fixtures', 'coingecko');
    const files = readdirSync(dir);
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(readFileSync(join(dir, f), 'utf8')).not.toMatch(/x-cg-pro-api-key"?\s*[:=]|CG-[A-Za-z0-9]{10,}/);
  });
});
