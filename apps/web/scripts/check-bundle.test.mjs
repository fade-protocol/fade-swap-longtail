import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { COINGECKO_ATTRIBUTION, checkBundle, checkDeployable, checkE2eBundle, readDist, urlFindings } from './check-bundle.mjs';

const js = (text) => [{ name: 'assets/index.js', text }];

// What a clean mainnet bundle may hold: library chain ids, RPC method names, a library error that
// says "points", and the points field the result types carry.
const CLEAN = `
  switch(t){case"solana:devnet":t="devnet";break;case"solana:mainnet":t="mainnet"}
  const m={simulateTransaction:1};
  if(a!==b)throw Error("arrays of points and scalars must have equal length");
  const r={rewardUsdc:e.rewardUsdc,points:e.points};
  const h=jsx("h1",{children:"Swap. Your whole swap can come back."});
`;

describe('checkBundle on a mainnet bundle', () => {
  it('passes a bundle with only library tokens and live copy', () => {
    expect(checkBundle(js(CLEAN), 'mainnet')).toEqual([]);
  });

  describe('the CoinGecko attribution', () => {
    const link = (children) => `const u="https://www.coingecko.com";const a=jsx("a",{href:u,children:${children}});`;

    it.each(['mainnet', 'devnet'])('%s: passes the link with "Data by Coingecko API", the const inlined or not', (network) => {
      expect(COINGECKO_ATTRIBUTION).toBe('Data by Coingecko API');
      expect(checkBundle(js(link('"Data by Coingecko API"')), network)).toEqual([]);
      expect(checkBundle(js(`const t="Data by Coingecko API";${link('t')}`), network)).toEqual([]);
    });

    it.each(['mainnet', 'devnet'])('%s: fails the link without it, or another wording', (network) => {
      expect(checkBundle(js(link('"Market data by CoinGecko"')), network).join('\n')).toMatch(/links to CoinGecko without showing "Data by Coingecko API"/);
      expect(checkBundle(js(`${link('"Data by Coingecko API"')}const b=jsx("p",{children:"Market data by CoinGecko"});`), network).join('\n')).toMatch(
        /a CoinGecko attribution other than "Data by Coingecko API": "Market data by CoinGecko"/,
      );
    });
  });

  it.each([
    ['the simulated engine tag', 'const e={kind:"simulated"};', /simulated/],
    ['the simulation copy', 'jsx("p",{children:"This build is simulated: prices come from Jupiter"})', /simulated/],
    ['the SIM chip', 'jsx("button",{children:"SIM"})', /SIM/],
    ['the simulation sheet', 'jsx(S,{title:"Simulation"})', /simulat/],
    ['BASE_STATS sent back', 'const s={sentBackUsdc:18300};', /18300/],
    ['BASE_STATS swaps', 'const s={swaps:1240};', /1240/],
    ['BASE_STATS swapped, in exponent form', 'const s={swappedUsd:187e4};', /1870000/],
    ['the faucet', 'fetch("/fade-api/v1/faucet")', /faucet/],
    ['the wallet check route', 'location.pathname==="/wallet-check"', /wallet-check/],
    ['the wallet check button', 'jsx("a",{children:"Wallet check"})', /Wallet check/],
    ['the devnet pool program', 'const p="SwaPpA9LAaLfeLi3a68M4DjnLqgtticKg6CnyNwgAC8";', /SwaPpA9L/],
    ['the DEVNET chip', 'jsx("button",{children:"DEVNET"})', /DEVNET/],
    ['devnet in a footer', 'jsx("span",{children:["Fade · ","Devnet pool"]})', /Devnet pool/],
    ['devnet in template text', 'const n=`Get ${x} devnet USDC`;', /devnet USDC/],
    ['points in a result', 'const n=`+${p.toLocaleString("en-US")} points`;', /points/],
    ['points as an outcome', 'const o=r?"+1 USDC":"Points only";', /Points only/],
    ['points in a sentence', 'jsx("p",{children:"Earn points on every swap"})', /Earn points/],
    ['points as a stats label', 'jsx("span",{className:"stats-label",children:"points"})', /points/],
    ['points as a minified stats label', 'jsx("span",{className:"stats-label",children:`points`})', /points/],
    ['points among children', 'jsx("span",{children:[n,`points`]})', /points/],
    ['test USDC', 'jsx("p",{children:"Get test USDC"})', /test USDC/],
    ['an audit claim', 'jsx("p",{children:"Audited by a third party"})', /Audited/],
    ['a test build', 'jsx("span",{children:"Test build"})', /Test build/],
    ['one word in a branch', 'jsx("span",{children:r?`points`:`paid`})', /points/],
    ['one word behind a condition', 'jsx("span",{children:r&&`points`})', /points/],
    ['an aria label', 'jsx("button",{"aria-label":`points`})', /points/],
    ['an em dash in copy', 'jsx("p",{children:"Swap \u2014 and maybe get it back"})', /\u2014/],
  ])('fails on %s', (_, code, pattern) => {
    const found = checkBundle(js(CLEAN + code), 'mainnet');
    expect(found.length).toBeGreaterThan(0);
    expect(found.join('\n')).toMatch(pattern);
  });

  it('fails on a page that names devnet', () => {
    expect(checkBundle([{ name: 'index.html', text: '<title>Fade Swap devnet</title>' }], 'mainnet')).toHaveLength(1);
  });

  it('fails on a page whose meta holds an em dash', () => {
    expect(checkBundle([{ name: 'index.html', text: '<meta content="Fade Swap — swaps on Solana" />' }], 'mainnet')).toHaveLength(1);
  });

  it('lets reward words through: win, free, refund, on us, draw', () => {
    const code = `${CLEAN} jsx("h1",{children:"Swap. Win your whole swap back."});jsx("p",{children:"Your next swap could be free, on us"});jsx("p",{children:"Refunded in USDC after the draw"});`;
    expect(checkBundle(js(code), 'mainnet')).toEqual([]);
  });

  it('fails on a manifest that names devnet', () => {
    expect(checkBundle([{ name: 'manifest.webmanifest', text: '{"name":"Fade Swap Devnet"}' }], 'mainnet')).toHaveLength(1);
  });

  it('lets class names, the noble library message and error copy through', () => {
    const code = `${CLEAN} jsx("span",{className:\`history-outcome\${w?" won":""}\`});throw Error("arrays of points and scalars must have equal length");const e="The swap did not go through. Try again.";`;
    expect(checkBundle(js(code), 'mainnet')).toEqual([]);
  });

  it('lets canvas calls, the spinner class and a library style sheet through', () => {
    expect(checkBundle(js(`${CLEAN} c.drawImage(i,0,0);jsx("span",{className:"spinner"});const css="\\n  @keyframes spin {\\n    to { rotate: 1turn; }\\n  }";`), 'mainnet')).toEqual([]);
  });
});

