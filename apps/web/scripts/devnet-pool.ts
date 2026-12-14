// Creates Fade Swap's devnet pool once (src/engine/devnet/pool.ts): the dSOL mint, a constant-
// product pool of devnet USDC against dSOL on SPL Token Swap, funded from the keypair's USDC, all
// in one v1 transaction, simulated before it is sent. Prints the addresses to put in DEVNET_POOL.
//
//   SWAPBACK_DEVNET_KEY=<keypair JSON> pnpm --filter @swapback/web devnet:pool <usdc> <dsol> [send]
//
// Devnet only. The keypair (dSOL's mint authority) never leaves the machine and is never printed.
import { readFileSync } from 'node:fs';
import {
  AccountRole,
  appendTransactionMessageInstructions,
  compileTransaction,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createTransactionMessage,
  generateKeyPairSigner,
  getAddressEncoder,
  getProgramDerivedAddress,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransaction,
  type Address,
  type Instruction,
} from '@solana/kit';
import { SYSTEM_PROGRAM, TOKEN_PROGRAM } from '@swapback/fade';
import { createAtaIdempotent, LOADED_ACCOUNTS_DATA_LIMIT } from '../src/engine/compose';
import { findAta } from '../src/engine/fade/state';
import { DEVNET } from '../src/engine/devnet/network';
import { TOKEN_SWAP_FEE_OWNER, TOKEN_SWAP_PROGRAM, poolAuthority } from '../src/engine/devnet/pool';

const keyPath = process.env.SWAPBACK_DEVNET_KEY;
if (!keyPath) throw new Error('set SWAPBACK_DEVNET_KEY to a devnet keypair file');
const [usdcArg = '1800', dsolArg = '12', send] = process.argv.slice(2);
const payer = await createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(readFileSync(keyPath, 'utf8'))));
const rpc = createSolanaRpc(DEVNET.rpcUrl);

const u64 = (v: bigint) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, v, true);
  return b;
};
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) (out.set(p, at), (at += p.length));
  return out;
};
const addr = (a: Address) => new Uint8Array(getAddressEncoder().encode(a));
const rent = async (space: number) => await rpc.getMinimumBalanceForRentExemption(BigInt(space)).send();

const createAccount = (newAccount: Address, lamports: bigint, space: number, owner: Address): Instruction => ({
  programAddress: SYSTEM_PROGRAM,
  accounts: [
    { address: payer.address, role: AccountRole.WRITABLE_SIGNER },
    { address: newAccount, role: AccountRole.WRITABLE_SIGNER },
  ],
  data: cat(new Uint8Array([0, 0, 0, 0]), u64(lamports), u64(BigInt(space)), addr(owner)),
});
const initializeMint2 = (mint: Address, decimals: number, authority: Address): Instruction => ({
  programAddress: TOKEN_PROGRAM,
  accounts: [{ address: mint, role: AccountRole.WRITABLE }],
  data: cat(new Uint8Array([20, decimals]), addr(authority), new Uint8Array([0])),
});
const mintTo = (mint: Address, to: Address, amount: bigint): Instruction => ({
  programAddress: TOKEN_PROGRAM,
  accounts: [
    { address: mint, role: AccountRole.WRITABLE },
    { address: to, role: AccountRole.WRITABLE },
    { address: payer.address, role: AccountRole.READONLY_SIGNER },
  ],
  data: cat(new Uint8Array([7]), u64(amount)),
});
const transfer = (from: Address, to: Address, amount: bigint): Instruction => ({
  programAddress: TOKEN_PROGRAM,
  accounts: [
    { address: from, role: AccountRole.WRITABLE },
    { address: to, role: AccountRole.WRITABLE },
    { address: payer.address, role: AccountRole.READONLY_SIGNER },
  ],
  data: cat(new Uint8Array([3]), u64(amount)),
});

