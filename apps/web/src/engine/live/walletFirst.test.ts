// The wallet signs first, the swap authority T last (10 December 2026): the bytes a wallet returns
// for a swap under T, held to an explicit allowlist (`verifyWalletFirst`, docs/architecture.md §5,
// "After signing"), then T's signature over them as they are (`signAsAuthority`). Each change a
// wallet may make is accepted, alone and together as Phantom makes them (a refreshed blockhash, its
// own priority fee and limits, Lighthouse assertions naming T), and the bytes sent are the wallet's
// with T's 64 bytes added; every other change is refused with its code, and T signs nothing.
import { describe, expect, it, vi } from 'vitest';
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage,
  decompileTransactionMessage,
  generateKeyPairSigner,
  getBase58Decoder,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  getTransactionEncoder,
  partiallySignTransaction,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
  verifySignature,
  type Address,
  type Blockhash,
  type Instruction,
  type KeyPairSigner,
  type SignatureBytes,
  type TransactionMessage,
  type V1TransactionConfig,
} from '@solana/kit';
import { signAsAuthority } from '../authority';
import { LOADED_ACCOUNTS_DATA_LIMIT, compose, computeUnitLimit, computeUnitPrice, type LookupTables } from '../compose';
import {
  LIGHTHOUSE_LOADED_BYTES,
  LIGHTHOUSE_PROGRAM,
  LIGHTHOUSE_UNITS_PER_INSTRUCTION,
  MAX_COMPUTE_UNITS,
  MAX_MICRO_LAMPORTS,
  MAX_WALLET_PRIORITY_FEE_LAMPORTS,
  maxPriorityFee,
  verifyBudget,
  verifyWalletFirst,
  walletFloors,
  type BudgetFloors,
  type WalletChecked,
} from '../verify';
import { AUTHORITY_CLEANUP_UNITS, budgetFloorsOf } from './engine';
import { JUPITER_PROGRAM } from './jupiterCheck';
import { authorityScenario } from './testing';

const SYSTEM = address('11111111111111111111111111111111');
const MEMO = address('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const COMPUTE_BUDGET = address('ComputeBudget111111111111111111111111111111');
const TOKEN = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const STRANGER_PROGRAM = address('9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin');
const ATTACKER = address('7aDTsspkQNGKmrexAN7FLx9oxU3iPczSSvHNggyuqYkR');
const b58 = getBase58Decoder();
/** The blockhash a wallet refreshed the one built with: any other recent one. */
const REFRESHED = b58.decode(new Uint8Array(32).fill(7)) as Blockhash;
const FLOORS: BudgetFloors = { computeUnits: 300_000, loadedAccountsData: 400_000 };

const keys = async () => ({ buyer: await generateKeyPairSigner(), T: await generateKeyPairSigner() });
type Keys = Awaited<ReturnType<typeof keys>>;
const who = (k: Keys) => ({ buyer: k.buyer.address, authority: k.T.address });
type Built = { version: 0 | 1; wire: Uint8Array; messageBytes: Uint8Array; lookupTables?: LookupTables | null; config?: V1TransactionConfig | null };

/**
 * A recorded route under T (live/testing.ts), composed as the live engine composes it: v1, its
 * budget in the header. Jupiter's JUP route names 63 accounts, the most of the recordings: room
 * for one more (Lighthouse's); the SOL route (31) where a test adds two.
 */
const live = async (name: 'build-usdc-jup-authority-v1' | 'build-usdc-sol-authority-v1' = 'build-usdc-jup-authority-v1') => {
  const k = await keys();
  const s = await authorityScenario(name, k.buyer.address, k.T.address);
  const c = await compose(s.input);
  return { k, c };
};

const lighthouse = (account: Address, role: AccountRole = AccountRole.READONLY, data = [11, 0, 1, 2]): Instruction => ({
  programAddress: LIGHTHOUSE_PROGRAM,
  accounts: [{ address: account, role }],
  data: new Uint8Array(data),
});
const transfer = (from: Address, to: Address, lamports: bigint): Instruction => {
  const data = new Uint8Array(12);
  const v = new DataView(data.buffer);
  v.setUint32(0, 2, true);
  v.setBigUint64(4, lamports, true);
  return { programAddress: SYSTEM, accounts: [{ address: from, role: AccountRole.WRITABLE_SIGNER }, { address: to, role: AccountRole.WRITABLE }], data };
};

type Change = {
  instructions?: (ixs: Instruction[]) => Instruction[];
  blockhash?: Blockhash;
  config?: V1TransactionConfig;
  feePayer?: Address;
  version?: 0 | 1;
  tables?: Record<Address, Address[]>;
};
/** The message built, read back as a wallet reads it and changed as `ch` says, then compiled: what a wallet would sign. */
const changed = (built: Built, ch: Change = {}) => {
  const m = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(built.messageBytes)) as TransactionMessage & {
    feePayer: { address: Address };
    lifetimeConstraint: { blockhash: Blockhash };
    instructions: readonly Instruction[];
    config?: V1TransactionConfig;
  };
  const version = ch.version ?? built.version;
  let out = pipe(
    createTransactionMessage({ version }) as TransactionMessage,
    (x) => setTransactionMessageFeePayer(ch.feePayer ?? m.feePayer.address, x),
    (x) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: ch.blockhash ?? m.lifetimeConstraint.blockhash, lastValidBlockHeight: 100n }, x),
    (x) => appendTransactionMessageInstructions(ch.instructions ? ch.instructions([...m.instructions]) : m.instructions, x),
  );
  if (version === 1) out = setTransactionMessageConfig({ ...m.config, ...ch.config }, out as typeof out & { version: 1 });
  if (ch.tables) out = compressTransactionMessageUsingAddressLookupTables(out as typeof out & { version: 0 }, ch.tables) as typeof out;
  return compileTransaction(out);
};
/** What the wallet returns: `tx` with its own signature, every other slot as it was (empty). */
const walletSigns = async (tx: ReturnType<typeof compileTransaction>, buyer: KeyPairSigner) =>
  new Uint8Array(getTransactionEncoder().encode(await partiallySignTransaction([buyer.keyPair], tx)));