// Test values that are well formed and none of the placeholders the check refuses: not mainnet's values.
const FIXTURE_ENV = {
  VITE_MAINNET_FADE_PROGRAM: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin',
  VITE_MAINNET_USDC_MINT: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  VITE_MAINNET_SHARE_ACCOUNT: '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU',
  VITE_MAINNET_SWAP_API_URL: 'https://swap-api.fixture-host.net',
  VITE_MAINNET_FADE_API_URL: 'https://fade-api.fixture-host.net',
  VITE_MAINNET_RPC_URL: 'https://swap-api.fixture-host.net/rpc',
};

describe('the copy of every M6 state', () => {
  it('passes the mainnet bundle check: no em dash, no devnet, no unbacked claim', async () => {
    const { allStateCopy } = await import('../src/engine/statesCopy.ts');
    const copy = allStateCopy();
    expect(copy.length).toBeGreaterThan(40);
    expect(checkBundle(js(`export const copy = ${JSON.stringify(copy)};`), 'mainnet')).toEqual([]);
  });
});

describe('checkDeployable on a mainnet bundle', () => {
  // as Vite inlines import.meta.env: an object whose properties hold the build's values
  const carrying = (vars) =>
    js(`${CLEAN} get(u,"/v1/quote",q);const env={BASE_URL:\`/\`,${Object.entries(vars).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}:\`${v}\``).join(',')}};`);

  it('passes a bundle that carries its whole configuration', () => {
    expect(checkDeployable(carrying(FIXTURE_ENV), false)).toEqual([]);
  });

  it('fails a stub, built without the configuration, unless it is asked for', () => {
    expect(checkDeployable(js(CLEAN), false).join('\n')).toMatch(/stub that refuses every swap and is not deployable/);
    expect(checkDeployable(js(CLEAN), true)).toEqual([]);
  });

  it('fails a bundle passed off as the stub that carries a configuration', () => {
    expect(checkDeployable(carrying(FIXTURE_ENV), true).join('\n')).toMatch(/it is not the stub/);
  });

  it('fails a bundle passed off as the stub that holds the live engine without the names', () => {
    expect(checkDeployable(js(`${CLEAN} get("https://swap-api.fixture-host.net","/v1/quote",q);`), true).join('\n')).toMatch(/holds the live engine/);
  });

  it('fails a configuration without the live engine', () => {
    const vars = Object.entries(FIXTURE_ENV).map(([k, v]) => `${k}:\`${v}\``).join(',');
    expect(checkDeployable(js(`${CLEAN} const env={${vars}};`), false).join('\n')).toMatch(/not the live engine/);
  });

  it('fails a partial configuration', () => {
    expect(checkDeployable(carrying({ ...FIXTURE_ENV, VITE_MAINNET_RPC_URL: undefined }), false).join('\n')).toMatch(/incomplete/);
  });

  it('fails a bundle that carries two values of one name', () => {
    const files = [...carrying(FIXTURE_ENV), ...js('const b={VITE_MAINNET_SHARE_ACCOUNT:"HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH"};')];
    expect(checkDeployable(files, false).join('\n')).toMatch(/2 values of VITE_MAINNET_SHARE_ACCOUNT/);
  });

  it.each([
    ['a .invalid host', { VITE_MAINNET_SWAP_API_URL: 'https://swap.example.invalid', VITE_MAINNET_RPC_URL: 'https://swap.example.invalid/rpc' }, /placeholder host/],
    ['an example.com host', { VITE_MAINNET_SWAP_API_URL: 'https://swap.example.com', VITE_MAINNET_RPC_URL: 'https://swap.example.com/rpc' }, /placeholder host/],
    ['a dev tunnel', { VITE_MAINNET_FADE_API_URL: 'https://abc.trycloudflare.com' }, /placeholder host/],
    ['an IP literal', { VITE_MAINNET_SWAP_API_URL: 'https://127.0.0.1', VITE_MAINNET_RPC_URL: 'https://127.0.0.1/rpc' }, /placeholder host/],
    ['a reserved host written with its trailing dot', { VITE_MAINNET_SWAP_API_URL: 'https://swap.example.invalid.', VITE_MAINNET_RPC_URL: 'https://swap.example.invalid./rpc' }, /placeholder host/],
    ['an RPC other than the proxy', { VITE_MAINNET_RPC_URL: 'https://rpc.fixture-host.net' }, /not Fade Swap's RPC proxy/],
    ['the test suite program', { VITE_MAINNET_FADE_PROGRAM: 'GA5jhYrymnpMNrprG2qHQxEkztgYoNqvfKzvJWpLYAYW' }, /placeholder address/],
    ['the test suite share account', { VITE_MAINNET_SHARE_ACCOUNT: 'A4pPqkjBTD65xVqhWjPUvuYswBTo7PD24rf6HhcagUe4' }, /placeholder address/],
    ['a devnet program', { VITE_MAINNET_FADE_PROGRAM: 'FADEqXiuK5nK2KgigvUXMKRxccN27Nq7CwSLggwoWT3z' }, /devnet/],
  ])('fails %s', (_, change, pattern) => {
    expect(checkDeployable(carrying({ ...FIXTURE_ENV, ...change }), false).join('\n')).toMatch(pattern);
  });
});

