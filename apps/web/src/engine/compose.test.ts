import { describe, expect, it } from 'vitest';
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  decompileTransactionMessage,
  generateKeyPairSigner,
  getCompiledTransactionMessageDecoder,
  partiallySignTransaction,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  getTransactionDecoder,
  getTransactionEncoder,
  signTransaction,
  type Address,
  type Blockhash,
  type Instruction,
  type KeyPairSigner,
  type V1TransactionConfig,
} from '@solana/kit';
import { FADE_PROGRAM_ADDRESS, isOpenEntry, parseOpenEntry, RECIPIENT_FUNDER_USDC, SELF_INTEGRATED_ROLES } from '@swapback/fade';
import { compose, createAtaIdempotent, MEMO_PROGRAM, COMPUTE_BUDGET_PROGRAM, type ComposeInput, type SwapLeg } from './compose';
import { oddsOf, tableFor } from './entryPlan';
import { shapeById } from './rewards';
import { MAX_COMPUTE_UNITS, MAX_WALLET_PRIORITY_FEE_LAMPORTS, maxPriorityFee, verifyComposed, verifySigned, verifyLimits, walletPriorityFeeCap, type Expected } from './verify';

const USDC_MINT = address('4Bhynkq8NVXwijur3SBuyZoDzAaMpqsD1XPdTY3kCxWQ');
const TREASURY = address('2Xa1Jjj35FvWuspDiJP2N4pomKfKMWeri9yxHciGq6nM');
const POOL_PROGRAM = address('SwaPpA9LAaLfeLi3a68M4DjnLqgtticKg6CnyNwgAC8');
const OTHER = address('GA5jhYrymnpMNrprG2qHQxEkztgYoNqvfKzvJWpLYAYW');
const BUYER_USDC = address('A4pPqkjBTD65xVqhWjPUvuYswBTo7PD24rf6HhcagUe4');
/** Fade Swap's share account (devnet): what a buyer's first entry stores. */
const FADE_SWAP_SHARE = address('GAqHCA1hqFYUzD18CsK5Rz1q7XWHZAnwLkUdDmLavGvA');
const table = tableFor(shapeById('quarter'));

const swapLeg = (buyer: Address): SwapLeg => ({
  setup: [],
  swap: {
    programAddress: POOL_PROGRAM,
    accounts: [
      { address: OTHER, role: AccountRole.READONLY },
      { address: buyer, role: AccountRole.READONLY_SIGNER },
    ],
    data: new Uint8Array([1, 2, 3]),
  },
  cleanup: [],
});

const input = (buyer: Address, over: Partial<ComposeInput> = {}): ComposeInput => ({
  buyer,
  buyerUsdc: BUYER_USDC,
  shareAccount: FADE_SWAP_SHARE,
  usdcMint: USDC_MINT,
  protocolTreasury: TREASURY,
  cost: 2_500_000n,
  table,
  nonce: 7n,
  activeChainId: 1n,
  nextChainId: 0n,
  maxCrankLamports: 10_000n,
  value: 250_000_000n,
  leg: 'usdcIn',
  swap: swapLeg(buyer),
  createAccounts: [],
  version: 0,
  blockhash: { blockhash: '4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM' as Blockhash, lastValidBlockHeight: 100n },
  computeUnits: 300_000,
  microLamports: 10_000n,
  ...over,
});

const expected = (buyer: Address, over: Partial<Expected> = {}): Expected => ({
  buyer,
  buyerUsdc: BUYER_USDC,
  shareAccount: FADE_SWAP_SHARE,
  usdcMint: USDC_MINT,
  protocolTreasury: TREASURY,
  cost: 2_500_000n,
  table,
  odds: oddsOf(table),
  nonce: 7n,
  maxCrankLamports: 10_000n,
  memo: 'fade:v1 order=250000000',
  leg: 'usdcIn',
  swapPrograms: [POOL_PROGRAM],
  checkSwap: (ix) => (ix.accounts?.[1]?.address === buyer ? null : 'the swap is not the buyer’s'),
  withSwap: true,
  ...over,
});