const returnedFor = async (built: Built, k: Keys, ch: Change = {}) => walletSigns(changed(built, ch), k.buyer);
/** `wire` with `who`'s slot set to `sig` (null empties it): a wallet's hand-edit of the signatures. */
const withSlot = (wire: Uint8Array, slot: Address, sig: Uint8Array | null) => {
  const tx = getTransactionDecoder().decode(wire);
  return new Uint8Array(getTransactionEncoder().encode({ ...tx, signatures: { ...tx.signatures, [slot]: sig as SignatureBytes | null } }));
};
/** A v1 wire from message bytes no builder would make: the message, then its signature slots in the header's order. */
const v1Wire = (messageBytes: Uint8Array, slots: (Uint8Array | null)[]) => {
  const out = new Uint8Array(messageBytes.length + 64 * slots.length);
  out.set(messageBytes);
  slots.forEach((s, i) => s && out.set(s, messageBytes.length + 64 * i));
  return out;
};
/** The compiled message built, edited as `f` says and encoded: what only a hand-made wallet answer carries. */
type Compiled = ReturnType<ReturnType<typeof getCompiledTransactionMessageDecoder>['decode']>;
const patched = (messageBytes: Uint8Array, f: (m: Compiled) => Compiled) =>
  new Uint8Array(getCompiledTransactionMessageEncoder().encode(f(getCompiledTransactionMessageDecoder().decode(messageBytes))));
const signedPatch = async (built: Built, k: Keys, f: (m: Compiled) => Compiled) => {
  const message = patched(built.messageBytes, f);
  const n = getCompiledTransactionMessageDecoder().decode(message).header.numSignerAccounts;
  return v1Wire(message, [await signBytes(k.buyer.keyPair.privateKey, message), ...Array<null>(n - 1).fill(null)]);
};

const refusedAs = async (returned: Uint8Array, built: Built, k: Keys, code: string, floors: BudgetFloors = FLOORS) =>
  expect(await verifyWalletFirst(returned, built, who(k), floors)).toMatchObject({ ok: false, code });

/**
 * `returned` accepted, and T's signature added after: the bytes to send are the wallet's, its
 * message and signature as returned, T's 64 bytes over that message the only bytes added; and the
 * only programs that see T's signer privilege are the ones built and Lighthouse.
 */
const acceptedAndSigned = async (returned: Uint8Array, built: Built, k: Keys, floors: BudgetFloors = FLOORS) => {
  const v = await verifyWalletFirst(returned, built, who(k), floors);
  expect(v.ok ? null : `${v.code}: ${v.reason}`).toBeNull();
  const checked = (v as { checked: WalletChecked }).checked;
  const back = getTransactionDecoder().decode(returned);
  expect(Buffer.from(checked.messageBytes).equals(Buffer.from(back.messageBytes))).toBe(true);
  expect(checked.signature).toBe(b58.decode(back.signatures[k.buyer.address]!));
  expect(checked.blockhash).toBe(getCompiledTransactionMessageDecoder().decode(back.messageBytes).lifetimeToken);
  const both = await signAsAuthority(checked, k.T.keyPair, k.T.address);
  expect(both).not.toBeNull();
  const sent = getTransactionDecoder().decode(both!);
  expect(Object.keys(sent.signatures)).toEqual([k.buyer.address, k.T.address]);
  expect(await verifySignature(await getPublicKeyFromAddress(k.T.address), sent.signatures[k.T.address]!, back.messageBytes)).toBe(true);
  expect(await verifySignature(await getPublicKeyFromAddress(k.buyer.address), sent.signatures[k.buyer.address]!, back.messageBytes)).toBe(true);
  // byte for byte: the wallet's bytes, T's slot filled
  const expected = new Uint8Array(returned);
  expected.set(sent.signatures[k.T.address]!, built.version === 1 ? back.messageBytes.length + 64 : 1 + 64);
  expect(Buffer.from(both!).equals(Buffer.from(expected))).toBe(true);
  // T's signer privilege: only the programs built, and Lighthouse
  const builtIxs = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(built.messageBytes)).instructions as readonly Instruction[];
  const builtPrograms = new Set(builtIxs.map((i) => i.programAddress));
  for (const ix of checked.instructions)
    if ((ix.accounts ?? []).some((a) => a.address === k.T.address)) expect(builtPrograms.has(ix.programAddress) || ix.programAddress === LIGHTHOUSE_PROGRAM).toBe(true);
  return { checked, both: both! };
};

describe('what a wallet may change, alone or together: accepted, T signs the bytes returned as they are', () => {
  it('the bytes built, signed: accepted, their blockhash and network fee those built', async () => {
    const { k, c } = await live();
    const handed = getTransactionDecoder().decode(c.wire);
    // the wallet is handed every slot empty: T has not signed
    expect(Object.values(handed.signatures)).toEqual([null, null]);
    const { checked } = await acceptedAndSigned(await walletSigns(handed, k.buyer), c, k);
    expect(Buffer.from(checked.messageBytes).equals(Buffer.from(c.messageBytes))).toBe(true);
    expect(checked.blockhash).toBe('4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM');
    expect(checked.networkFeeLamports).toBe(10_000n + c.config!.priorityFeeLamports!);
  });

  it('a refreshed blockhash: the bytes sent carry it, and the signature followed is over it', async () => {
    const { k, c } = await live();
    const { checked } = await acceptedAndSigned(await returnedFor(c, k, { blockhash: REFRESHED }), c, k);
    expect(checked.blockhash).toBe(REFRESHED);
  });

  it('its own priority fee, up to the bound for its compute limit, and the network fee shown is the one it set', async () => {
    const { k, c } = await live();
    const limit = c.config!.computeUnitLimit!;
    const { checked } = await acceptedAndSigned(await returnedFor(c, k, { config: { priorityFeeLamports: maxPriorityFee(limit) } }), c, k);
    expect(checked.networkFeeLamports).toBe(10_000n + maxPriorityFee(limit));
    await acceptedAndSigned(await returnedFor(c, k, { config: { priorityFeeLamports: 0n } }), c, k);
  });

  it('its own compute and loaded-data limits, from the floors the simulation measured to the runtime’s ceilings', async () => {
    const { k, c } = await live();
    await acceptedAndSigned(await returnedFor(c, k, { config: { computeUnitLimit: MAX_COMPUTE_UNITS } }), c, k);
    await acceptedAndSigned(await returnedFor(c, k, { config: { computeUnitLimit: FLOORS.computeUnits, priorityFeeLamports: 0n } }), c, k);
    await acceptedAndSigned(await returnedFor(c, k, { config: { loadedAccountsDataSizeLimit: FLOORS.loadedAccountsData } }), c, k);
    await acceptedAndSigned(await returnedFor(c, k, { config: { loadedAccountsDataSizeLimit: LOADED_ACCOUNTS_DATA_LIMIT } }), c, k);
  });

  it('Lighthouse instructions anywhere, naming T, the buyer or another account, the built ones kept in order', async () => {
    const { k, c } = await live();
    await acceptedAndSigned(await returnedFor(c, k, { instructions: (ixs) => [...ixs, lighthouse(k.T.address)] }), c, k);
    await acceptedAndSigned(await returnedFor(c, k, { instructions: (ixs) => [lighthouse(k.buyer.address), ...ixs] }), c, k);
    const sol = await live('build-usdc-sol-authority-v1');
    const other = address('SysvarC1ock11111111111111111111111111111111');
    await acceptedAndSigned(await returnedFor(sol.c, sol.k, { instructions: (ixs) => [...ixs.slice(0, 3), lighthouse(other), lighthouse(sol.k.T.address), ...ixs.slice(3)] }), sol.c, sol.k);
  });

  it('Phantom’s answer: Lighthouse naming T, its own priority fee and limit, a refreshed blockhash; sent with T’s signature added after', async () => {
    const { k, c } = await live();
    const returned = await returnedFor(c, k, {
      blockhash: REFRESHED,
      config: { priorityFeeLamports: c.config!.priorityFeeLamports! + 25_000n, computeUnitLimit: c.config!.computeUnitLimit! + 50_000 },
      instructions: (ixs) => [lighthouse(k.buyer.address, AccountRole.READONLY, [3, 9]), ...ixs, lighthouse(k.T.address)],
    });
    // as Phantom returns it: its own signature, T's slot empty
    expect(getTransactionDecoder().decode(returned).signatures[k.T.address]).toBeNull();
    const { checked } = await acceptedAndSigned(returned, c, k);
    expect(checked.blockhash).toBe(REFRESHED);
    expect(checked.networkFeeLamports).toBe(10_000n + c.config!.priorityFeeLamports! + 25_000n);
    // the instructions an error's index points into are the message's own: Lighthouse first
    expect(checked.instructions[0]!.programAddress).toBe(LIGHTHOUSE_PROGRAM);
    expect(checked.instructions).toHaveLength(c.instructions.length + 2);
  });
});