describe('checkE2eBundle: the end-to-end suite\'s live bundle (MAINNET_E2E=1)', () => {
  const carrying = (vars) =>
    js(`${CLEAN} get(u,"/v1/quote",q);const env={BASE_URL:\`/\`,${Object.entries(vars).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}:\`${v}\``).join(',')}};`);
  // the suite's own values (e2e/live/values.json): placeholders that reach nothing
  const E2E_ENV = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'e2e', 'live', 'values.json'), 'utf8'));

  it('passes the suite\'s placeholder values, which no deployable bundle may carry', () => {
    expect(checkE2eBundle(carrying(E2E_ENV))).toEqual([]);
    expect(checkDeployable(carrying(E2E_ENV), false).join('\n')).toMatch(/placeholder/);
  });

  it('fails a bundle with real values: the suite never runs against a deployable configuration', () => {
    const found = checkE2eBundle(carrying(FIXTURE_ENV)).join('\n');
    for (const name of ['VITE_MAINNET_FADE_PROGRAM', 'VITE_MAINNET_SHARE_ACCOUNT', 'VITE_MAINNET_SWAP_API_URL', 'VITE_MAINNET_FADE_API_URL', 'VITE_MAINNET_RPC_URL']) expect(found).toMatch(name);
  });

  it.each([
    ['a placeholder host that may resolve (example.com)', { VITE_MAINNET_FADE_API_URL: 'https://fade-api.example.com' }, /VITE_MAINNET_FADE_API_URL is not a reserved .invalid host/],
    ['a real program', { VITE_MAINNET_FADE_PROGRAM: FIXTURE_ENV.VITE_MAINNET_FADE_PROGRAM }, /VITE_MAINNET_FADE_PROGRAM is not a placeholder/],
  ])('fails %s', (_, change, pattern) => {
    expect(checkE2eBundle(carrying({ ...E2E_ENV, ...change })).join('\n')).toMatch(pattern);
  });

  it('fails the stub, and a configuration without the live engine', () => {
    expect(checkE2eBundle(js(CLEAN)).join('\n')).toMatch(/it is the stub/);
    const vars = Object.entries(E2E_ENV).map(([k, v]) => `${k}:\`${v}\``).join(',');
    expect(checkE2eBundle(js(`${CLEAN} const env={${vars}};`)).join('\n')).toMatch(/does not hold the live engine/);
  });

  it('holds it to its own hosts and the allowed ones', () => {
    expect(checkE2eBundle([...carrying(E2E_ENV), ...js('const x="https://swap.fade.finance/rpc";')]).join('\n')).toMatch(/swap.fade.finance, neither/);
  });
});

