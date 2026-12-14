import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const root = join(import.meta.dirname, '..', '..', '..');
const script = join(root, 'scripts', 'wrangler-env.sh');
const config = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'wrangler.jsonc'), 'utf8').replace(/^\s*\/\/.*$/gm, ''));

/** The script with `echo` standing for wrangler: what it would run, never Cloudflare. */
const run = (...args) => spawnSync('bash', [script, ...args], { cwd: root, env: { ...process.env, SWAP_WRANGLER_CMD: 'echo wrangler' }, encoding: 'utf8' });

describe('scripts/wrangler-env.sh', () => {
  it('names the Workers wrangler.jsonc names', () => {
    expect(config.name).toBe('swapback-api');
    expect(config.env.devnet.name).toBe('swapback-api-devnet');
    expect(config.env.mainnet.name).toBe('swapback-api-mainnet');
  });

  it('always passes --env and --config itself, running wrangler from apps/api', () => {
    const pwd = spawnSync('bash', [script, 'devnet', 'whoami'], { cwd: root, env: { ...process.env, SWAP_WRANGLER_CMD: 'sh -c pwd' }, encoding: 'utf8' });
    expect(pwd.stdout.trim()).toBe(join(root, 'apps', 'api'));
    const r = run('devnet', 'secret', 'list');
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('wrangler secret list --env devnet --config wrangler.jsonc');
    const dry = run('mainnet', 'deploy', '--dry-run', '--outdir', '/tmp/x');
    expect(dry.status).toBe(0);
    expect(dry.stdout.trim()).toBe('wrangler deploy --dry-run --outdir /tmp/x --env mainnet --config wrangler.jsonc');
  });

  it.each([['--env', 'mainnet'], ['--env=mainnet'], ['-e', 'x'], ['--config', 'other.jsonc'], ['-c', 'x'], ['--name', 'swapback-api'], ['--script-name', 'x'], ['--cwd', '/'], ['--assets', '/tmp'], ['--route', 'x.test/*'], ['--routes=x'], ['--domain', 'x.test'], ['--var', 'SWAP_PAUSED:false'], ['--define', 'a:b'], ['--keep-vars'], ['--dispatch-namespace', 'x'], ['--']])(
    'refuses %s',
    (...arg) => {
      const r = run('devnet', 'deploy', ...arg);
      expect(r.status).toBe(2);
      expect(r.stdout).toBe('');
      expect(r.stderr).toMatch(/is refused/);
    },
  );

  it('refuses the template and an unknown environment', () => {
    for (const env of ['', 'top', 'v2', 'production', 'swapback-api']) {
      const r = run(env, 'deploy');
      expect(r.status).toBe(2);
      expect(r.stdout).toBe('');
    }
    expect(run('mainnet').status).toBe(2);
  });

  it.each([[['deploy']], [['versions', 'upload']], [['versions', 'deploy']]])(
    'checks apps/web/dist (check-site.mjs) before a mainnet %j, refusing anything but a deployable build for this Worker',
    (cmd) => {
      const r = run('mainnet', ...cmd);
      // whatever apps/web/dist holds now (the gate's devnet build, or a founder's mainnet build), the check ran first
      expect(r.stdout + r.stderr).toMatch(/check-site: /);
      if (r.status === 0) expect(r.stdout.trim().split('\n').at(-1)).toBe(`wrangler ${cmd.join(' ')} --env mainnet --config wrangler.jsonc`);
      else {
        expect(r.status).toBe(2);
        expect(r.stdout).toBe('');
        expect(r.stderr).toMatch(/not a deployable mainnet build/);
      }
    },
  );

  it('runs no site check before a mainnet dry run', () => {
    const dry = run('mainnet', 'deploy', '--dry-run');
    expect(dry.stdout + dry.stderr).not.toMatch(/check-site: /);
  });

  describe('mainnet-dark: env mainnet before the opening, reachable nowhere', () => {
    it('runs deploy on env mainnet, its Worker swapback-api-mainnet, and nothing else', () => {
      const dry = run('mainnet-dark', 'deploy', '--dry-run', '--outdir', '/tmp/x');
      expect(dry.status).toBe(0);
      expect(dry.stdout.trim()).toBe('wrangler deploy --dry-run --outdir /tmp/x --env mainnet --config wrangler.jsonc');
      expect(dry.stderr).toMatch(/dark: no route/);
      expect(dry.stderr).not.toMatch(/check-site: /);
    });

    it.each([[['secret', 'put', 'X']], [['secret', 'list']], [['versions', 'upload']], [['delete']], [['rollback']], [['deploy', 'src/index.ts']], [['deploy', '--keep-vars']], [['deploy', '--compatibility-date', 'x']], [['deploy', '--outdir']], [['deploy', '--env', 'devnet']]])(
      'refuses %j',
      (args) => {
        const r = run('mainnet-dark', ...args);
        expect(r.status).toBe(2);
        expect(r.stdout).toBe('');
        expect(r.stderr).toMatch(/is refused/);
      },
    );

    it('checks apps/web/dist and the dark configuration (check-site.mjs --dark) before a deploy, not before a dry run', () => {
      // whatever apps/web/dist holds now (the gate's devnet build, or a founder's mainnet build), the check ran first
      const r = run('mainnet-dark', 'deploy');
      expect(r.stderr).toMatch(/check-site: /);
      if (r.status === 0) expect(r.stdout.trim()).toBe('wrangler deploy --env mainnet --config wrangler.jsonc');
      else {
        expect(r.status).toBe(2);
        expect(r.stdout).toBe('');
        expect(r.stderr).toMatch(/may not be deployed dark/);
      }
    });
  });

  it('checks env devnet\'s route (check-devnet-routes.mjs) before a devnet deploy or a version upload or deploy, not before a dry run', () => {
    for (const cmd of [['deploy'], ['versions', 'upload'], ['versions', 'deploy']]) {
      const r = run('devnet', ...cmd);
      expect(r.stderr).toMatch(/check-devnet-routes: env devnet routes swap-api-devnet\.fade\.finance only/);
      expect(r.status).toBe(0);
      expect(r.stdout.trim()).toBe(`wrangler ${cmd.join(' ')} --env devnet --config wrangler.jsonc`);
    }
    expect(run('devnet', 'deploy', '--dry-run').stderr).not.toMatch(/check-devnet-routes: /);
    expect(run('devnet', 'secret', 'list').stderr).not.toMatch(/check-devnet-routes: /);
  });

  describe('web-devnet: the devnet demo, swapback-devnet (apps/web/wrangler.devnet.jsonc)', () => {
    const web = JSON.parse(readFileSync(join(root, 'apps', 'web', 'wrangler.devnet.jsonc'), 'utf8').replace(/^\s*\/\/.*$/gm, ''));

    it('names swapback-devnet, none of the API Workers, and passes --config alone, never --env', () => {
      expect(web.name).toBe('swapback-devnet');
      expect([config.name, config.env.devnet.name, config.env.mainnet.name]).not.toContain(web.name);
      expect(web.env).toBeUndefined();
      const dry = run('web-devnet', 'deploy', '--dry-run', '--outdir', '.wrangler/dry-web-devnet');
      expect(dry.status).toBe(0);
      expect(dry.stdout.trim()).toBe('wrangler deploy --dry-run --outdir .wrangler/dry-web-devnet --config ../web/wrangler.devnet.jsonc');
      const id = 'f2f92f73-d1fa-46c2-ae1d-37c4b29f7d11';
      for (const cmd of [['versions', 'list'], ['versions', 'view', id], ['deployments', 'list'], ['deployments', 'status']]) {
        const r = run('web-devnet', ...cmd);
        expect(r.status).toBe(0);
        expect(r.stdout.trim()).toBe(`wrangler ${cmd.join(' ')} --config ../web/wrangler.devnet.jsonc`);
      }
    });

    it.each([
      [['secret', 'put', 'X']],
      [['secret', 'list']],
      [['versions', 'secret', 'put', 'X']],
      [['delete']],
      [['tail']],
      [['rollback']],
      [['deploy', 'src/index.ts']],
      [['deploy', '--dry-run', 'src/index.ts']],
      [['deploy', '--compatibility-date', '2026-12-01']],
      [['deploy', '--x-assets', 'x']],
      [['deploy', '--outdir']],
      [['versions', 'view', '../x']],
      [['versions']],
      [['deployments']],
    ])('refuses %j', (args) => {
      const r = run('web-devnet', ...args);
      expect(r.status).toBe(2);
      expect(r.stdout).toBe('');
      expect(r.stderr).toMatch(/is refused on web-devnet/);
    });

    it.each([['--env', 'devnet'], ['--config', 'apps/api/wrangler.jsonc'], ['--name', 'swapback-api-devnet'], ['--assets', '/tmp'], ['--route', 'swap.fade.finance/*'], ['--var', 'X:y'], ['--']])(
      'refuses %s as the other targets do',
      (...arg) => {
        const r = run('web-devnet', 'deploy', '--dry-run', ...arg);
        expect(r.status).toBe(2);
        expect(r.stdout).toBe('');
        expect(r.stderr).toMatch(/is refused/);
      },
    );

    it('checks apps/web/dist (check-devnet-site.mjs) before a deploy or a version upload or deploy, not before a dry run', () => {
      for (const cmd of [['deploy'], ['versions', 'upload'], ['versions', 'deploy', 'f2f92f73-d1fa-46c2-ae1d-37c4b29f7d11']]) {
        const r = run('web-devnet', ...cmd);
        // the gate builds the devnet bundle after the tests: whatever apps/web/dist holds now, the check ran
        expect(r.stderr).toMatch(/check-devnet-site: /);
        if (r.status !== 0) {
          expect(r.status).toBe(2);
          expect(r.stdout).toBe('');
          expect(r.stderr).toMatch(/not a deployable devnet build for swapback-devnet/);
        }
      }
      expect(run('web-devnet', 'deploy', '--dry-run').stderr).not.toMatch(/check-devnet-site: /);
    });
  });
});
