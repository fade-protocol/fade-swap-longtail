// node --test: the gate's own checks (scripts/gate-preflight.sh, scripts/pre-push-refs.sh and the
// root .gitignore), each shown to refuse what it must, in throwaway repositories.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PREFLIGHT = join(root, 'scripts/gate-preflight.sh');
const PRE_PUSH = join(root, 'scripts/pre-push-refs.sh');

// No user or system configuration (global excludes, hooks, signing): the result depends on the
// repository alone.
const env = {
  PATH: process.env.PATH,
  HOME: tmpdir(),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'gate',
  GIT_AUTHOR_EMAIL: 'gate@example.test',
  GIT_COMMITTER_NAME: 'gate',
  GIT_COMMITTER_EMAIL: 'gate@example.test',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
};
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
const put = (cwd, path, text = 'x\n') => {
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), text);
};
function repo() {
  const cwd = mkdtempSync(join(tmpdir(), 'swap-gate-'));
  dirs.push(cwd);
  git(cwd, 'init', '-q', '-b', 'main');
  put(cwd, 'README.md');
  git(cwd, 'add', 'README.md');
  git(cwd, 'commit', '-q', '-m', 'init');
  return cwd;
}
const run = (cwd, script, input = '') => spawnSync('bash', [script], { cwd, env, input, encoding: 'utf8' });
const commitForced = (cwd, path) => {
  put(cwd, path);
  git(cwd, 'add', '-f', path);
  git(cwd, 'commit', '-q', '-m', `add ${path}`);
};

test('a clean checkout with no secret file passes the preflight', () => {
  const r = run(repo(), PREFLIGHT);
  assert.equal(r.status, 0, r.stderr);
});

for (const path of [
  'keys/planted.txt',
  '.env',
  '.env.production',
  'apps/api/.dev.vars',
  'apps/api/.dev.vars.devnet',
  'apps/api/.dev.vars.mainnet',
  'release.keystore',
  'release.jks',
]) {
  test(`a tracked ${path} is refused`, () => {
    const cwd = repo();
    commitForced(cwd, path);
    const r = run(cwd, PREFLIGHT);
    assert.equal(r.status, 1);
    assert.match(r.stderr, new RegExp(path.replace(/\./g, '\\.')));
  });
}

test('a tracked .env.example is allowed', () => {
  const cwd = repo();
  commitForced(cwd, 'apps/api/.env.example');
  const r = run(cwd, PREFLIGHT);
  assert.equal(r.status, 0, r.stderr);
});

test('the root .gitignore ignores every secret file the preflight refuses, and not .env.example', () => {
  const ignored = (path) => spawnSync('git', ['check-ignore', '-q', '--no-index', path], { cwd: root, env }).status === 0;
  for (const path of [
    'keys/planted.txt',
    '.env',
    '.env.production',
    'apps/api/.dev.vars',
    'apps/api/.dev.vars.devnet',
    'apps/api/.dev.vars.mainnet',
    'release.keystore',
  ]) {
    assert.ok(ignored(path), `${path} is not ignored`);
  }
  assert.ok(!ignored('apps/api/.env.example'));
});

test('an untracked file is refused: the gate would test a file the commit does not hold', () => {
  const cwd = repo();
  put(cwd, 'apps/web/src/engine/live/x.ts');
  const r = run(cwd, PREFLIGHT);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /x\.ts/);
});

test('an uncommitted change to a tracked file, staged or not, is refused', () => {
  const cwd = repo();
  put(cwd, 'README.md', 'changed\n');
  assert.equal(run(cwd, PREFLIGHT).status, 1);
  git(cwd, 'add', 'README.md');
  const r = run(cwd, PREFLIGHT);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /README\.md/);
});

test('an ignored file does not make the tree dirty', () => {
  const cwd = repo();
  put(cwd, '.gitignore', 'dist/\n');
  git(cwd, 'add', '.gitignore');
  git(cwd, 'commit', '-q', '-m', 'ignore');
  put(cwd, 'dist/index.html');
  const r = run(cwd, PREFLIGHT);
  assert.equal(r.status, 0, r.stderr);
});