describe('everything else: refused with its code, nothing for T to sign', () => {
  it('bytes that are not a transaction: not-a-transaction', async () => {
    const { k, c } = await live();
    await refusedAs(new Uint8Array([0x81, 2, 0]), c, k, 'not-a-transaction');
    await refusedAs(new Uint8Array(), c, k, 'not-a-transaction');
  });

  it('a message its bytes do not read back as, or that does not decompile: message-changed', async () => {
    const { k, c } = await live();
    // one byte appended to the message: signed, yet no field reads it
    const longer = new Uint8Array([...c.messageBytes, 0]);
    await refusedAs(v1Wire(longer, [await signBytes(k.buyer.keyPair.privateKey, longer), null]), c, k, 'message-changed');
    // an instruction whose program index names no account
    type Headers = { instructionHeaders: { programAccountIndex: number }[] };
    const nowhere = (m: Compiled) => ({ ...m, instructionHeaders: (m as unknown as Headers).instructionHeaders.map((h, i) => (i === 0 ? { ...h, programAccountIndex: 250 } : h)) }) as unknown as Compiled;
    await refusedAs(await signedPatch(c, k, nowhere), c, k, 'message-changed');
    // a message cut short by a byte: its signers read, its instructions not
    const shorter = c.messageBytes.slice(0, -1);
    await refusedAs(v1Wire(shorter, [await signBytes(k.buyer.keyPair.privateKey, shorter), null]), c, k, 'message-changed');
    // two signature slots that read back as one: the buyer named again in T's place
    const twice = patched(c.messageBytes, (m) => ({ ...m, staticAccounts: m.staticAccounts.map((a) => (a === k.T.address ? k.buyer.address : a)) }));
    await refusedAs(v1Wire(twice, [await signBytes(k.buyer.keyPair.privateKey, twice), null]), c, k, 'message-changed');
  });

  it('another version: version-changed', async () => {
    const { k, c } = await live();
    // the same instructions, as v0 with the budget as instructions
    const asV0 = (ixs: Instruction[]) => [computeUnitLimit(c.config!.computeUnitLimit!), computeUnitPrice(10_000n), ...ixs];
    await refusedAs(await returnedFor(c, k, { version: 0, instructions: asV0 }), c, k, 'version-changed');
  });

  it('another fee payer: fee-payer-changed', async () => {
    const { k, c } = await live();
    const stranger = await generateKeyPairSigner();
    await refusedAs(await walletSigns(changed(c, { feePayer: stranger.address }), k.buyer), c, k, 'fee-payer-changed');
  });

  it('signers other than the buyer and T, in that order: signers-changed', async () => {
    const { k, c } = await live('build-usdc-sol-authority-v1');
    const stranger = await generateKeyPairSigner();
    // a third signer, named by a Lighthouse instruction
    await refusedAs(await returnedFor(c, k, { instructions: (ixs) => [...ixs, lighthouse(stranger.address, AccountRole.READONLY_SIGNER)] }), c, k, 'signers-changed');
    // T no longer a signer
    await refusedAs(await signedPatch(c, k, (m) => ({ ...m, header: { ...m.header, numSignerAccounts: 1 } })), c, k, 'signers-changed');
    // another key in T's place: two signers still, the second not T
    await refusedAs(await signedPatch(c, k, (m) => ({ ...m, staticAccounts: m.staticAccounts.map((a) => (a === k.T.address ? stranger.address : a)) })), c, k, 'signers-changed');
  });

  it('the buyer’s signature missing, or not over the message returned: buyer-not-signed, buyer-signature-invalid', async () => {
    const { k, c } = await live();
    await refusedAs(c.wire, c, k, 'buyer-not-signed');
    const signed = await walletSigns(getTransactionDecoder().decode(c.wire), k.buyer);
    const bad = new Uint8Array(getTransactionDecoder().decode(signed).signatures[k.buyer.address]!);
    bad[0]! ^= 0xff;
    await refusedAs(withSlot(signed, k.buyer.address, bad), c, k, 'buyer-signature-invalid');
    // the signature over the message built, on a message whose blockhash the wallet refreshed
    const refreshed = withSlot(await returnedFor(c, k, { blockhash: REFRESHED }), k.buyer.address, getTransactionDecoder().decode(signed).signatures[k.buyer.address]!);
    await refusedAs(refreshed, c, k, 'buyer-signature-invalid');
  });

  it('anything in T’s slot, even T’s own signature: authority-slot-filled', async () => {
    const { k, c } = await live();
    const signed = await walletSigns(getTransactionDecoder().decode(c.wire), k.buyer);
    const stranger = await generateKeyPairSigner();
    for (const sig of [
      await signBytes(stranger.keyPair.privateKey, c.messageBytes),
      getTransactionDecoder().decode(signed).signatures[k.buyer.address]!,
      await signBytes(k.T.keyPair.privateKey, c.messageBytes),
      new Uint8Array(64).fill(1),
    ])
      await refusedAs(withSlot(signed, k.T.address, sig), c, k, 'authority-slot-filled');
  });

  it('a budget field dropped, or one the swap never sets (a heap size): config-changed', async () => {
    const { k, c } = await live();
    await refusedAs(await returnedFor(c, k, { config: { priorityFeeLamports: undefined } }), c, k, 'config-changed');
    await refusedAs(await returnedFor(c, k, { config: { computeUnitLimit: undefined } }), c, k, 'config-changed');
    await refusedAs(await returnedFor(c, k, { config: { loadedAccountsDataSizeLimit: undefined } }), c, k, 'config-changed');
    await refusedAs(await returnedFor(c, k, { config: { heapSize: 64 * 1024 } }), c, k, 'config-changed');
  });

  it('a compute limit below the simulation’s floor or above 1.4M: compute-limit-out-of-bounds', async () => {
    const { k, c } = await live();
    await refusedAs(await returnedFor(c, k, { config: { computeUnitLimit: FLOORS.computeUnits - 1, priorityFeeLamports: 0n } }), c, k, 'compute-limit-out-of-bounds');
    await refusedAs(await returnedFor(c, k, { config: { computeUnitLimit: 0, priorityFeeLamports: 0n } }), c, k, 'compute-limit-out-of-bounds', { computeUnits: 0, loadedAccountsData: 0 });
    const over = (m: Compiled) => ({ ...m, configValues: (m as { configValues: { kind: string; value: number | bigint }[] }).configValues.map((v, i) => (i === 1 ? { ...v, value: MAX_COMPUTE_UNITS + 1 } : v)) }) as Compiled;
    await refusedAs(await signedPatch(c, k, over), c, k, 'compute-limit-out-of-bounds');
  });

  it('a loaded-data limit below the simulation’s floor or above 64 MiB: loaded-data-limit-out-of-bounds', async () => {
    const { k, c } = await live();
    await refusedAs(await returnedFor(c, k, { config: { loadedAccountsDataSizeLimit: FLOORS.loadedAccountsData - 1 } }), c, k, 'loaded-data-limit-out-of-bounds');
    await refusedAs(await returnedFor(c, k, { config: { loadedAccountsDataSizeLimit: LOADED_ACCOUNTS_DATA_LIMIT + 1 } }), c, k, 'loaded-data-limit-out-of-bounds');
    await refusedAs(await returnedFor(c, k, { config: { loadedAccountsDataSizeLimit: 0 } }), c, k, 'loaded-data-limit-out-of-bounds', { computeUnits: 0, loadedAccountsData: 0 });
  });

  it('a priority fee above the bound for its compute limit: priority-fee-out-of-bounds', async () => {
    const { k, c } = await live();
    const limit = c.config!.computeUnitLimit!;
    await refusedAs(await returnedFor(c, k, { config: { priorityFeeLamports: maxPriorityFee(limit) + 1n } }), c, k, 'priority-fee-out-of-bounds');
    // the bound moves with the limit: the fee allowed at the limit built, over the floor's
    await refusedAs(await returnedFor(c, k, { config: { priorityFeeLamports: maxPriorityFee(limit), computeUnitLimit: FLOORS.computeUnits } }), c, k, 'priority-fee-out-of-bounds');
  });

  it('a wallet that raises its limit to the 1.4M ceiling still pays at most 0.001 SOL of priority fee (MAX_WALLET_PRIORITY_FEE_LAMPORTS)', async () => {
    const { k, c } = await live();
    expect(c.config!.priorityFeeLamports!).toBeLessThan(MAX_WALLET_PRIORITY_FEE_LAMPORTS);
    const top = { computeUnitLimit: MAX_COMPUTE_UNITS };
    const { checked } = await acceptedAndSigned(await returnedFor(c, k, { config: { ...top, priorityFeeLamports: MAX_WALLET_PRIORITY_FEE_LAMPORTS } }), c, k);
    expect(checked.networkFeeLamports).toBe(10_000n + MAX_WALLET_PRIORITY_FEE_LAMPORTS);
    await refusedAs(await returnedFor(c, k, { config: { ...top, priorityFeeLamports: MAX_WALLET_PRIORITY_FEE_LAMPORTS + 1n } }), c, k, 'priority-fee-out-of-bounds');
    await refusedAs(await returnedFor(c, k, { config: { ...top, priorityFeeLamports: maxPriorityFee(MAX_COMPUTE_UNITS) } }), c, k, 'priority-fee-out-of-bounds');
  });

  it('an instruction of a program not built, naming T or not, or one more of a program built: instruction-added', async () => {
    const { k, c } = await live();
    const naming = (p: Address): Instruction => ({ programAddress: p, accounts: [{ address: k.T.address, role: AccountRole.WRITABLE_SIGNER }], data: new Uint8Array([1]) });
    await refusedAs(await returnedFor(c, k, { instructions: (ixs) => [...ixs, naming(STRANGER_PROGRAM)] }), c, k, 'instruction-added');
    await refusedAs(await returnedFor(c, k, { instructions: (ixs) => [naming(STRANGER_PROGRAM), ...ixs] }), c, k, 'instruction-added');
    // in the place of one built, the count unchanged: the program alone refuses it
    await refusedAs(await returnedFor(c, k, { instructions: (ixs) => [...ixs.slice(0, -1), naming(STRANGER_PROGRAM)] }), c, k, 'instruction-added');
    // a compute budget instruction in v1, whose budget is the header's
    await refusedAs(await returnedFor(c, k, { instructions: (ixs) => [computeUnitPrice(1n), ...ixs] }), c, k, 'instruction-added');
    // programs the route uses, given T's signature for something else: its SOL, its token accounts
    await refusedAs(await returnedFor(c, k, { instructions: (ixs) => [...ixs, transfer(k.T.address, ATTACKER, 1n)] }), c, k, 'instruction-added');
    const approve: Instruction = {
      programAddress: TOKEN,
      accounts: [
        { address: ATTACKER, role: AccountRole.WRITABLE },
        { address: ATTACKER, role: AccountRole.READONLY },
        { address: k.T.address, role: AccountRole.READONLY_SIGNER },
      ],
      data: new Uint8Array([4, 1, 0, 0, 0, 0, 0, 0, 0]),
    };
    await refusedAs(await returnedFor(c, k, { instructions: (ixs) => [...ixs, approve] }), c, k, 'instruction-added');
    await refusedAs(await returnedFor(c, k, { instructions: (ixs) => [...ixs, { programAddress: MEMO, data: new Uint8Array([1]) }] }), c, k, 'instruction-added');
  });

  it('an instruction built left out: instruction-missing', async () => {
    const { k, c } = await live();
    await refusedAs(await returnedFor(c, k, { instructions: (ixs) => ixs.slice(0, -1) }), c, k, 'instruction-missing');
    // left out and a Lighthouse one in its place
    await refusedAs(await returnedFor(c, k, { instructions: (ixs) => [...ixs.slice(0, -1), lighthouse(k.T.address)] }), c, k, 'instruction-missing');
  });

  it('the instructions built in another order: instruction-reordered', async () => {
    const { k, c } = await live();
    const swapAt = c.instructions.findIndex((i) => i.programAddress === JUPITER_PROGRAM);
    await refusedAs(
      await returnedFor(c, k, { instructions: (ixs) => ixs.map((x, i) => (i === swapAt ? ixs[swapAt + 1]! : i === swapAt + 1 ? ixs[swapAt]! : x)) }),
      c,
      k,
      'instruction-reordered',
    );
  });

  it('an instruction built with other data, accounts or program: instruction-changed', async () => {
    const { k, c } = await live();
    const last = c.instructions.length - 1;
    const memoAt = c.instructions.findIndex((i) => i.programAddress === MEMO);
    const flip = (ix: Instruction): Instruction => ({ ...ix, data: new Uint8Array([...ix.data!].map((b, i) => (i === 0 ? b ^ 1 : b))) });
    await refusedAs(await returnedFor(c, k, { instructions: (ixs) => ixs.map((x, i) => (i === memoAt ? flip(x) : x)) }), c, k, 'instruction-changed');
    const swapAt = c.instructions.findIndex((i) => i.programAddress === JUPITER_PROGRAM);
    const elsewhere = (ix: Instruction): Instruction => ({ ...ix, accounts: ix.accounts!.map((a, i) => (i === ix.accounts!.length - 1 ? { ...a, address: ATTACKER } : a)) });
    await refusedAs(await returnedFor(c, k, { instructions: (ixs) => ixs.map((x, i) => (i === swapAt ? elsewhere(x) : x)) }), c, k, 'instruction-changed');
    await refusedAs(await returnedFor(c, k, { instructions: (ixs) => ixs.map((x, i) => (i === last ? { ...x, programAddress: LIGHTHOUSE_PROGRAM === x.programAddress ? MEMO : SYSTEM } : x)) }), c, k, 'instruction-changed');
    // the swap twice, in the place of the instruction after it: no reordering of the ones built
    await refusedAs(await returnedFor(c, k, { instructions: (ixs) => ixs.map((x, i) => (i === swapAt + 1 ? ixs[swapAt]! : x)) }), c, k, 'instruction-changed');
  });

  it('an account appended to an instruction built, or one dropped from it, in every instruction built: instruction-changed', async () => {
    // the SOL route (31 accounts): room for one more; an address no route names
    const { k, c } = await live('build-usdc-sol-authority-v1');
    const fresh = (await generateKeyPairSigner()).address;
    for (const [at, built] of c.instructions.entries()) {
      const name = `${at}: ${built.programAddress}`;
      const appended = (ix: Instruction): Instruction => ({ ...ix, accounts: [...(ix.accounts ?? []), { address: fresh, role: AccountRole.READONLY }] });
      const v = await verifyWalletFirst(await returnedFor(c, k, { instructions: (ixs) => ixs.map((x, i) => (i === at ? appended(x) : x)) }), c, who(k), FLOORS);
      expect(v, name).toMatchObject({ ok: false, code: 'instruction-changed' });
      if (!built.accounts?.length) continue;
      const dropped = (ix: Instruction): Instruction => ({ ...ix, accounts: ix.accounts!.slice(0, -1) });
      const w = await verifyWalletFirst(await returnedFor(c, k, { instructions: (ixs) => ixs.map((x, i) => (i === at ? dropped(x) : x)) }), c, who(k), FLOORS);
      expect(w, name).toMatchObject({ ok: false, code: 'instruction-changed' });
    }
  });

  it('an account of an instruction built made writable, or read-only: writable-changed', async () => {
    const { k, c } = await live();
    // an account the message reads only (its role merged across the instructions), not a program
    // invoked: a Lighthouse instruction naming it writable makes it writable for every instruction
    const merged = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(c.messageBytes)).instructions as readonly Instruction[];
    const invoked = new Set(merged.map((i) => i.programAddress));
    const ro = merged.flatMap((i) => i.accounts ?? []).find((a) => a.role === AccountRole.READONLY && !invoked.has(a.address))!;
    expect(ro).toBeDefined();
    await refusedAs(await returnedFor(c, k, { instructions: (ixs) => [...ixs, lighthouse(ro.address, AccountRole.WRITABLE)] }), c, k, 'writable-changed');
    // the last writable account no signer holds, made read-only by the header
    await refusedAs(await signedPatch(c, k, (m) => ({ ...m, header: { ...m.header, numReadonlyNonSignerAccounts: m.header.numReadonlyNonSignerAccounts + 1 } })), c, k, 'writable-changed');
    // T made a read-only signer
    await refusedAs(await signedPatch(c, k, (m) => ({ ...m, header: { ...m.header, numReadonlySignerAccounts: m.header.numReadonlySignerAccounts + 1 } })), c, k, 'writable-changed');
  });
});