const dsolMint = await generateKeyPairSigner();
const poolMint = await generateKeyPairSigner();
const swap = await generateKeyPairSigner();
const authority = await poolAuthority(swap.address);
const [, bump] = await getProgramDerivedAddress({ programAddress: TOKEN_SWAP_PROGRAM, seeds: [getAddressEncoder().encode(swap.address)] });
const usdcReserve = await findAta(authority, DEVNET.usdcMint);
const dsolReserve = await findAta(authority, dsolMint.address);
const fee = await findAta(TOKEN_SWAP_FEE_OWNER, poolMint.address);
const lp = await findAta(payer.address, poolMint.address);
const myUsdc = await findAta(payer.address, DEVNET.usdcMint);

// fees as the program's production constraint requires: 0.25 % trade, 0.05 % owner, 20 % host
const fees = [25n, 10_000n, 5n, 10_000n, 0n, 0n, 20n, 100n];
const initialize: Instruction = {
  programAddress: TOKEN_SWAP_PROGRAM,
  accounts: [
    { address: swap.address, role: AccountRole.WRITABLE },
    { address: authority, role: AccountRole.READONLY },
    { address: usdcReserve, role: AccountRole.READONLY },
    { address: dsolReserve, role: AccountRole.READONLY },
    { address: poolMint.address, role: AccountRole.WRITABLE },
    { address: fee, role: AccountRole.READONLY },
    { address: lp, role: AccountRole.WRITABLE },
    { address: TOKEN_PROGRAM, role: AccountRole.READONLY },
  ],
  // the version Solana deploys on devnet takes the authority's bump first
  data: cat(new Uint8Array([0, bump]), ...fees.map(u64), new Uint8Array([0]), new Uint8Array(32)),
};

const ixs = [
  createAccount(dsolMint.address, await rent(82), 82, TOKEN_PROGRAM),
  initializeMint2(dsolMint.address, 9, payer.address),
  createAccount(poolMint.address, await rent(82), 82, TOKEN_PROGRAM),
  initializeMint2(poolMint.address, 2, authority),
  createAccount(swap.address, await rent(324), 324, TOKEN_SWAP_PROGRAM),
  createAtaIdempotent(payer.address, usdcReserve, authority, DEVNET.usdcMint),
  createAtaIdempotent(payer.address, dsolReserve, authority, dsolMint.address),
  createAtaIdempotent(payer.address, fee, TOKEN_SWAP_FEE_OWNER, poolMint.address),
  createAtaIdempotent(payer.address, lp, payer.address, poolMint.address),
  transfer(myUsdc, usdcReserve, BigInt(Math.round(Number(usdcArg) * 1e6))),
  mintTo(dsolMint.address, dsolReserve, BigInt(Math.round(Number(dsolArg) * 1e9))),
  initialize,
];
const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
const message = setTransactionMessageConfig(
  { computeUnitLimit: 400_000, loadedAccountsDataSizeLimit: LOADED_ACCOUNTS_DATA_LIMIT, priorityFeeLamports: 4_000n },
  pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayer(payer.address, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  ),
);
const tx = await signTransaction([payer.keyPair, dsolMint.keyPair, poolMint.keyPair, swap.keyPair], compileTransaction(message));
const wire = getBase64EncodedWireTransaction(tx);
const sim = await rpc.simulateTransaction(wire, { encoding: 'base64', commitment: 'confirmed' }).send();
const j = (o: unknown) => JSON.stringify(o, (_, x) => (typeof x === 'bigint' ? x.toString() : x));
console.log(`simulation: ${sim.value.err ? j(sim.value.err) : 'ok'}, ${sim.value.unitsConsumed} CU`);
if (sim.value.err) {
  console.log((sim.value.logs ?? []).join('\n'));
  process.exit(1);
}
console.log(j({ swap: swap.address, dsolMint: dsolMint.address, poolMint: poolMint.address, fee, authority, usdcReserve, dsolReserve }));
if (send === 'send') {
  const sig = await rpc.sendTransaction(wire, { encoding: 'base64', skipPreflight: true }).send();
  console.log(`sent: ${sig}`);
}