const ZERO = '0'.repeat(40);

test('pushing HEAD passes the pre-push check; a deletion pushes no commit and passes', () => {
  const cwd = repo();
  const head = git(cwd, 'rev-parse', 'HEAD');
  let r = run(cwd, PRE_PUSH, `refs/heads/main ${head} refs/heads/main ${ZERO}\n`);
  assert.equal(r.status, 0, r.stderr);
  r = run(cwd, PRE_PUSH, `(delete) ${ZERO} refs/heads/old ${head}\n`);
  assert.equal(r.status, 0, r.stderr);
  r = run(cwd, PRE_PUSH, '');
  assert.equal(r.status, 0, r.stderr);
});

test('pushing a commit other than HEAD is refused: the gate tests the checkout, not that commit', () => {
  const cwd = repo();
  const first = git(cwd, 'rev-parse', 'HEAD');
  git(cwd, 'checkout', '-q', '-b', 'other');
  put(cwd, 'other.txt');
  git(cwd, 'add', 'other.txt');
  git(cwd, 'commit', '-q', '-m', 'other');
  const head = git(cwd, 'rev-parse', 'HEAD');
  const r = run(cwd, PRE_PUSH, `refs/heads/main ${first} refs/heads/main ${ZERO}\n`);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /refs\/heads\/main/);
  // One wrong ref among several is enough.
  const both = `refs/heads/other ${head} refs/heads/other ${ZERO}\nrefs/heads/main ${first} refs/heads/main ${ZERO}\n`;
  assert.equal(run(cwd, PRE_PUSH, both).status, 1);
});

test('an annotated tag on HEAD passes; one on another commit is refused', () => {
  const cwd = repo();
  const first = git(cwd, 'rev-parse', 'HEAD');
  git(cwd, 'tag', '-a', 'v0', '-m', 'v0');
  const tag0 = git(cwd, 'rev-parse', 'v0');
  assert.equal(run(cwd, PRE_PUSH, `refs/tags/v0 ${tag0} refs/tags/v0 ${ZERO}\n`).status, 0);
  put(cwd, 'next.txt');
  git(cwd, 'add', 'next.txt');
  git(cwd, 'commit', '-q', '-m', 'next');
  assert.notEqual(git(cwd, 'rev-parse', 'HEAD'), first);
  assert.equal(run(cwd, PRE_PUSH, `refs/tags/v0 ${tag0} refs/tags/v0 ${ZERO}\n`).status, 1);
});

test('free-ports prints the distinct free ports asked for, and refuses a count out of range', () => {
  const r = spawnSync('node', [join(root, 'scripts/free-ports.mjs'), '2'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const ports = r.stdout.trim().split(' ').map(Number);
  assert.equal(ports.length, 2);
  assert.notEqual(ports[0], ports[1]);
  for (const p of ports) assert.ok(Number.isInteger(p) && p > 0 && p < 65536, String(p));
  assert.notEqual(spawnSync('node', [join(root, 'scripts/free-ports.mjs'), '0'], { encoding: 'utf8' }).status, 0);
});

test('free-ports never hands out a port another process holds on ::1 alone (the servers may bind it)', async (t) => {
  const { freePorts } = await import(join(root, 'scripts/free-ports.mjs'));
  const { createServer } = await import('node:net');
  const other = createServer();
  const bound = await new Promise((done) => other.once('error', () => done(false)).listen(0, '::1', () => done(true)));
  if (!bound) return t.skip('no IPv6 on this loopback');
  t.after(() => new Promise((done) => other.close(done)));
  const taken = other.address().port;
  // offered first the port held on ::1 (free on 127.0.0.1), then whatever the system picks
  const [port] = await freePorts(1, [taken]);
  assert.notEqual(port, taken);
  assert.ok(Number.isInteger(port) && port > 0, String(port));
});