describe('v0 (the devnet check’s second-signer case): the wallet’s compute budget instructions, within the same bounds', () => {
  const BLOCKHASH = '4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM' as Blockhash;
  const READ = address('SysvarRent111111111111111111111111111111111');
  const V0_FLOORS: BudgetFloors = { computeUnits: 20_000, loadedAccountsData: 0 };
  const loadedLimit = (bytes: number): Instruction => {
    const data = new Uint8Array(5);
    data[0] = 4;
    new DataView(data.buffer).setUint32(1, bytes, true);
    return { programAddress: COMPUTE_BUDGET, data };
  };
  /** The check's v0 case: a budget, a memo naming a read-only account, the buyer's loan to T and back. */
  const v0 = async () => {
    const k = await keys();
    const ixs: Instruction[] = [
      computeUnitLimit(30_000),
      computeUnitPrice(10_000n),
      { programAddress: MEMO, accounts: [{ address: READ, role: AccountRole.READONLY }], data: new TextEncoder().encode('check') },
      transfer(k.buyer.address, k.T.address, 1_000_000n),
      transfer(k.T.address, k.buyer.address, 1_000_000n),
    ];
    const tx = compileTransaction(
      pipe(
        createTransactionMessage({ version: 0 }) as TransactionMessage,
        (m) => setTransactionMessageFeePayer(k.buyer.address, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: BLOCKHASH, lastValidBlockHeight: 100n }, m),
        (m) => appendTransactionMessageInstructions(ixs, m),
      ),
    );
    const built: Built = { version: 0, wire: new Uint8Array(getTransactionEncoder().encode(tx)), messageBytes: new Uint8Array(tx.messageBytes), lookupTables: null };
    return { k, built };
  };
  const notBudget = (ixs: Instruction[]) => ixs.filter((i) => i.programAddress !== COMPUTE_BUDGET);

  it('accepts its own price and limits, its own budget instructions in any place, Lighthouse, a refreshed blockhash', async () => {
    const { k, built } = await v0();
    await acceptedAndSigned(await walletSigns(getTransactionDecoder().decode(built.wire), k.buyer), built, k, V0_FLOORS);
    const { checked } = await acceptedAndSigned(
      await returnedFor(built, k, {
        blockhash: REFRESHED,
        instructions: (ixs) => [lighthouse(k.T.address), ...notBudget(ixs), computeUnitPrice(MAX_MICRO_LAMPORTS), computeUnitLimit(200_000), loadedLimit(1_000_000)],
      }),
      built,
      k,
      V0_FLOORS,
    );
    expect(checked.networkFeeLamports).toBe(10_000n + (MAX_MICRO_LAMPORTS * 200_000n) / 1_000_000n);
    // no price: no priority fee
    const { checked: free } = await acceptedAndSigned(await returnedFor(built, k, { instructions: (ixs) => [computeUnitLimit(30_000), ...notBudget(ixs)] }), built, k, V0_FLOORS);
    expect(free.networkFeeLamports).toBe(10_000n);
    // the runtime rounds a priority fee up to the lamport: 1 micro-lamport a unit over 30,000 units is 1 lamport
    const { checked: tiny } = await acceptedAndSigned(await returnedFor(built, k, { instructions: (ixs) => [computeUnitLimit(30_000), computeUnitPrice(1n), ...notBudget(ixs)] }), built, k, V0_FLOORS);
    expect(tiny.networkFeeLamports).toBe(10_001n);
  });

  it('refuses a price above its bound, a limit gone or below the floor, another budget kind, a budget naming accounts, one twice', async () => {
    const { k, built } = await v0();
    const budget = (b: Instruction[]) => ({ instructions: (ixs: Instruction[]) => [...b, ...notBudget(ixs)] });
    await refusedAs(await returnedFor(built, k, budget([computeUnitLimit(30_000), computeUnitPrice(MAX_MICRO_LAMPORTS + 1n)])), built, k, 'priority-fee-out-of-bounds', V0_FLOORS);
    await refusedAs(await returnedFor(built, k, budget([computeUnitPrice(1n)])), built, k, 'compute-limit-out-of-bounds', V0_FLOORS);
    await refusedAs(await returnedFor(built, k, budget([computeUnitLimit(19_999)])), built, k, 'compute-limit-out-of-bounds', V0_FLOORS);
    await refusedAs(await returnedFor(built, k, budget([computeUnitLimit(MAX_COMPUTE_UNITS + 1)])), built, k, 'compute-limit-out-of-bounds', V0_FLOORS);
    await refusedAs(await returnedFor(built, k, budget([computeUnitLimit(30_000), loadedLimit(LOADED_ACCOUNTS_DATA_LIMIT + 1)])), built, k, 'loaded-data-limit-out-of-bounds', V0_FLOORS);
    const heap: Instruction = { programAddress: COMPUTE_BUDGET, data: new Uint8Array([1, 0, 0, 1, 0]) };
    await refusedAs(await returnedFor(built, k, budget([computeUnitLimit(30_000), heap])), built, k, 'config-changed', V0_FLOORS);
    const naming: Instruction = { ...computeUnitPrice(1n), accounts: [{ address: k.T.address, role: AccountRole.READONLY }] };
    await refusedAs(await returnedFor(built, k, budget([computeUnitLimit(30_000), naming])), built, k, 'config-changed', V0_FLOORS);
    await refusedAs(await returnedFor(built, k, budget([computeUnitLimit(30_000), computeUnitLimit(40_000)])), built, k, 'config-changed', V0_FLOORS);
  });

  it('refuses a lookup table the wallet added, and a v1 message: lookup-tables-changed, version-changed', async () => {
    const { k, built } = await v0();
    const table = address('AddressLookupTab1e1111111111111111111111111');
    await refusedAs(await returnedFor(built, k, { tables: { [table]: [READ] } }), built, k, 'lookup-tables-changed', V0_FLOORS);
    const v1 = { version: 1 as const, config: { computeUnitLimit: 30_000, loadedAccountsDataSizeLimit: 1_000_000, priorityFeeLamports: 300n }, instructions: notBudget };
    await refusedAs(await returnedFor(built, k, v1), built, k, 'version-changed', V0_FLOORS);
  });

  it('refuses a built instruction changed or left out, as in v1', async () => {
    const { k, built } = await v0();
    await refusedAs(await returnedFor(built, k, { instructions: (ixs) => ixs.slice(0, -1) }), built, k, 'instruction-missing', V0_FLOORS);
    await refusedAs(await returnedFor(built, k, { instructions: (ixs) => [...ixs, transfer(k.T.address, ATTACKER, 1n)] }), built, k, 'instruction-added', V0_FLOORS);
  });
});