describe('the URLs a mainnet bundle names', () => {
  const carrying = (vars) =>
    js(`${CLEAN} get(u,"/v1/quote",q);const env={BASE_URL:\`/\`,${Object.entries(vars).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}:\`${v}\``).join(',')}};`);

  it('passes the hosts a real bundle names: its own, the links it opens, the fonts and the wallet adapter', () => {
    const named = `const u=["https://explorer.solana.com/tx/","https://x.com/fade_labs","https://fade.finance","https://app.fade.finance","https://docs.fade.finance","https://fonts.googleapis.com/css2?family=Inter","https://solanamobile.com/wallets","https://react.dev/errors/","http://www.w3.org/2000/svg","http://localhost",\`ws://localhost:\${p}/solana-wallet\`,\`wss://\${relay}\`];`;
    expect(checkDeployable([...carrying(FIXTURE_ENV), ...js(named)], false)).toEqual([]);
  });

  it.each([
    ['the public mainnet RPC', '"https://api.mainnet-beta.solana.com"', /RPC endpoint other than Fade Swap's proxy/],
    ['a provider with its key', '"https://mainnet.helius-rpc.com/?api-key=0000"', /credential/],
    ['a provider without a key', '`https://solana-mainnet.quiknode.pro/${k}/`', /RPC endpoint other than Fade Swap's proxy/],
    ['a websocket to a provider', '"wss://mainnet.helius-rpc.com"', /RPC endpoint/],
    ['the devnet RPC', '"https://api.devnet.solana.com"', /RPC endpoint/],
    ['a host nobody configured', '"https://rpc.fixture-other.net/rpc"', /rpc.fixture-other.net, neither a configured host nor an allowed one/],
    ['Jupiter called from the page', '"https://lite-api.jup.ag/swap/v1/quote"', /lite-api.jup.ag, neither/],
    ['a local validator', '"http://localhost:8899"', /local endpoint/],
    ['a local validator by its address', '"http://127.0.0.1:8899"', /127.0.0.1, neither/],
    ['a configured host with a key in its query', '"https://swap-api.fixture-host.net/rpc?token=abc"', /credential/],
    ['CoinGecko called from the page (its market data comes through the Worker)', '"https://pro-api.coingecko.com/api/v3/simple/price"', /pro-api.coingecko.com, neither/],
    ['an image from CoinGecko', '"https://coin-images.coingecko.com/coins/images/1/small.png"', /coin-images.coingecko.com, neither/],
    ['the devnet Fade app, where a mainnet page never sends anyone', '"https://devnet.app.fade.finance"', /devnet.app.fade.finance, neither/],
  ])('fails a bundle that names %s', (_, literal, pattern) => {
    expect(checkDeployable([...carrying(FIXTURE_ENV), ...js(`const x=${literal};`)], false).join('\n')).toMatch(pattern);
  });

  it('holds the stub to the allowed hosts alone', () => {
    expect(urlFindings(js('const a="https://explorer.solana.com/tx/";'), null)).toEqual([]);
    // the "Data by Coingecko API" attribution, a link the buyer may open
    expect(urlFindings(js('const a="https://www.coingecko.com";'), null)).toEqual([]);
    expect(checkDeployable(js(`${CLEAN} const r="https://swap-api.fixture-host.net/rpc";`), true).join('\n')).toMatch(/neither a configured host/);
  });

  it('reads the page too: a provider named in index.html fails', () => {
    const html = [{ name: 'index.html', text: '<link rel="preconnect" href="https://mainnet.helius-rpc.com">' }];
    expect(checkDeployable([...carrying(FIXTURE_ENV), ...html], false).join('\n')).toMatch(/RPC endpoint/);
  });
});