let signer: KeyPairSigner;
const buyer = async () => (signer ??= await generateKeyPairSigner()).address;

describe('compose', () => {
  it('puts exactly one open_entry in every transaction, before the swap when USDC is paid in', async () => {
    const b = await buyer();
    const c = await compose(input(b));
    const programs = c.instructions.map((ix) => ix.programAddress);
    expect(programs).toEqual([COMPUTE_BUDGET_PROGRAM, COMPUTE_BUDGET_PROGRAM, FADE_PROGRAM_ADDRESS, POOL_PROGRAM, MEMO_PROGRAM]);
    expect(c.instructions.filter((ix) => isOpenEntry(ix)).length).toBe(1);
  });

  it('puts the entry after the swap when USDC is received, the buyer’s USDC account created first', async () => {
    const b = await buyer();
    const ata = createAtaIdempotent(b, BUYER_USDC, b, USDC_MINT);
    const c = await compose(input(b, { leg: 'usdcOut', createAccounts: [ata] }));
    const programs = c.instructions.map((ix) => ix.programAddress);
    expect(programs.indexOf(POOL_PROGRAM)).toBeLessThan(programs.indexOf(FADE_PROGRAM_ADDRESS));
    expect(programs.indexOf(ata.programAddress)).toBeLessThan(programs.indexOf(POOL_PROGRAM));
  });

  it('opens with the buyer as his own integrator and, at his first entry, Fade Swap as the share account', async () => {
    const b = await buyer();
    const c = await compose(input(b));
    const open = parseOpenEntry(c.instructions.find((ix) => isOpenEntry(ix))!);
    expect(open.data.roles).toBe(RECIPIENT_FUNDER_USDC);
    expect(open.data.appShareBps).toBe(0n);
    expect(open.declared.payer).toBe(b);
    expect(open.declared.funderUsdc).toBe(BUYER_USDC);
    expect(open.tail).toEqual({ shareAccount: FADE_SWAP_SHARE, revealerState: open.tail.revealerState, chain: open.tail.chain, slotHashes: open.tail.slotHashes });
    expect(open.tail.recipient).toBeUndefined();
    const addresses = (c.instructions.find((ix) => isOpenEntry(ix))!.accounts ?? []).map((a) => a.address);
    expect(new Set(addresses).size).toBe(addresses.length);
  });

  it('keeps the share account a record already stores: his own USDC account collapses, never overwritten', async () => {
    const b = await buyer();
    const own = await compose(input(b, { shareAccount: BUYER_USDC }));
    const parsed = parseOpenEntry(own.instructions.find((ix) => isOpenEntry(ix))!);
    expect(parsed.data.roles).toBe(SELF_INTEGRATED_ROLES);
    expect(Object.keys(parsed.tail)).toEqual(['revealerState', 'chain', 'slotHashes']);
    expect(await verifyComposed(b, own.instructions, expected(b, { shareAccount: BUYER_USDC }))).toEqual({ ok: true });
    const other = await compose(input(b, { shareAccount: OTHER }));
    expect(parseOpenEntry(other.instructions.find((ix) => isOpenEntry(ix))!).tail.shareAccount).toBe(OTHER);
    expect(await verifyComposed(b, other.instructions, expected(b, { shareAccount: OTHER }))).toEqual({ ok: true });
  });

  it('names the queued chain only when asked', async () => {
    const b = await buyer();
    const c = await compose(input(b, { nextChainId: 2n }));
    expect(Object.keys(parseOpenEntry(c.instructions.find((ix) => isOpenEntry(ix))!).tail)).toEqual(['shareAccount', 'revealerState', 'chain', 'nextChain', 'slotHashes']);
  });

  it('budgets a v1 message in its header, with no compute budget instruction', async () => {
    const b = await buyer();
    const c = await compose(input(b, { version: 1 }));
    expect(c.instructions.some((ix) => ix.programAddress === COMPUTE_BUDGET_PROGRAM)).toBe(false);
    expect(c.config).toMatchObject({ computeUnitLimit: 300_000, priorityFeeLamports: 3_000n });
    expect(c.byteLimit).toBe(4_096);
    expect(verifyLimits(c.bytes, c.byteLimit, c.accounts)).toEqual({ ok: true });
  });
});