describe('T signs last (signAsAuthority): the message checked, as it is, or nothing', () => {
  const checkedFor = async () => {
    const { k, c } = await live();
    const returned = await returnedFor(c, k, { blockhash: REFRESHED, instructions: (ixs) => [...ixs, lighthouse(k.T.address)] });
    const v = await verifyWalletFirst(returned, c, who(k), FLOORS);
    return { k, c, checked: (v as { checked: WalletChecked }).checked };
  };

  it('refuses a key whose private half is not T’s', async () => {
    const { k, checked } = await checkedFor();
    const other = await generateKeyPairSigner();
    expect(await signAsAuthority(checked, { publicKey: k.T.keyPair.publicKey, privateKey: other.keyPair.privateKey }, k.T.address)).toBeNull();
  });

  it('never signs bytes whose message is not the one checked, nor over a filled slot: T’s key is not even used', async () => {
    const { k, c, checked } = await checkedFor();
    const builtSigned = await walletSigns(getTransactionDecoder().decode(c.wire), k.buyer);
    const filled = withSlot(checked.wire, k.T.address, new Uint8Array(64).fill(1));
    const sign = vi.spyOn(crypto.subtle, 'sign');
    try {
      expect(await signAsAuthority({ ...checked, messageBytes: c.messageBytes }, k.T.keyPair, k.T.address)).toBeNull();
      expect(await signAsAuthority({ ...checked, wire: builtSigned }, k.T.keyPair, k.T.address)).toBeNull();
      expect(await signAsAuthority({ ...checked, wire: filled }, k.T.keyPair, k.T.address)).toBeNull();
      expect(await signAsAuthority({ ...checked, wire: new Uint8Array([1, 2, 3]) }, k.T.keyPair, k.T.address)).toBeNull();
      // no signature made with T's key, not even one thrown away after
      expect(sign.mock.calls.filter((call) => call[1] === k.T.keyPair.privateKey)).toEqual([]);
      // the spy sees T's key when T does sign
      expect(await signAsAuthority(checked, k.T.keyPair, k.T.address)).not.toBeNull();
      expect(sign.mock.calls.filter((call) => call[1] === k.T.keyPair.privateKey)).toHaveLength(1);
    } finally {
      sign.mockRestore();
    }
  });
});

