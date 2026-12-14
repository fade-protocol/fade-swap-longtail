// The wallet's answer under T, beyond the allowlist's changes (docs/architecture.md §5, "After
// signing"): a Lighthouse instruction naming T is one of its assertions, which only read, never its
// memory instructions, which move their payer's lamports; and the answer stays within the network's
// limits (4,096 bytes, 64 accounts, 64 instructions), which every RPC enforces before forwarding.
// Refused, T signs nothing.
import { describe, expect, it } from 'vitest';
import {
  AccountRole,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  decompileTransactionMessage,
  generateKeyPairSigner,
  getCompiledTransactionMessageDecoder,
  getTransactionEncoder,
  getTransactionDecoder,
  getCompiledTransactionMessageEncoder,
  signBytes,
  partiallySignTransaction,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type Instruction,
  type TransactionMessage,
  type V1TransactionConfig,
} from '@solana/kit';
import { signAsAuthority } from '../authority';
import { compose } from '../compose';
import { LIGHTHOUSE_PROGRAM, verifyWalletFirst, type BudgetFloors } from '../verify';
import { authorityScenario } from './testing';

type ReadonlyUint8Array = Omit<Uint8Array, 'copyWithin' | 'fill' | 'reverse' | 'set' | 'sort'>;
type V1Compiled = { numInstructions: number; numStaticAccounts: number; staticAccounts: Address[]; header: { numReadonlyNonSignerAccounts: number; numReadonlySignerAccounts: number; numSignerAccounts: number }; instructionHeaders: { numInstructionAccounts: number; numInstructionDataBytes: number; programAccountIndex: number }[]; instructionPayloads: { instructionAccountIndices: number[]; instructionData: ReadonlyUint8Array }[] };

const FLOORS: BudgetFloors = { computeUnits: 300_000, loadedAccountsData: 400_000 };
const SYSTEM = '11111111111111111111111111111111' as Address;

const setup = async (name: 'build-usdc-jup-authority-v1' | 'build-usdc-sol-authority-v1') => {
  const buyer = await generateKeyPairSigner();
  const T = await generateKeyPairSigner();
  const s = await authorityScenario(name, buyer.address, T.address);
  const c = await compose(s.input);
  return { buyer, T, c };
};

const wallet = async (c: Awaited<ReturnType<typeof compose>>, buyer: Awaited<ReturnType<typeof generateKeyPairSigner>>, f: (ixs: Instruction[]) => Instruction[]) => {
  const m = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(c.messageBytes)) as TransactionMessage & {
    feePayer: { address: Address };
    lifetimeConstraint: { blockhash: Blockhash };
    instructions: readonly Instruction[];
    config?: V1TransactionConfig;
  };
  let out = pipe(
    createTransactionMessage({ version: 1 }) as TransactionMessage,
    (x) => setTransactionMessageFeePayer(m.feePayer.address, x),
    (x) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: m.lifetimeConstraint.blockhash, lastValidBlockHeight: 100n }, x),
    (x) => appendTransactionMessageInstructions(f([...m.instructions]), x),
  );
  out = setTransactionMessageConfig({ ...m.config }, out as typeof out & { version: 1 });
  return new Uint8Array(getTransactionEncoder().encode(await partiallySignTransaction([buyer.keyPair], compileTransaction(out))));
};

const lh = (accounts: { address: Address; role: AccountRole }[], data: number[]): Instruction => ({ programAddress: LIGHTHOUSE_PROGRAM, accounts, data: new Uint8Array(data) });
const memoryWrite = (payer: Address, memory: Address, source: Address) =>
  lh(
    [
      { address: LIGHTHOUSE_PROGRAM, role: AccountRole.READONLY },
      { address: SYSTEM, role: AccountRole.READONLY },
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: memory, role: AccountRole.WRITABLE },
      { address: source, role: AccountRole.READONLY },
    ],
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255, 0],
  );

