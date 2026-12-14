// Opens Fade entries on devnet from a local keypair, composed, verified and followed by the same
// code as the app (src/engine): the buyer as his own integrator, the commit-reveal route, cost 1 %
// of the swap value, then the result from the keeper's wallet history. With `swap`, each entry
// rides in the same transaction as a swap on Fade Swap's devnet pool (src/engine/devnet/pool.ts).
//
//   SWAPBACK_DEVNET_KEY=<keypair JSON> pnpm --filter @swapback/web devnet:entry [value-usdc] [shape] [v0|v1] [count]
//   SWAPBACK_DEVNET_KEY=<keypair JSON> pnpm --filter @swapback/web devnet:entry swap <usdc|dsol> <amount> [shape] [v0|v1] [count]
//
// Devnet only. The keypair never leaves the machine and is never printed.
import { readFileSync } from 'node:fs';
import {
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  getBase64EncodedWireTransaction,
  getTransactionDecoder,
  signTransaction,
  type Signature,
} from '@solana/kit';
import { toBase, usdc } from '../src/engine/entryPlan';
import { DEVNET } from '../src/engine/devnet/network';
import { followEntry } from '../src/engine/fade/follow';
import { prepareEntry } from '../src/engine/devnet/prepare';
import { poolSide, quoteOut, readReserves } from '../src/engine/devnet/pool';
import { verifySigned } from '../src/engine/verify';
import type { ShapeId } from '../src/engine/rewards';

const keyPath = process.env.SWAPBACK_DEVNET_KEY;
if (!keyPath) throw new Error('set SWAPBACK_DEVNET_KEY to a devnet keypair file');
const args = process.argv.slice(2);
const swapMode = args[0] === 'swap';
const [payArg, amountArg] = swapMode ? args.slice(1, 3) : [];
const [valueArg = '100', shapeArg = 'tenth', versionArg = 'v0', countArg = '1'] = swapMode ? ['0', ...args.slice(3)] : args;
const version = versionArg === 'v1' ? 1 : 0;
const SLIPPAGE_BPS = 50n;

/** The swap on the devnet pool and the value its entry covers: the USDC paid in, or the minimum USDC out. */
const poolPlan = async () => {
  const r = await readReserves(rpc);
  if (payArg === 'usdc') {
    const amountIn = toBase(Number(amountArg));
    const out = quoteOut(amountIn, r.usdc, r.dsol);
    return { side: poolSide({ direction: 'usdcToDsol', amountIn, minimumOut: (out * (10_000n - SLIPPAGE_BPS)) / 10_000n }), value: amountIn, label: `${amountArg} USDC to dSOL` };
  }
  const amountIn = BigInt(Math.round(Number(amountArg) * 1e9));
  const minimumOut = (quoteOut(amountIn, r.dsol, r.usdc) * (10_000n - SLIPPAGE_BPS)) / 10_000n;
  return { side: poolSide({ direction: 'dsolToUsdc', amountIn, minimumOut }), value: minimumOut, label: `${amountArg} dSOL to USDC` };
};

const signer = await createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(readFileSync(keyPath, 'utf8'))));
const buyer = signer.address;
const rpc = createSolanaRpc(DEVNET.rpcUrl);

const j = (o: unknown) => JSON.stringify(o, (_, x) => (typeof x === "bigint" ? x.toString() : x));

const confirm = async (sig: Signature) => {
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 2_000));
    const { value } = await rpc.getSignatureStatuses([sig]).send();
    const s = value[0];
    if (s?.err) throw new Error(`failed on chain: ${j(s.err)}`);
    if (s?.confirmationStatus === 'confirmed' || s?.confirmationStatus === 'finalized') return;
  }
  throw new Error('not confirmed in 60 s');
};

for (let n = 0; n < Number(countArg); n++) {
  const pool = swapMode ? await poolPlan() : null;
  const prepared = await prepareEntry(rpc, buyer, {
    value: pool ? pool.value : toBase(Number(valueArg)),
    shape: shapeArg as ShapeId,
    version,
    side: pool?.side,
  });
  if (!prepared.ok) throw new Error(`refused: ${prepared.refusal} (${prepared.detail})`);
  const { composed, expected, plan, entry } = prepared;
  const signed = await signTransaction([signer.keyPair], getTransactionDecoder().decode(composed.wire));
  const wire = getBase64EncodedWireTransaction(signed);
  const after = await verifySigned(new Uint8Array(Buffer.from(wire, 'base64')), composed, expected);
  if (!after.ok) throw new Error(`verifier after signing: ${after.reason}`);
  const sim = await rpc.simulateTransaction(wire, { encoding: 'base64', commitment: 'confirmed' }).send();
  if (sim.value.err) throw new Error(`simulation: ${j(sim.value.err)}\n${(sim.value.logs ?? []).join('\n')}`);
  const sig = await rpc.sendTransaction(wire, { encoding: 'base64', skipPreflight: true }).send();
  console.log(
    `${pool ? `swap ${pool.label} with its ` : ''}open v${version}: ${sig} entry ${entry} cost ${usdc(plan.cost)} USDC, ${plan.shape} (${plan.adjusted}), 1 in ${plan.odds}, ` +
      `${composed.bytes}/${composed.byteLimit} bytes, ${composed.accounts} accounts, ${sim.value.unitsConsumed} CU`,
  );
  await confirm(sig);
  const t0 = Date.now();
  const result = await followEntry(DEVNET.apiUrl, buyer, entry, { everyMs: 4_000, tries: 30 });
  if (!result) console.log('  no result in the wallet history yet');
  else
    console.log(
      `  result after ${((Date.now() - t0) / 1000).toFixed(0)} s: ${result.end.kind}` +
        `${result.end.kind === 'rewarded' ? ` ${usdc(result.end.reward)} USDC` : ''} ${result.end.signature}`,
    );
}