describe('the page’s own v1 budget: every field set, explicitly', () => {
  it('the bounds, as documented: 1,400,000 units, 64 MiB loaded, 2,000,000 micro-lamports a unit (0.0028 SOL at 1.4M)', () => {
    expect(MAX_COMPUTE_UNITS).toBe(1_400_000);
    expect(LOADED_ACCOUNTS_DATA_LIMIT).toBe(64 * 1024 * 1024);
    expect(MAX_MICRO_LAMPORTS).toBe(2_000_000n);
    expect(maxPriorityFee(1_400_000)).toBe(2_800_000n);
    expect(maxPriorityFee(400_000)).toBe(800_000n);
  });

  it('composes a compute limit, a loaded-data limit and a priority fee, all three in the header', async () => {
    const { c } = await live();
    expect(c.config).toEqual({ computeUnitLimit: 400_000, loadedAccountsDataSizeLimit: LOADED_ACCOUNTS_DATA_LIMIT, priorityFeeLamports: 4_000n });
    expect((getCompiledTransactionMessageDecoder().decode(c.messageBytes) as { configMask: number }).configMask).toBe(0b1111);
    expect(verifyBudget(c)).toEqual({ ok: true });
  });

  it('refuses a v1 budget with a field unset, a heap size, or a fee above its bound', () => {
    const full = { computeUnitLimit: 400_000, loadedAccountsDataSizeLimit: 1_000_000, priorityFeeLamports: 4_000n };
    expect(verifyBudget({ version: 1, config: full })).toEqual({ ok: true });
    for (const field of ['computeUnitLimit', 'loadedAccountsDataSizeLimit', 'priorityFeeLamports'] as const)
      expect(verifyBudget({ version: 1, config: { ...full, [field]: undefined } })).toMatchObject({ ok: false, reason: 'the v1 budget is not set' });
    expect(verifyBudget({ version: 1, config: null })).toMatchObject({ ok: false });
    expect(verifyBudget({ version: 1, config: { ...full, heapSize: 64 * 1024 } })).toMatchObject({ ok: false, reason: 'a heap size is set' });
    expect(verifyBudget({ version: 1, config: { ...full, priorityFeeLamports: maxPriorityFee(400_000) } })).toEqual({ ok: true });
    expect(verifyBudget({ version: 1, config: { ...full, priorityFeeLamports: maxPriorityFee(400_000) + 1n } })).toMatchObject({ ok: false, reason: 'the priority fee is above its bound' });
  });
});

