// M4: which accounts of the recorded M4 routes (src/engine/live/fixtures/m4) are programs, read
// read-only on mainnet (`getMultipleAccounts`, no data), so that `m4.test.ts` knows what the
// preflight would refuse (a route program outside `jupiterPrograms.ts`). Written to
// fixtures/m4/executable.json. Sends nothing; one call per 100 accounts, 3 seconds apart.
//
//   pnpm --filter @swapback/web exec tsx scripts/m4-programs.ts [rpc-url]
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';

const RPC = process.argv[2] ?? 'https://api.mainnet-beta.solana.com';
const DIR = new URL('../src/engine/live/fixtures/m4/', import.meta.url);
type RawIx = { programId: string; accounts: { pubkey: string }[] };

const addresses = new Set<string>();
for (const f of readdirSync(DIR)) {
  if (!f.endsWith('.json') || ['prices.json', 'table.json', 'executable.json'].includes(f)) continue;
  const { status, body } = JSON.parse(readFileSync(new URL(f, DIR), 'utf8')) as { status: number; body: Record<string, unknown> };
  if (status !== 200) continue;
  const ixs = [...((body.setupInstructions as RawIx[]) ?? []), body.swapInstruction as RawIx, ...(body.cleanupInstruction ? [body.cleanupInstruction as RawIx] : [])];
  for (const ix of ixs) {
    addresses.add(ix.programId);
    for (const a of ix.accounts) addresses.add(a.pubkey);
  }
}
const all = [...addresses].sort();
const executable: string[] = [];
for (let i = 0; i < all.length; i += 100) {
  if (i > 0) await new Promise((r) => setTimeout(r, 3_000));
  const batch = all.slice(i, i + 100);
  const res = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getMultipleAccounts', params: [batch, { encoding: 'base64', dataSlice: { offset: 0, length: 0 } }] }),
  });
  const json = (await res.json()) as { result?: { value: ({ executable: boolean } | null)[] }; error?: unknown };
  if (!json.result) throw new Error(`RPC refused: ${JSON.stringify(json.error).slice(0, 200)}`);
  json.result.value.forEach((v, j) => {
    if (v?.executable) executable.push(batch[j]);
  });
  console.log(`${Math.min(i + 100, all.length)} of ${all.length} read`);
}
writeFileSync(
  new URL('executable.json', DIR),
  `${JSON.stringify({ recordedAt: new Date().toISOString().slice(0, 10), note: `read-only getMultipleAccounts (dataSlice 0) on mainnet of the ${all.length} accounts the M4 routes name: the executable ones`, executable: executable.sort() }, null, 2)}\n`,
);
