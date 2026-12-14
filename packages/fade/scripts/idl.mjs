// The pinned Fade IDL and where it comes from (docs/mainnet-values.md, "Fade's IDL").
//
// idl/fade.json is a byte copy of the IDL Fade publishes: `apps/landing/public/idl/fade.json` in
// fade-protocol/fade (served at fade.finance/idl/fade.json), recorded in idl/source.json with the
// Fade commit it was copied at and its SHA-256. Fade Swap never imports Fade's code: it reads only
// this published file, as a partner would.
//
//   node scripts/idl.mjs check                 the pinned file matches idl/source.json
//   node scripts/idl.mjs check <fade-idl>      ... and has the same interface as <fade-idl>
//   node scripts/idl.mjs pull <fade-idl> <commit>   copy <fade-idl> in, record it, regenerate
//
// <fade-idl> is Fade's published IDL (`<fade>/apps/landing/public/idl/fade.json`) or the program's
// own (`<fade>/idls/fade_quasar.json`), at the commit the mainnet program is built from. "The same
// interface" ignores what differs between those two files and between networks: doc strings, the
// metadata, the program's address and fixed account addresses (the USDC mint the IDL names). Every
// instruction, account, argument, type, event, error and constant must otherwise be identical.
// The mainnet build runs the comparison against FADE_IDL and refuses to build when it differs
// (apps/web/vite.config.ts).
import { createHash } from 'node:crypto';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

export const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const PINNED_IDL = join(PACKAGE_ROOT, 'idl', 'fade.json');
export const SOURCE_FILE = join(PACKAGE_ROOT, 'idl', 'source.json');

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** idl/source.json: `{ repository, path, commit, sha256 }`. */
export const readSource = (file = SOURCE_FILE) => {
  const s = JSON.parse(readFileSync(file, 'utf8'));
  for (const k of ['repository', 'path', 'commit', 'sha256'])
    if (typeof s[k] !== 'string' || s[k] === '') throw new Error(`${file}: ${k} is missing`);
  if (!/^[0-9a-f]{64}$/.test(s.sha256)) throw new Error(`${file}: sha256 is not a SHA-256`);
  if (!/^[0-9a-f]{7,40}$/.test(s.commit)) throw new Error(`${file}: commit is not a commit id`);
  return s;
};

/** Why the pinned bytes are not the ones idl/source.json records; null when they are. */
export const pinnedMismatch = (bytes, source) => {
  const got = sha256(bytes);
  return got === source.sha256 ? null : `idl/fade.json has SHA-256 ${got}, idl/source.json records ${source.sha256}: copy the file with \`pnpm --filter @swapback/fade idl:pull\`, never by hand`;
};

/** The interface an IDL describes: everything but docs, metadata, the program address and fixed account addresses. */
export const idlInterface = (idl) => {
  const strip = (x, inAccounts) => {
    if (Array.isArray(x)) return x.map((v) => strip(v, inAccounts));
    if (!x || typeof x !== 'object') return x;
    const out = {};
    for (const [k, v] of Object.entries(x)) {
      if (k === 'docs') continue;
      if (inAccounts && k === 'address') continue;
      out[k] = strip(v, inAccounts || k === 'accounts');
    }
    return out;
  };
  const { address: _a, metadata: _m, ...rest } = idl;
  return strip(rest, false);
};

const stable = (x) =>
  Array.isArray(x) ? `[${x.map(stable).join(',')}]` : x && typeof x === 'object' ? `{${Object.keys(x).sort().map((k) => `${JSON.stringify(k)}:${stable(x[k])}`).join(',')}}` : JSON.stringify(x);

/**
 * Where two IDLs' interfaces differ, one line per named item (instruction, account, type, event,
 * error, constant) or top-level section; empty when they are the same.
 */
export const interfaceDiff = (pinned, other) => {
  const a = idlInterface(pinned);
  const b = idlInterface(other);
  const found = [];
  for (const section of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
    const x = a[section];
    const y = b[section];
    if (Array.isArray(x) && Array.isArray(y) && x.every((i) => i && typeof i.name === 'string') && y.every((i) => i && typeof i.name === 'string')) {
      const byName = (l) => new Map(l.map((i) => [i.name, stable(i)]));
      const before = found.length;
      const mx = byName(x);
      const my = byName(y);
      for (const n of mx.keys()) if (!my.has(n)) found.push(`${section}: ${n} is pinned but not in Fade's IDL`);
      for (const n of my.keys()) if (!mx.has(n)) found.push(`${section}: ${n} is in Fade's IDL but not pinned`);
      for (const [n, v] of mx) if (my.has(n) && my.get(n) !== v) found.push(`${section}: ${n} differs`);
      // the order of instructions and fields is part of an interface; names alone do not show it
      if (found.length === before && stable(x.map((i) => i.name)) !== stable(y.map((i) => i.name))) found.push(`${section}: the same items in another order`);
    } else if (stable(x) !== stable(y)) found.push(`${section} differs`);
  }
  return found;
};

/** The check a build or a founder runs: the pinned file is the recorded one and, given Fade's IDL, has its interface. */
export const checkIdl = (fadeIdlPath) => {
  const found = [];
  const bytes = readFileSync(PINNED_IDL);
  const m = pinnedMismatch(bytes, readSource());
  if (m) found.push(m);
  if (fadeIdlPath) {
    const theirs = JSON.parse(readFileSync(fadeIdlPath, 'utf8'));
    found.push(...interfaceDiff(JSON.parse(bytes.toString('utf8')), theirs).map((l) => `against ${fadeIdlPath}: ${l}`));
  }
  return found;
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [cmd, given, commit] = process.argv.slice(2);
  // relative to where the command was typed (pnpm runs this from packages/fade and sets INIT_CWD)
  const path = given && resolve(process.env.INIT_CWD ?? process.cwd(), given);
  if (cmd === 'check') {
    const found = checkIdl(path);
    if (found.length) {
      console.error(`idl: the pinned Fade IDL is not the one to build with:\n  ${found.join('\n  ')}`);
      process.exit(1);
    }
    console.log(path ? `idl: idl/fade.json is the recorded file and has the interface of ${path}` : 'idl: idl/fade.json is the recorded file');
  } else if (cmd === 'pull' && path && commit) {
    // refuse anything but Fade's published IDL: the program's own carries internal doc strings
    const bytes = readFileSync(path);
    const idl = JSON.parse(bytes.toString('utf8'));
    if (idl.metadata?.name !== 'fade' || !Array.isArray(idl.instructions)) throw new Error(`${path} is not Fade's IDL`);
    if (!path.endsWith(join('apps', 'landing', 'public', 'idl', 'fade.json')))
      throw new Error(`${path}: pull Fade's published IDL, <fade>/apps/landing/public/idl/fade.json`);
    if (!/^[0-9a-f]{7,40}$/.test(commit)) throw new Error(`${commit} is not a commit id`);
    copyFileSync(path, PINNED_IDL);
    const source = { repository: 'fade-protocol/fade', path: 'apps/landing/public/idl/fade.json', commit, sha256: sha256(bytes) };
    writeFileSync(SOURCE_FILE, `${JSON.stringify(source, null, 2)}\n`);
    execFileSync(process.execPath, [join(PACKAGE_ROOT, 'scripts', 'generate.mjs')], { stdio: 'inherit' });
    console.log(`idl: pulled ${path} at ${commit}; commit idl/ and src/generated/`);
  } else {
    console.error('usage: node scripts/idl.mjs check [<fade-idl>] | pull <fade>/apps/landing/public/idl/fade.json <commit>');
    process.exit(2);
  }
}