describe('the floors a wallet’s own limits are held to (budgetFloorsOf): what the pre-sign simulation measured on the probe', () => {
  it('the units the probe consumed and the loaded data measured, as they are: T’s cleanup margin is not a floor', () => {
    expect(budgetFloorsOf({ unitsConsumed: 312_345n, loadedAccountsDataSize: 456_789 })).toEqual({ computeUnits: 312_345, loadedAccountsData: 456_789 });
    expect(budgetFloorsOf({ unitsConsumed: 0n, loadedAccountsDataSize: 0 })).toEqual({ computeUnits: 0, loadedAccountsData: 0 });
  });

  it('units past the runtime’s ceiling held at it, so a wallet may still set the ceiling', () => {
    expect(budgetFloorsOf({ unitsConsumed: BigInt(MAX_COMPUTE_UNITS - 1), loadedAccountsDataSize: 1 })).toMatchObject({ computeUnits: MAX_COMPUTE_UNITS - 1 });
    expect(budgetFloorsOf({ unitsConsumed: BigInt(MAX_COMPUTE_UNITS), loadedAccountsDataSize: 1 })).toMatchObject({ computeUnits: MAX_COMPUTE_UNITS });
    expect(budgetFloorsOf({ unitsConsumed: 2n ** 64n - 1n, loadedAccountsDataSize: 1 })).toMatchObject({ computeUnits: MAX_COMPUTE_UNITS });
  });

  it('no loaded size measured (an RPC that does not report it): no floor on it, the ceiling still held', async () => {
    const floors = budgetFloorsOf({ unitsConsumed: 300_000n, loadedAccountsDataSize: null });
    expect(floors).toEqual({ computeUnits: 300_000, loadedAccountsData: 0 });
    const { k, c } = await live('build-usdc-sol-authority-v1');
    await acceptedAndSigned(await returnedFor(c, k, { config: { loadedAccountsDataSizeLimit: 1 } }), c, k, floors);
    await refusedAs(await returnedFor(c, k, { config: { loadedAccountsDataSizeLimit: LOADED_ACCOUNTS_DATA_LIMIT + 1 } }), c, k, 'loaded-data-limit-out-of-bounds', floors);
  });

  it('a wallet’s limits checked against them: the probe’s units accepted, one unit below refused', async () => {
    const floors = budgetFloorsOf({ unitsConsumed: 250_000n, loadedAccountsDataSize: 350_000 });
    const { k, c } = await live('build-usdc-sol-authority-v1');
    await acceptedAndSigned(await returnedFor(c, k, { config: { computeUnitLimit: 250_000, loadedAccountsDataSizeLimit: 350_000 } }), c, k, floors);
    await refusedAs(await returnedFor(c, k, { config: { computeUnitLimit: 249_999 } }), c, k, 'compute-limit-out-of-bounds', floors);
    await refusedAs(await returnedFor(c, k, { config: { loadedAccountsDataSizeLimit: 349_999 } }), c, k, 'loaded-data-limit-out-of-bounds', floors);
    // the ceiling measured: the wallet may set exactly the ceiling, never above
    const top = budgetFloorsOf({ unitsConsumed: BigInt(MAX_COMPUTE_UNITS) + 5n, loadedAccountsDataSize: 350_000 });
    await acceptedAndSigned(await returnedFor(c, k, { config: { computeUnitLimit: MAX_COMPUTE_UNITS } }), c, k, top);
  });

  it('a wallet that sets 1.1 times its own simulation of the transaction signed passes: the cleanup’s few closes are not held to the page’s margin', () => {
    // T's closes and sweep take a few thousand units, far below the page's 40,000 margin for them
    for (const probe of [100_000, 200_000, 300_000]) {
      const wallet = Math.ceil((probe + 6_000) * 1.1);
      expect(budgetFloorsOf({ unitsConsumed: BigInt(probe), loadedAccountsDataSize: null }).computeUnits).toBeLessThanOrEqual(wallet);
    }
    // Phantom at 1.2 times its own simulation, its 18 Lighthouse assertions near their least (1,001 units each)
    const phantom = Math.floor((140_000 + 6_000 + 18 * 1_001) * 1.2);
    expect(walletFloors(budgetFloorsOf({ unitsConsumed: 140_000n, loadedAccountsDataSize: null }), 18).computeUnits).toBeLessThanOrEqual(phantom);
  });

  it('the page’s own limits, from the same measure with their margins, always pass its floors', async () => {
    for (const units of [0n, 50_000n, 312_345n, 1_000_000n, BigInt(MAX_COMPUTE_UNITS)]) {
      const floors = budgetFloorsOf({ unitsConsumed: units, loadedAccountsDataSize: 1_000_000 });
      const page = ((units + AUTHORITY_CLEANUP_UNITS) * 12_000n) / 10_000n + 1_000n;
      expect(Math.min(Number(page), MAX_COMPUTE_UNITS)).toBeGreaterThanOrEqual(floors.computeUnits);
    }
  });
});