describe('a Lighthouse instruction naming T is one of its assertions (lighthouse-not-assertion)', () => {
  it('refuses MemoryWrite or MemoryClose paid by T, and an unknown tag naming T; T signs none', async () => {
    const { buyer, T, c } = await setup('build-usdc-sol-authority-v1');
    const memory = (await generateKeyPairSigner()).address;
    const cases: [string, (ixs: Instruction[]) => Instruction[]][] = [
      ['MemoryWrite paid by T, last', (ixs) => [...ixs, memoryWrite(T.address, memory, buyer.address)]],
      ['MemoryWrite paid by T, after the fund', (ixs) => [...ixs.slice(0, 1), memoryWrite(T.address, memory, buyer.address), ...ixs.slice(1)]],
      ['MemoryClose paid by T', (ixs) => [...ixs, lh([{ address: LIGHTHOUSE_PROGRAM, role: AccountRole.READONLY }, { address: T.address, role: AccountRole.WRITABLE_SIGNER }, { address: memory, role: AccountRole.WRITABLE }], [1, 0, 255])]],
      ['unknown tag naming T', (ixs) => [...ixs, lh([{ address: T.address, role: AccountRole.WRITABLE_SIGNER }], [0xff])]],
      ['empty data naming T', (ixs) => [...ixs, lh([{ address: T.address, role: AccountRole.READONLY }], [])]],
    ];
    for (const [name, f] of cases) {
      const v = await verifyWalletFirst(await wallet(c, buyer, f), c, { buyer: buyer.address, authority: T.address }, FLOORS);
      expect(v, name).toMatchObject({ ok: false, code: 'lighthouse-not-assertion' });
    }
  });

  it('accepts Phantom’s own assertions naming T (tags 6 and 10) and a memory instruction the buyer pays; T signs', async () => {
    const { buyer, T, c } = await setup('build-usdc-sol-authority-v1');
    const memory = (await generateKeyPairSigner()).address;
    const cases: [string, (ixs: Instruction[]) => Instruction[]][] = [
      ['AssertAccountInfoMulti (6) and AssertTokenAccountMulti (10) on T', (ixs) => [lh([{ address: T.address, role: AccountRole.WRITABLE_SIGNER }], [6, 4, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), ...ixs, lh([{ address: T.address, role: AccountRole.READONLY }], [10, 4, 1, 0])]],
      ['MemoryWrite paid by the buyer, naming no T', (ixs) => [memoryWrite(buyer.address, memory, buyer.address), ...ixs]],
    ];
    for (const [name, f] of cases) {
      const v = await verifyWalletFirst(await wallet(c, buyer, f), c, { buyer: buyer.address, authority: T.address }, FLOORS);
      expect(v.ok, name).toBe(true);
      if (v.ok) expect(await signAsAuthority(v.checked, T.keyPair, T.address), name).not.toBeNull();
    }
  });
});

describe('the wallet’s answer within the network’s limits (over-limits)', () => {
  it('refuses an answer over 4,096 bytes before T signs, and keeps Phantom’s observed ten assertions', async () => {
    const { buyer, T, c } = await setup('build-usdc-jup-authority-v1');
    const writable = c.instructions.flatMap((ix) => (ix.accounts ?? []).filter((a) => a.role === AccountRole.WRITABLE).map((a) => a.address));
    const targets = [...new Set(writable)];
    const assertion = (a: Address) => lh([{ address: a, role: AccountRole.READONLY }], [10, ...Array<number>(83).fill(1)]);
    const many = await wallet(c, buyer, (ixs) => [...targets.slice(0, 30).map(assertion), ...ixs]);
    expect(many.length).toBeGreaterThan(4096);
    expect(await verifyWalletFirst(many, c, { buyer: buyer.address, authority: T.address }, FLOORS)).toMatchObject({ ok: false, code: 'over-limits' });
    const ten = await wallet(c, buyer, (ixs) => [...targets.slice(0, 8).map(assertion), ...ixs, ...targets.slice(8, 10).map(assertion)]);
    expect(ten.length).toBeLessThanOrEqual(4096);
    const v = await verifyWalletFirst(ten, c, { buyer: buyer.address, authority: T.address }, FLOORS);
    expect(v.ok).toBe(true);
  });
});

describe('the network’s limits: the exact bounds', () => {
  // kit compiles no v1 message over 64 instructions or 64 accounts: those are hand-made answers
  const patchedAnswer = async (base: Uint8Array, buyer: Awaited<ReturnType<typeof generateKeyPairSigner>>, f: (m: V1Compiled) => V1Compiled) => {
    const tx = getTransactionDecoder().decode(base);
    const m = f(getCompiledTransactionMessageDecoder().decode(tx.messageBytes) as V1Compiled);
    const message = new Uint8Array(getCompiledTransactionMessageEncoder().encode(m as never));
    const out = new Uint8Array(message.length + 64 * 2);
    out.set(message);
    out.set(await signBytes(buyer.keyPair.privateKey, message), message.length);
    return out;
  };

  it('4,096 bytes accepted, 4,097 refused; 64 instructions accepted, 65 refused; 64 accounts accepted, 65 refused', async () => {
    const { buyer, T, c } = await setup('build-usdc-sol-authority-v1');
    const who = { buyer: buyer.address, authority: T.address };
    const one = (d: number) => (ixs: Instruction[]) => [lh([{ address: buyer.address, role: AccountRole.READONLY }], [10, ...Array<number>(d).fill(1)]), ...ixs];
    const s0 = (await wallet(c, buyer, one(0))).length;
    const at4096 = await wallet(c, buyer, one(4096 - s0));
    const at4097 = await wallet(c, buyer, one(4097 - s0));
    expect([at4096.length, at4097.length]).toEqual([4096, 4097]);
    expect((await verifyWalletFirst(at4096, c, who, FLOORS)).ok).toBe(true);
    expect(await verifyWalletFirst(at4097, c, who, FLOORS)).toMatchObject({ ok: false, code: 'over-limits' });

    const n = c.instructions.length;
    const tiny = (k: number) => (ixs: Instruction[]) => [...Array.from({ length: k }, () => lh([{ address: buyer.address, role: AccountRole.READONLY }], [10, 1])), ...ixs];
    const ix64 = await wallet(c, buyer, tiny(64 - n));
    expect((await verifyWalletFirst(ix64, c, who, FLOORS)).ok).toBe(true);
    const ix65 = await patchedAnswer(ix64, buyer, (m) => ({ ...m, numInstructions: 65, instructionHeaders: [m.instructionHeaders[0]!, ...m.instructionHeaders], instructionPayloads: [m.instructionPayloads[0]!, ...m.instructionPayloads] }));
    expect(ix65.length).toBeLessThan(4096);
    const v65 = await verifyWalletFirst(ix65, c, who, FLOORS);
    expect(v65).toMatchObject({ ok: false, code: 'over-limits' });

    const named = new Set(c.instructions.flatMap((ix) => [ix.programAddress, ...(ix.accounts ?? []).map((a) => a.address)]));
    named.add(buyer.address);
    named.add(T.address);
    const fresh = await Promise.all(Array.from({ length: 70 }, async () => (await generateKeyPairSigner()).address));
    const extra = (k: number) => (ixs: Instruction[]) => [lh(fresh.slice(0, k).map((a) => ({ address: a, role: AccountRole.READONLY })), [10, 1]), ...ixs];
    const k64 = 64 - named.size - (named.has(LIGHTHOUSE_PROGRAM) ? 0 : 1);
    const acc64 = await wallet(c, buyer, extra(k64));
    expect(getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(acc64).messageBytes).staticAccounts).toHaveLength(64);
    expect((await verifyWalletFirst(acc64, c, who, FLOORS)).ok).toBe(true);
    // one more read-only account, named by the first Lighthouse instruction
    const acc65 = await patchedAnswer(acc64, buyer, (m) => ({
      ...m,
      numStaticAccounts: 65,
      staticAccounts: [...m.staticAccounts, fresh[69]!],
      header: { ...m.header, numReadonlyNonSignerAccounts: m.header.numReadonlyNonSignerAccounts + 1 },
      instructionHeaders: m.instructionHeaders.map((h, i) => (i === 0 ? { ...h, numInstructionAccounts: h.numInstructionAccounts + 1 } : h)),
      instructionPayloads: m.instructionPayloads.map((p, i) => (i === 0 ? { ...p, instructionAccountIndices: [...p.instructionAccountIndices, 64] } : p)),
    }));
    const v65a = await verifyWalletFirst(acc65, c, who, FLOORS);
    expect(v65a).toMatchObject({ ok: false, code: 'over-limits' });
  });
});