describe('verifyComposed (the allowlist)', () => {
  const variants = async () => {
    const b = await buyer();
    const c = await compose(input(b));
    return { b, c, ixs: c.instructions };
  };
  const replace = (ixs: Instruction[], i: number, ix: Instruction) => ixs.map((x, j) => (j === i ? ix : x));

  it('accepts what compose builds', async () => {
    const { b, ixs } = await variants();
    expect(await verifyComposed(b, ixs, expected(b))).toEqual({ ok: true });
  });

  it('refuses a fee payer other than the buyer', async () => {
    const { b, ixs } = await variants();
    expect((await verifyComposed(OTHER, ixs, expected(b))).ok).toBe(false);
  });

  it('refuses a program outside the allowlist', async () => {
    const { b, ixs } = await variants();
    const extra: Instruction = { programAddress: address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'), data: new Uint8Array([3]) };
    expect(await verifyComposed(b, [...ixs, extra], expected(b))).toMatchObject({ ok: false });
  });

  it('refuses two entries, and none', async () => {
    const { b, ixs } = await variants();
    const open = ixs.find((ix) => isOpenEntry(ix))!;
    expect(await verifyComposed(b, [...ixs, open], expected(b))).toMatchObject({ ok: false });
    expect(await verifyComposed(b, ixs.filter((ix) => ix !== open), expected(b))).toMatchObject({ ok: false });
  });

  it('refuses an entry whose cost, table or nonce differs from the screen', async () => {
    const { b, ixs } = await variants();
    expect((await verifyComposed(b, ixs, expected(b, { cost: 2_400_000n }))).ok).toBe(false);
    expect((await verifyComposed(b, ixs, expected(b, { table: tableFor(shapeById('full')) }))).ok).toBe(false);
    expect((await verifyComposed(b, ixs, expected(b, { nonce: 8n }))).ok).toBe(false);
  });

  it('refuses an entry whose reveal fee limit is not the one read, or above Fade’s bound', async () => {
    const { b, ixs } = await variants();
    const i = ixs.findIndex((ix) => isOpenEntry(ix));
    expect(parseOpenEntry(ixs[i]).data.maxCrankLamports).toBe(10_000n);
    expect((await verifyComposed(b, ixs, expected(b, { maxCrankLamports: 9_999n }))).ok).toBe(false);
    // max_crank_lamports is the data's last 8 bytes, little-endian
    const raised = new Uint8Array(ixs[i].data!);
    new DataView(raised.buffer).setBigUint64(raised.length - 8, 2_000_000n, true);
    const tampered = replace(ixs, i, { ...ixs[i], data: raised });
    expect(await verifyComposed(b, tampered, expected(b))).toMatchObject({ ok: false, reason: 'the reveal fee limit differs from the one read' });
    expect(await verifyComposed(b, tampered, expected(b, { maxCrankLamports: 2_000_000n }))).toMatchObject({ ok: false, reason: 'the reveal fee limit differs from the one read' });
    await expect(compose(input(b, { maxCrankLamports: 1_000_001n }))).rejects.toThrow(/reveal fee limit/);
  });

  it('refuses an entry whose recipient is not the buyer', async () => {
    const b = await buyer();
    const c = await compose(input(b));
    const i = c.instructions.findIndex((ix) => isOpenEntry(ix));
    const open = c.instructions[i];
    // roles byte at data length - 11 (roles u8, present u16, max_crank_lamports u64): recipient held by the treasury
    const data = new Uint8Array(open.data!);
    data[data.length - 11] = 1 | (3 << 2);
    expect(parseOpenEntry({ ...open, data }).data.roles).toBe(1 | (3 << 2));
    expect(await verifyComposed(b, replace(c.instructions, i, { ...open, data }), expected(b))).toMatchObject({ ok: false });
  });

  it('refuses a share account other than the expected one', async () => {
    const { b, ixs } = await variants();
    expect(await verifyComposed(b, ixs, expected(b, { shareAccount: OTHER }))).toMatchObject({ ok: false });
    expect(await verifyComposed(b, ixs, expected(b, { shareAccount: BUYER_USDC }))).toMatchObject({ ok: false });
  });

  it('refuses an account created for someone else, a changed memo, and a high priority fee', async () => {
    const { b, ixs } = await variants();
    const foreign = createAtaIdempotent(b, OTHER, OTHER, USDC_MINT);
    expect((await verifyComposed(b, [foreign, ...ixs], expected(b))).ok).toBe(false);
    expect((await verifyComposed(b, ixs, expected(b, { memo: 'fade:v1 order=1' }))).ok).toBe(false);
    const c2 = await compose(input(b, { microLamports: 50_000_000n }));
    expect((await verifyComposed(b, c2.instructions, expected(b))).ok).toBe(false);
  });

  it('refuses a swap leg its check rejects, and a missing swap', async () => {
    const b = await buyer();
    const c = await compose(input(b, { swap: { ...swapLeg(OTHER) } }));
    expect((await verifyComposed(b, c.instructions, expected(b))).ok).toBe(false);
    const alone = await compose(input(b, { swap: null }));
    expect((await verifyComposed(b, alone.instructions, expected(b))).ok).toBe(false);
    expect((await verifyComposed(b, alone.instructions, expected(b, { withSwap: false }))).ok).toBe(true);
  });
});

describe('verifySigned with the buyer the only signer (the tolerant check, no swap authority)', () => {
  const signed = async (wire: Uint8Array) =>
    new Uint8Array(getTransactionEncoder().encode(await signTransaction([signer.keyPair], getTransactionDecoder().decode(wire))));

  it('accepts the built message with the buyer’s signature, and sends exactly the wallet’s bytes', async () => {
    const b = await buyer();
    for (const version of [0, 1] as const) {
      const c = await compose(input(b, { version }));
      const s = await signed(c.wire);
      expect(await verifySigned(s, c, expected(b))).toEqual({ ok: true, wire: s });
    }
  });

  it('refuses an unsigned transaction, a signature over other bytes, and bytes that are not a transaction, each with its code', async () => {
    const b = await buyer();
    const c = await compose(input(b));
    expect(await verifySigned(c.wire, c, expected(b))).toMatchObject({ ok: false, code: 'buyer-not-signed' });
    const other = await compose(input(b, { cost: 2_400_000n }));
    const sig = await signed(other.wire);
    // the other message's signature in front of this message
    const forged = new Uint8Array(c.wire);
    forged.set(sig.subarray(1, 65), 1);
    expect(await verifySigned(forged, c, expected(b))).toMatchObject({ ok: false, code: 'buyer-signature-invalid' });
    expect(await verifySigned(new Uint8Array([1, 2, 3]), c, expected(b))).toMatchObject({ ok: false, code: 'not-a-transaction' });
  });

  const rebuilt = (b: Address, ixs: readonly Instruction[]) =>
    new Uint8Array(
      getTransactionEncoder().encode(
        compileTransaction(
          pipe(
            createTransactionMessage({ version: 0 }),
            (m) => setTransactionMessageFeePayer(b, m),
            (m) => setTransactionMessageLifetimeUsingBlockhash(input(b).blockhash, m),
            (m) => appendTransactionMessageInstructions(ixs, m),
          ),
        ),
      ),
    );

  it('accepts a wallet’s Lighthouse assertion, refuses a changed instruction, an unknown one and another signer, each with its code', async () => {
    const b = await buyer();
    const base = await compose(input(b));
    const lighthouse: Instruction = { programAddress: address('L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95'), data: new Uint8Array([9]) };
    const withLighthouse = await signed(rebuilt(b, [...base.instructions, lighthouse]));
    expect(await verifySigned(withLighthouse, base, expected(b))).toEqual({ ok: true, wire: withLighthouse });
    const changed = base.instructions.map((ix) =>
      ix.programAddress === MEMO_PROGRAM ? { ...ix, data: new TextEncoder().encode('fade:v1 order=1') } : ix,
    );
    expect(await verifySigned(await signed(rebuilt(b, changed)), base, expected(b))).toMatchObject({ ok: false, code: 'instruction-missing' });
    const unknown: Instruction = { programAddress: OTHER, data: new Uint8Array([1]) };
    expect(await verifySigned(await signed(rebuilt(b, [...base.instructions, unknown])), base, expected(b))).toMatchObject({ ok: false, code: 'instruction-added' });
    // a wallet instruction that asks another signature: a second slot the buyer's signature leaves empty
    const asking: Instruction = { ...lighthouse, accounts: [{ address: OTHER, role: AccountRole.READONLY_SIGNER }] };
    const partly = new Uint8Array(getTransactionEncoder().encode(await partiallySignTransaction([signer.keyPair], getTransactionDecoder().decode(rebuilt(b, [...base.instructions, asking])))));
    expect(await verifySigned(partly, base, expected(b))).toMatchObject({ ok: false, code: 'extra-signature' });
  });

  it('walletPriorityFeeCap: the lower of maxPriorityFee and 0.001 SOL, never below the fee built', () => {
    expect(MAX_WALLET_PRIORITY_FEE_LAMPORTS).toBe(1_000_000n);
    expect(walletPriorityFeeCap(300n, 30_000)).toBe(60_000n);
    expect(walletPriorityFeeCap(300n, MAX_COMPUTE_UNITS)).toBe(1_000_000n);
    expect(walletPriorityFeeCap(1_500_000n, MAX_COMPUTE_UNITS)).toBe(1_500_000n);
    expect(walletPriorityFeeCap(1_500_000n, 100_000)).toBe(maxPriorityFee(100_000));
  });

  // the Seeker wallet and Solflare raise a v1 priority fee, 300 to 3,000 lamports (docs/spikes/2026-12-12-wallet-v1.md)
  describe('a v1 budget the wallet changed', () => {
    const v1 = async (b: Address) => compose(input(b, { version: 1 }));
    type Built = Awaited<ReturnType<typeof v1>>;
    /** The built v1 message, its budget and instructions edited as a wallet would, signed by the buyer. */
    const walletEdit = async (base: Built, config: Partial<V1TransactionConfig>, ixs?: (built: readonly Instruction[]) => Instruction[]) => {
      const m = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(base.messageBytes)) as ReturnType<typeof decompileTransactionMessage> & { version: 1 };
      const edited = ixs ? { ...m, instructions: ixs(m.instructions) } : m;
      return signed(new Uint8Array(getTransactionEncoder().encode(compileTransaction(setTransactionMessageConfig({ ...base.config!, ...config }, edited as typeof m)))));
    };

    it('accepts a priority fee raised within maxPriorityFee of the limit built, up to it exactly', async () => {
      const b = await buyer();
      const base = await v1(b);
      const fee = base.config!.priorityFeeLamports!;
      for (const raised of [fee + 1n, fee * 10n, maxPriorityFee(base.config!.computeUnitLimit!)]) {
        const s = await walletEdit(base, { priorityFeeLamports: raised });
        expect(await verifySigned(s, base, expected(b))).toEqual({ ok: true, wire: s });
      }
    });

    it('at the 1.4M unit ceiling, caps the raised fee at MAX_WALLET_PRIORITY_FEE_LAMPORTS (0.001 SOL), not maxPriorityFee', async () => {
      const b = await buyer();
      const base = await compose(input(b, { version: 1, computeUnits: MAX_COMPUTE_UNITS, microLamports: 1_000n }));
      expect(base.config!.priorityFeeLamports).toBe(1_400n);
      expect(maxPriorityFee(MAX_COMPUTE_UNITS)).toBe(2_800_000n);
      const at = await walletEdit(base, { priorityFeeLamports: MAX_WALLET_PRIORITY_FEE_LAMPORTS });
      expect(await verifySigned(at, base, expected(b))).toEqual({ ok: true, wire: at });
      for (const priorityFeeLamports of [MAX_WALLET_PRIORITY_FEE_LAMPORTS + 1n, maxPriorityFee(MAX_COMPUTE_UNITS)])
        expect(await verifySigned(await walletEdit(base, { priorityFeeLamports }), base, expected(b))).toMatchObject({ ok: false, code: 'priority-fee-out-of-bounds' });
    });

    it('refuses a priority fee lowered, or raised one lamport above its bound: priority-fee-out-of-bounds', async () => {
      const b = await buyer();
      const base = await v1(b);
      for (const priorityFeeLamports of [base.config!.priorityFeeLamports! - 1n, 0n, maxPriorityFee(base.config!.computeUnitLimit!) + 1n])
        expect(await verifySigned(await walletEdit(base, { priorityFeeLamports }), base, expected(b))).toMatchObject({ ok: false, code: 'priority-fee-out-of-bounds' });
    });

    it('refuses any other budget field changed, raised fee or not: version-or-config-changed', async () => {
      const b = await buyer();
      const base = await v1(b);
      const k = base.config!;
      const raised = k.priorityFeeLamports! + 2_700n;
      for (const change of [
        { computeUnitLimit: k.computeUnitLimit! + 1 },
        { computeUnitLimit: k.computeUnitLimit! - 1, priorityFeeLamports: raised },
        { loadedAccountsDataSizeLimit: k.loadedAccountsDataSizeLimit! - 1 },
        { heapSize: 64 * 1024 },
        { heapSize: 64 * 1024, priorityFeeLamports: raised },
      ])
        expect(await verifySigned(await walletEdit(base, change), base, expected(b))).toMatchObject({ ok: false, code: 'version-or-config-changed' });
    });

    it('with a raised fee, still refuses an instruction outside WALLET_PROGRAMS, a compute budget instruction, and a second signer’s slot', async () => {
      const b = await buyer();
      const base = await v1(b);
      const fee = { priorityFeeLamports: base.config!.priorityFeeLamports! + 2_700n };
      const other = await generateKeyPairSigner();
      const unknown: Instruction = { programAddress: OTHER, data: new Uint8Array([1]) };
      expect(await verifySigned(await walletEdit(base, fee, (ixs) => [...ixs, unknown]), base, expected(b))).toMatchObject({ ok: false, code: 'instruction-added' });
      const price: Instruction = { programAddress: COMPUTE_BUDGET_PROGRAM, data: new Uint8Array([3, 1, 0, 0, 0, 0, 0, 0, 0]) };
      expect(await verifySigned(await walletEdit(base, fee, (ixs) => [price, ...ixs]), base, expected(b))).toMatchObject({ ok: false, code: 'instruction-added' });
      // a Lighthouse instruction that asks another signature: a second signer slot, filled or empty, is refused
      const asking: Instruction = { programAddress: address('L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95'), data: new Uint8Array([9]), accounts: [{ address: other.address, role: AccountRole.READONLY_SIGNER }] };
      const m = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(base.messageBytes)) as ReturnType<typeof decompileTransactionMessage> & { version: 1 };
      const two = compileTransaction(setTransactionMessageConfig({ ...base.config!, ...fee }, { ...m, instructions: [...m.instructions, asking] } as typeof m));
      const filled = new Uint8Array(getTransactionEncoder().encode(await signTransaction([signer.keyPair, other.keyPair], two)));
      expect(await verifySigned(filled, base, expected(b))).toMatchObject({ ok: false, code: 'extra-signature' });
      const empty = new Uint8Array(getTransactionEncoder().encode(await partiallySignTransaction([signer.keyPair], two)));
      expect(await verifySigned(empty, base, expected(b))).toMatchObject({ ok: false, code: 'extra-signature' });
    });
  });
});