describe('the floors with the wallet’s Lighthouse instructions (walletFloors): each one’s least compute, its program’s data once', () => {
  it('adds LIGHTHOUSE_UNITS_PER_INSTRUCTION a Lighthouse instruction and its program’s data once, never past the ceilings', () => {
    const floors: BudgetFloors = { computeUnits: 300_000, loadedAccountsData: 5_000_000 };
    expect(walletFloors(floors, 0)).toEqual(floors);
    expect(walletFloors(floors, 1)).toEqual({ computeUnits: 300_000 + LIGHTHOUSE_UNITS_PER_INSTRUCTION, loadedAccountsData: 5_000_000 + LIGHTHOUSE_LOADED_BYTES });
    expect(walletFloors(floors, 27)).toEqual({ computeUnits: 300_000 + 27 * LIGHTHOUSE_UNITS_PER_INSTRUCTION, loadedAccountsData: 5_000_000 + LIGHTHOUSE_LOADED_BYTES });
    expect(walletFloors({ computeUnits: MAX_COMPUTE_UNITS - 500, loadedAccountsData: LOADED_ACCOUNTS_DATA_LIMIT - 1 }, 2)).toEqual({ computeUnits: MAX_COMPUTE_UNITS, loadedAccountsData: LOADED_ACCOUNTS_DATA_LIMIT });
    // Phantom's own limits on the five swaps measured on mainnet (11 December 2026): its limit, the
    // units the swap used, its Lighthouse instructions and their units. The probe is at most what
    // the swap used less Lighthouse's: the floors stay under every limit Phantom set
    for (const [limit, used, n, lighthouseUnits] of [
      [342_838, 280_070, 27, 72_570],
      [227_706, 184_922, 18, 45_506],
      [230_440, 191_930, 18, 51_779],
      [300_172, 249_689, 22, 61_020],
      [226_019, 187_364, 18, 51_779],
    ] as const) {
      expect(lighthouseUnits).toBeGreaterThanOrEqual(n * LIGHTHOUSE_UNITS_PER_INSTRUCTION);
      expect(walletFloors(budgetFloorsOf({ unitsConsumed: BigInt(used - lighthouseUnits), loadedAccountsDataSize: null }), n).computeUnits).toBeLessThanOrEqual(limit);
    }
  });

  it('a wallet that adds Lighthouse instructions and leaves a limit below what they take at least: refused before T signs, at the boundary', async () => {
    const { k, c } = await live('build-usdc-sol-authority-v1');
    const floors: BudgetFloors = { computeUnits: 250_000, loadedAccountsData: 2_000_000 };
    const two = (ixs: Instruction[]) => [lighthouse(k.buyer.address), ...ixs, lighthouse(k.T.address)];
    const units = 250_000 + 2 * LIGHTHOUSE_UNITS_PER_INSTRUCTION;
    const loaded = 2_000_000 + LIGHTHOUSE_LOADED_BYTES;
    await acceptedAndSigned(await returnedFor(c, k, { instructions: two, config: { computeUnitLimit: units, loadedAccountsDataSizeLimit: loaded } }), c, k, floors);
    await refusedAs(await returnedFor(c, k, { instructions: two, config: { computeUnitLimit: units - 1, loadedAccountsDataSizeLimit: loaded } }), c, k, 'compute-limit-out-of-bounds', floors);
    await refusedAs(await returnedFor(c, k, { instructions: two, config: { computeUnitLimit: units, loadedAccountsDataSizeLimit: loaded - 1 } }), c, k, 'loaded-data-limit-out-of-bounds', floors);
    // without them, the floors as measured
    await acceptedAndSigned(await returnedFor(c, k, { config: { computeUnitLimit: 250_000, loadedAccountsDataSizeLimit: 2_000_000 } }), c, k, floors);
  });
});
