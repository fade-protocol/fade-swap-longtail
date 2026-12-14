// M4 (docs/architecture.md §13, docs/m4-measurements.md): records Jupiter's `/swap/v2/build`
// answers read-only from mainnet, keyless, in the Worker's exact shape (`apps/api` `build`: the
// excluded venues, `wrapAndUnwrapSol`, v1) and under the ephemeral authority (§5): the taker a fresh
// random address that holds nothing, the output sent to the fixtures' buyer's own account. Each
// answer is written once to `src/engine/live/fixtures/m4/`, never overwritten, for
// `src/engine/live/m4.test.ts` to compose and size offline.
//
//   pnpm --filter @swapback/web exec tsx scripts/m4-record.ts <IN>:<OUT>:<USD>[:<maxAccounts>[:v0]] ...
//
// Symbols are the ones in `fixtures/m4/prices.json` (recorded with the run). One call every 13
// seconds at most, under the build route's keyless limit (5 a minute, read on 7 December 2026). Sends nothing, signs nothing, needs no key;
// with JUPITER_API_KEY set, the key goes in its header (never printed) and the base URL stays
// api.jup.ag.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { address, generateKeyPairSigner } from '@solana/kit';
import { findAta } from '../src/engine/fade/state';
/** The Worker's excluded venues (`apps/api/src/handler.ts` `EXCLUDED_DEXES`), as it sends them. */
const EXCLUDED_DEXES = ['Pump.fun Amm', 'Pump.fun', 'Manifest', 'Phoenix', 'OpenBook V2'];

const BASE = 'https://api.jup.ag';
/** The fixtures' buyer (`testing.ts` `TAKER`): a fresh random address that holds nothing. */
const BUYER = address('321eh8it77bybx3eE5usWnpao99dhNKbgkkFxSh638fo');
const DIR = new URL('../src/engine/live/fixtures/m4/', import.meta.url);
const GAP_MS = 13_000;

interface Priced { mint: string; decimals: number; usdPrice: number }
const prices = JSON.parse(readFileSync(new URL('prices.json', DIR), 'utf8')) as { symbols: Record<string, Priced> };

const amountOf = (t: Priced, usd: number): bigint => {
  const units = (usd / t.usdPrice) * 10 ** t.decimals;
  // three significant digits: a round amount, the size it stands for within 1 %
  const p = 10 ** Math.max(0, Math.floor(Math.log10(units)) - 2);
  return BigInt(Math.round(units / p) * p);
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const main = async () => {
  mkdirSync(DIR, { recursive: true });
  const asks = process.argv.slice(2);
  if (asks.length === 0) throw new Error('usage: m4-record.ts <IN>:<OUT>:<USD>[:<maxAccounts>[:v0]] ...');
  let first = true;
  for (const a of asks) {
    const [inSym, outSym, usdText, maText, versionText] = a.split(':');
    const v0 = versionText === 'v0';
    const tIn = prices.symbols[inSym];
    const tOut = prices.symbols[outSym];
    if (!tIn || !tOut) throw new Error(`unknown symbol in ${a}`);
    const usd = Number(usdText);
    const maxAccounts = Number(maText ?? '40');
    const name = `${inSym}-${outSym}-${usd}-ma${maxAccounts}${v0 ? '-v0' : ''}`.toLowerCase();
    const file = new URL(`${name}.json`, DIR);
    if (existsSync(file)) {
      console.log(`${name}: recorded already`);
      continue;
    }
    if (!first) await sleep(GAP_MS);
    first = false;
    const taker = (await generateKeyPairSigner()).address;
    const destination = await findAta(BUYER, address(tOut.mint));
    const q = new URLSearchParams({
      inputMint: tIn.mint,
      outputMint: tOut.mint,
      amount: String(amountOf(tIn, usd)),
      slippageBps: '50',
      maxAccounts: String(maxAccounts),
      taker,
      transactionVersion: v0 ? '0' : '1',
      wrapAndUnwrapSol: 'true',
      excludeDexes: EXCLUDED_DEXES.join(','),
      destinationTokenAccount: destination,
    });
    const url = `${BASE}/swap/v2/build?${q}`;
    const key = process.env.JUPITER_API_KEY;
    const res = await fetch(url, { headers: key ? { 'x-api-key': key } : {} });
    const text = await res.text();
    console.log(`${name}: ${res.status} (rate limit left ${res.headers.get('x-ratelimit-remaining') ?? '?'})`);
    if (res.status === 429) throw new Error('Jupiter answered 429: stop');
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text.slice(0, 500) };
    }
    writeFileSync(
      file,
      `${JSON.stringify({
        recordedAt: new Date().toISOString().slice(0, 10),
        request: `GET ${url}`,
        note: `keyless, read-only; ${usd} USD of ${inSym} to ${outSym}; the taker a fresh random address that holds nothing (the ephemeral authority), the destination the fixtures' buyer ${BUYER.slice(0, 6)}…'s own account of the output mint`,
        status: res.status,
        body,
      })}\n`,
    );
  }
};

await main();
