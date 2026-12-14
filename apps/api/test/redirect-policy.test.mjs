// workerd accepts only redirect "follow" or "manual": a fetch with redirect "error" throws a
// TypeError before any request goes out (it broke the Access key set fetch). The Worker asks
// for "manual" and refuses a 3xx itself; this keeps "error" out of every Worker source file.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const src = join(import.meta.dirname, '..', 'src');
const REDIRECT_ERROR = /\bredirect\s*:\s*['"`]error['"`]/;
const files = (dir) =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : [p];
  });

describe('redirect policy on the Worker', () => {
  it('no Worker source asks fetch for redirect "error"', () => {
    const offenders = files(src).filter((f) => REDIRECT_ERROR.test(readFileSync(f, 'utf8')));
    expect(offenders.map((f) => relative(src, f))).toEqual([]);
  });

  it('the check sees every spelling', () => {
    for (const s of ["redirect: 'error'", 'redirect:"error"', 'redirect :  `error`', "{ signal, redirect: 'error', headers }"]) expect(s).toMatch(REDIRECT_ERROR);
    for (const s of ["redirect: 'manual'", "redirect: 'follow'", "redirectError: 'x'", "// 'error'"]) expect(s).not.toMatch(REDIRECT_ERROR);
  });
});