describe('verbose console output, in every build', () => {
  for (const call of ['console.log', 'console.info', 'console.debug', 'console.trace'])
    for (const network of ['mainnet', 'devnet'])
      it(`refuses ${call} in a ${network} bundle`, () => {
        expect(checkBundle([{ name: 'a.js', text: `${call}("wallet session",a);` }], network)).toEqual([`a.js: calls ${call}: no build logs as it runs`]);
      });
  it('lets warnings and errors through', () => {
    expect(checkBundle([{ name: 'a.js', text: 'console.warn("x");console.error("y");' }], 'devnet')).toEqual([]);
  });
});

describe('checkBundle on a devnet bundle', () => {
  it('lets devnet copy, the faucet, the wallet check and points through', () => {
    const code = `${CLEAN} jsx("button",{children:"DEVNET"});fetch("/fade-api/v1/faucet");const w="/wallet-check";const n=\`+\${p} points\`;`;
    expect(checkBundle(js(code), 'devnet')).toEqual([]);
  });

  it("refuses the mainnet Fade app's link, and lets the devnet one through", () => {
    expect(checkBundle(js(`${CLEAN} const u="https://app.fade.finance";`), 'devnet')).toEqual(['assets/index.js: mainnet-only https://app.fade.finance']);
    expect(checkBundle(js(`${CLEAN} const u="https://devnet.app.fade.finance";`), 'devnet')).toEqual([]);
  });

  it('still fails on the simulated engine and its stats', () => {
    const found = checkBundle(js(`${CLEAN} const e={kind:"simulated",sentBackUsdc:18300};`), 'devnet');
    expect(found.join('\n')).toMatch(/simulated/);
    expect(found.join('\n')).toMatch(/18300/);
  });
});

// The real builds, so the check is held against what Vite actually emits. Hermetic: no mainnet
// value or stub request of the shell reaches them.
describe('the real bundles', () => {
  const root = mkdtempSync(join(tmpdir(), 'swap-bundle-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const web = join(import.meta.dirname, '..');
  const shell = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('VITE_MAINNET_') && !['MAINNET_STUB', 'MAINNET_VALUES', 'FADE_IDL'].includes(k)));
  // the pinned IDL stands for Fade's own: the build compares their interfaces
  const PINNED_IDL = join(web, '..', '..', 'packages', 'fade', 'idl', 'fade.json');
  let n = 0;
  /** A values file holding `values` (FIXTURE_ENV by default), as mainnet-values.json does. */
  const valuesFile = (values = FIXTURE_ENV) => {
    const f = join(root, `values-${n++}.json`);
    writeFileSync(f, JSON.stringify(values));
    return f;
  };
  const configured = (values) => ({ MAINNET_VALUES: valuesFile(values), FADE_IDL: PINNED_IDL });
  const build = (network, outDir, extra = {}) =>
    spawnSync('pnpm', ['exec', 'vite', 'build', '--logLevel', 'error', '--outDir', outDir, '--emptyOutDir'], {
      cwd: web,
      // the production mode's libraries, as `pnpm build:mainnet` gets them (vitest sets NODE_ENV=test)
      env: { ...shell, NODE_ENV: 'production', VITE_FADE_NETWORK: network, ...extra },
      encoding: 'utf8',
    });
  const cli = (dist, extra = {}) =>
    spawnSync('node', ['scripts/check-bundle.mjs', dist], { cwd: web, env: { ...shell, VITE_FADE_NETWORK: 'mainnet', ...extra }, encoding: 'utf8' });

  it('a mainnet stub build is clean but not deployable, and the devnet build would fail as mainnet', () => {
    const mainnet = join(root, 'mainnet');
    expect(build('mainnet', mainnet, { MAINNET_STUB: '1' }).status).toBe(0);
    expect(checkBundle(readDist(mainnet), 'mainnet')).toEqual([]);
    expect(checkDeployable(readDist(mainnet), true)).toEqual([]);
    expect(checkDeployable(readDist(mainnet), false).join('\n')).toMatch(/not deployable/);

    // the command line: the stub passes only as the stub, and a failed check removes the bundle
    expect(cli(mainnet, { MAINNET_STUB: '1' }).status).toBe(0);
    const copy = join(root, 'mainnet-copy');
    cpSync(mainnet, copy, { recursive: true });
    const r = cli(copy);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/not deployable/);
    expect(existsSync(copy)).toBe(false);

    const devnet = join(root, 'devnet');
    expect(build('devnet', devnet).status).toBe(0);
    expect(checkBundle(readDist(devnet), 'devnet')).toEqual([]);
    const asMainnet = checkBundle(readDist(devnet), 'mainnet').join('\n');
    for (const s of [/devnet-only/, /faucet/, /wallet-check/, /"DEVNET"/, /points/]) expect(asMainnet).toMatch(s);
    // and the mainnet build would fail as devnet: it links to the mainnet Fade app
    expect(checkBundle(readDist(mainnet), 'devnet').join('\n')).toMatch(/mainnet-only https:\/\/app\.fade\.finance/);
  }, 180_000);

  it('a configured mainnet build is clean and deployable, and not the stub', () => {
    const out = join(root, 'configured');
    const r = build('mainnet', out, configured());
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(checkBundle(readDist(out), 'mainnet')).toEqual([]);
    expect(checkDeployable(readDist(out), false)).toEqual([]);
    expect(checkDeployable(readDist(out), true).join('\n')).toMatch(/not the stub/);
    expect(cli(out).status).toBe(0);
    expect(cli(out, { MAINNET_STUB: '1' }).status).not.toBe(0);
  }, 120_000);

  it('refuses a mainnet build without its configuration unless the stub is asked for', () => {
    // a values file that leaves a value empty, as mainnet-values.json did before the founders gave the share account
    const r = build('mainnet', join(root, 'unconfigured'), { MAINNET_VALUES: valuesFile({ ...FIXTURE_ENV, VITE_MAINNET_SHARE_ACCOUNT: '' }), FADE_IDL: PINNED_IDL });
    expect(r.status).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(/mainnet build without its configuration: mainnet-values.json leaves VITE_MAINNET_SHARE_ACCOUNT empty/);
  }, 60_000);

  it('builds the committed mainnet-values.json into a clean, deployable bundle', () => {
    const out = join(root, 'committed');
    const r = build('mainnet', out, { FADE_IDL: PINNED_IDL });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(checkBundle(readDist(out), 'mainnet')).toEqual([]);
    expect(checkDeployable(readDist(out), false)).toEqual([]);
  }, 120_000);

  it('takes the mainnet values from the values file only, never from the shell', () => {
    const out = join(root, 'shell');
    const r = build('mainnet', out, { ...configured(), VITE_MAINNET_RPC_URL: 'https://swap-api.fixture-host.net/rpc' });
    expect(r.status).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(/VITE_MAINNET_RPC_URL set outside mainnet-values.json/);
    expect(existsSync(out)).toBe(false);
    const stub = build('mainnet', join(root, 'shell-stub'), { MAINNET_STUB: '1', VITE_MAINNET_FADE_PROGRAM: FIXTURE_ENV.VITE_MAINNET_FADE_PROGRAM });
    expect(stub.status).not.toBe(0);
  }, 60_000);

  it('refuses a values file that names another key, or leaves a name out', () => {
    const extra = build('mainnet', join(root, 'extra'), { MAINNET_VALUES: valuesFile({ ...FIXTURE_ENV, VITE_MAINNET_RPC_KEY: 'x' }), FADE_IDL: PINNED_IDL });
    expect(extra.stderr + extra.stdout).toMatch(/names VITE_MAINNET_RPC_KEY, which the build does not read/);
    const { VITE_MAINNET_RPC_URL: _, ...less } = FIXTURE_ENV;
    const lacking = build('mainnet', join(root, 'lacking'), { MAINNET_VALUES: valuesFile(less), FADE_IDL: PINNED_IDL });
    expect(lacking.stderr + lacking.stdout).toMatch(/lacks VITE_MAINNET_RPC_URL/);
  }, 60_000);

  it('refuses a mainnet build without Fade\'s IDL, or with one whose interface differs from the pinned one', () => {
    const none = build('mainnet', join(root, 'no-idl'), { MAINNET_VALUES: valuesFile() });
    expect(none.status).not.toBe(0);
    expect(none.stderr + none.stdout).toMatch(/without FADE_IDL/);
    // Fade's IDL one argument further: the open_entry the client builds is no longer the program's
    const idl = JSON.parse(readFileSync(PINNED_IDL, 'utf8'));
    idl.instructions.find((i) => i.name === 'open_entry').args.push({ name: 'extra', type: 'u8' });
    const theirs = join(root, 'fade-idl.json');
    writeFileSync(theirs, JSON.stringify(idl));
    const out = join(root, 'other-idl');
    const r = build('mainnet', out, { MAINNET_VALUES: valuesFile(), FADE_IDL: theirs });
    expect(r.status).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(/instructions: open_entry differs/);
    expect(existsSync(out)).toBe(false);
  }, 60_000);

  it('refuses a mainnet build with placeholder values before writing it', () => {
    const out = join(root, 'placeholder');
    const r = build('mainnet', out, configured({ ...FIXTURE_ENV, VITE_MAINNET_SWAP_API_URL: 'https://swap.example.invalid', VITE_MAINNET_RPC_URL: 'https://swap.example.invalid/rpc' }));
    expect(r.status).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(/placeholder host/);
    expect(existsSync(out)).toBe(false);
  }, 60_000);

  it('builds the end-to-end bundle from the suite\'s placeholder values only, into its own directory, never deployable', () => {
    const out = join(root, 'e2e');
    const r = build('mainnet', out, { MAINNET_E2E: '1' });
    expect(r.status, r.stderr).toBe(0);
    expect(checkBundle(readDist(out), 'mainnet')).toEqual([]);
    expect(checkE2eBundle(readDist(out))).toEqual([]);
    expect(checkDeployable(readDist(out), false).join('\n')).toMatch(/placeholder/);
    expect(cli(out, { MAINNET_E2E: '1' }).status).toBe(0);
    // the command line without MAINNET_E2E judges it as a deployable bundle: refused and removed
    const copy = join(root, 'e2e-copy');
    cpSync(out, copy, { recursive: true });
    expect(cli(copy).status).not.toBe(0);
    expect(existsSync(copy)).toBe(false);
    // never another values file, never Fade's IDL, never with the stub
    for (const extra of [configured(), { MAINNET_STUB: '1' }]) {
      const refused = build('mainnet', join(root, 'e2e-refused'), { MAINNET_E2E: '1', ...extra });
      expect(refused.status).not.toBe(0);
      expect(existsSync(join(root, 'e2e-refused'))).toBe(false);
    }
  }, 120_000);

  it('refuses to build the simulated engine', () => {
    const r = build('simulated', join(root, 'simulated'));
    expect(r.status).not.toBe(0);
    expect(r.stderr + r.stdout).toMatch(/dev server only/);
  }, 60_000);
});
