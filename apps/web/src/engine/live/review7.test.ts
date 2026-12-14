// The ephemeral swap authority (round 7, 30 November 2026): Jupiter's only user is T, a fresh key
// per swap; the buyer's signature never reaches a route. Each rule here has a mutation that bites.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  decompileTransactionMessage,
  generateKeyPairSigner,
  getAddressDecoder,
  getAddressEncoder,
  getBase64Decoder,
  getCompiledTransactionMessageDecoder,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  getTransactionEncoder,
  partiallySignTransaction,
  signBytes,
  verifySignature,
  type Address,
  type Instruction,
  type KeyPairSigner,
  type SignatureBytes,
} from '@solana/kit';
import { TOKEN_PROGRAM, selfIntegratedAddresses } from '@swapback/fade';
import { compose } from '../compose';
import { findAta } from '../fade/state';
import { verifyComposed, verifySigned, verifyWalletFirst, type WalletChecked } from '../verify';
import { RENT_SYSVAR, type AccountState } from './effects';
import { signAsAuthority } from '../authority';
import { JUPITER_PROGRAM, readJupiterSwap, systemTransfer, tokenTransfer } from './jupiterCheck';
import { preflight, type PreflightRpc } from './preflight';
import { AUTHORITY_BUILDS, KNOWN_MINTS, PROGRAM, RENT_STATE, USDC, authorityScenario, recorded, type AuthorityScenario } from './testing';

const enc = getAddressEncoder();
const SYSTEM = address('11111111111111111111111111111111');
const PUMPSWAP = address('pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA');
const ATTACKER = address('7aDTsspkQNGKmrexAN7FLx9oxU3iPczSSvHNggyuqYkR');
const addr = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
const { executable: RECORDED_PROGRAMS } = JSON.parse(readFileSync(new URL('./fixtures/route-programs.json', import.meta.url), 'utf8')) as { executable: string[] };
const tokenAccount = (mint: Address, owner: Address, amount: bigint): AccountState => {
  const d = new Uint8Array(165);
  d.set(enc.encode(mint), 0);
  d.set(enc.encode(owner), 32);
  new DataView(d.buffer).setBigUint64(64, amount, true);
  d[108] = 1;
  return { exists: true, owner: TOKEN_PROGRAM, lamports: 2_039_280n, data: d };
};
const plain = (lamports: bigint, owner: Address = SYSTEM, size = 0): AccountState => ({ exists: true, owner, lamports, data: new Uint8Array(size) });

/** A fake RPC: `programs` are executable; `missing` are answered null in every read. */
const fakeRpc = (before: Map<Address, AccountState>, after: Map<Address, AccountState>, programs: ReadonlySet<string>, missing: ReadonlySet<string> = new Set(), rentState: AccountState = RENT_STATE) => {
  const b64 = getBase64Decoder();
  const flagReads: Address[][] = [];
  const encoded = (a: Address, s: AccountState | undefined) =>
    s?.exists && !missing.has(a) ? { data: [b64.decode(s.data), 'base64'] as const, owner: s.owner!, lamports: s.lamports, executable: programs.has(a), rentEpoch: 0n, space: BigInt(s.data.length) } : null;
  const slice = (a: Address, s: AccountState | undefined) =>
    s?.exists
      ? { data: [b64.decode(s.data.subarray(0, 166)), 'base64'], owner: s.owner!, lamports: s.lamports, executable: programs.has(a), rentEpoch: 0n, space: BigInt(s.data.length) }
      : { data: ['', 'base64'], owner: SYSTEM, lamports: 1n, executable: programs.has(a), rentEpoch: 0n, space: 0n };
  const rpc = {
    getMultipleAccounts: (addresses: Address[], cfg?: { dataSlice?: unknown }) => ({
      send: async () => {
        if (cfg?.dataSlice) flagReads.push(addresses);
        return {
          context: { slot: 1n },
          value: addresses.map((a) =>
            cfg?.dataSlice
              ? missing.has(a)
                ? null
                : slice(a, before.get(a))
              : encoded(a, a === RENT_SYSVAR ? rentState : before.get(a)),
          ),
        };
      },
    }),
    simulateTransaction: (_w: string, cfg: { accounts: { addresses: Address[] } }) => ({
      send: async () => ({ context: { slot: 1n }, value: { err: null, unitsConsumed: 300_000n, logs: [], accounts: cfg.accounts.addresses.map((a) => encoded(a, after.get(a))) } }),
    }),
  } as unknown as PreflightRpc;
  return { rpc, flagReads };
};


/** The fee of a message under a swap authority, computed apart from networkFeeOf: two signatures and the priority fee. */
const twoSignatureFee = (c: { config: { priorityFeeLamports?: bigint } | null }) => 2n * 5_000n + (c.config?.priorityFeeLamports ?? 0n);

const keys = async () => ({ buyer: await generateKeyPairSigner(), T: await generateKeyPairSigner() });
const at = async (name: string) => {
  const k = await keys();
  const s = await authorityScenario(name, k.buyer.address, k.T.address);
  const c = await compose(s.input);
  return { k, s, c, ixs: [...c.instructions] };
};
const swapAt = (ixs: Instruction[]) => ixs.findIndex((i) => i.programAddress === JUPITER_PROGRAM);
const withSwapAccount = (ixs: Instruction[], f: (a: NonNullable<Instruction['accounts']>) => NonNullable<Instruction['accounts']>) =>
  ixs.map((x) => (x.programAddress === JUPITER_PROGRAM ? { ...x, accounts: f([...x.accounts!]) } : x));

describe('the recorded builds under an ephemeral authority', () => {
  for (const name of AUTHORITY_BUILDS)
    it(`${name} composes and verifies, and its swap never names the buyer`, async () => {
      const { k, s, c } = await at(name);
      expect(await verifyComposed(k.buyer.address, c.instructions, s.expected)).toEqual({ ok: true });
      const swap = c.instructions.find((i) => i.programAddress === JUPITER_PROGRAM)!;
      expect(swap.accounts!.some((a) => a.address === k.buyer.address)).toBe(false);
      expect(c.wire.length).toBeLessThan(4_096);
    });
});

describe('the buyer is never named by the swap', () => {
  for (const name of AUTHORITY_BUILDS)
    it(`refuses ${name} naming the buyer, or another of his accounts, in its swap instruction`, async () => {
      const { k, s, ixs } = await at(name);
      const b = k.buyer.address;
      // put in place of the route's last account, so the count stays within the limit
      const replaceLast = (a: NonNullable<Instruction['accounts']>, m: { address: Address; role: AccountRole }) => [...a.slice(0, -1), m];
      for (const role of [AccountRole.READONLY, AccountRole.WRITABLE, AccountRole.READONLY_SIGNER])
        expect(await verifyComposed(b, withSwapAccount(ixs, (a) => replaceLast(a, { address: b, role })), s.expected)).toMatchObject({ ok: false, reason: expect.stringMatching(/names the buyer|signature/) });
      const body = recorded(name);
      const other = KNOWN_MINTS.find((m) => m !== body.inputMint && m !== body.outputMint && m !== USDC)!;
      const his = await findAta(b, other);
      expect(await verifyComposed(b, withSwapAccount(ixs, (a) => replaceLast(a, { address: his, role: AccountRole.WRITABLE })), s.expected)).toMatchObject({ ok: false, reason: expect.stringMatching(/buyer’s accounts/) });
      // and the buyer in T's slot (the swap run under him)
      const slot = new Uint8Array(ixs[swapAt(ixs)].data!)[0] === 0xbb ? 0 : 1;
      expect(await verifyComposed(b, withSwapAccount(ixs, (a) => a.map((m, i) => (i === slot ? { ...m, address: b } : m))), s.expected)).toMatchObject({ ok: false });
    });

  it('pins the destination to the buyer’s own account', async () => {
    const { k, s, ixs } = await at('build-usdc-jup-authority-v1');
    const slot = 5;
    for (const other of [ATTACKER, await findAta(k.T.address, address(recorded('build-usdc-jup-authority-v1').outputMint))])
      expect(await verifyComposed(k.buyer.address, withSwapAccount(ixs, (a) => a.map((m, i) => (i === slot ? { ...m, address: other } : m))), s.expected)).toMatchObject({ ok: false });
  });

  it('refuses our own fixed instructions bent: tokens moved elsewhere, more SOL to T, a second sweep, T’s account closed to someone else', async () => {
    const { k, s, ixs } = await at('build-usdc-jup-authority-v1');
    const b = k.buyer.address;
    const T = k.T.address;
    const move = ixs.findIndex((i) => i.programAddress === TOKEN_PROGRAM && i.data?.[0] === 3);
    const bent: [Instruction[], RegExp][] = [
      [ixs.map((x, j) => (j === move ? tokenTransfer(s.buyerUsdc, ATTACKER, b, s.side.authority!.moveIn!.amount) : x)), /tokens moved somewhere other/],
      [ixs.map((x, j) => (j === move ? tokenTransfer(s.buyerUsdc, s.side.authority!.moveIn!.to, b, s.side.authority!.moveIn!.amount + 1n) : x)), /tokens moved somewhere other/],
      [ixs.map((x) => (x.programAddress === SYSTEM && x.accounts![0].address === b ? systemTransfer(b, T, s.side.authority!.fundLamports + 1n) : x)), /more SOL sent to the swap authority/],
      [[...ixs, systemTransfer(T, b, 0n)], /more than one sweep/],
      [[...ixs, systemTransfer(b, ATTACKER, 1n)], /SOL sent somewhere other/],
      [ixs.map((x) => (x.programAddress === TOKEN_PROGRAM && x.data?.[0] === 9 && x.accounts![2].address === T ? { ...x, accounts: [x.accounts![0], { address: ATTACKER, role: AccountRole.WRITABLE }, x.accounts![2]] } : x)), /closed to someone other than the buyer/],
      // the sweep dropped
      [ixs.filter((x) => !(x.programAddress === SYSTEM && x.accounts![0].address === T)), /not swept back/],
    ];
    for (const [v, reason] of bent) expect(await verifyComposed(b, v, s.expected)).toMatchObject({ ok: false, reason: expect.stringMatching(reason) });
  });
});

describe('T ends with nothing, in the pre-sign simulation', () => {
  const world = async (edit: (after: Map<Address, AccountState>, s: AuthorityScenario, T: Address) => void = () => {}) => {
    const { k, s, c } = await at('build-usdc-jup-authority-v1');
    const b = k.buyer.address;
    const T = k.T.address;
    const jup = readJupiterSwap(new Uint8Array(s.build.swap.data!))!;
    const { integrator, entry } = await selfIntegratedAddresses(b, 0n, PROGRAM);
    const fund = s.side.authority!.fundLamports;
    const before = new Map<Address, AccountState>([
      [b, plain(10_000_000_000n)],
      [s.buyerUsdc, tokenAccount(USDC, b, 1_000_000_000n)],
    ]);
    const after = new Map(before);
    after.set(s.buyerUsdc, tokenAccount(USDC, b, 1_000_000_000n - jup.amountIn - s.input.cost));
    const out = address(recorded('build-usdc-jup-authority-v1').outputMint);
    after.set(s.destination, tokenAccount(out, b, jup.minOut));
    for (const a of [integrator, entry]) after.set(a, plain(2_000_000n, PROGRAM, 100));
    // T got the fund; its accounts were opened from it and closed back to the buyer: T keeps the fund
    after.set(T, plain(fund));
    after.set(b, plain(10_000_000_000n - fund - twoSignatureFee(c) - 2_039_280n - 4_000_000n));
    edit(after, s, T);
    const r = await preflight(fakeRpc(before, after, new Set(RECORDED_PROGRAMS)).rpc, {
      buyer: b,
      program: PROGRAM,
      usdcMint: USDC,
      buyerUsdc: s.buyerUsdc,
      composed: c,
      leg: 'usdcIn',
      inputMint: USDC,
      outputMint: out,
      intermediates: s.build.routeMints.filter((m) => m !== USDC && m !== out),
      amountIn: jup.amountIn,
      minOut: jup.minOut,
      cost: s.input.cost,
      authority: T,
      authorityFund: s.side.authority!.fundLamports,
      authorityCloses: s.side.authority!.closes,
    });
    return { r, fund };
  };

  it('the honest swap passes, and the sweep returns T’s whole rest', async () => {
    const { r, fund } = await world();
    expect(r).toMatchObject({ ok: true, sweepLamports: fund });
  });

  it('refuses a token account of T left behind', async () => {
    // the leftover account is one the transaction writes: among the swap's writable accounts
    const w = await worldWritable((after, T) => after.set(LEFT, tokenAccount(USDC, T, 5n)));
    expect(w).toMatchObject({ ok: false, reason: expect.stringMatching(/token account of the swap authority/) });
  });

  it('refuses lamports T keeps in a way no sweep returns (assigned, or given data)', async () => {
    for (const change of [(s: AccountState) => ({ ...s, owner: PUMPSWAP }), (s: AccountState) => ({ ...s, data: new Uint8Array(8) })]) {
      const { r } = await world((after, _s, T) => after.set(T, change(after.get(T)!)));
      expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/swap authority keeps lamports/) });
    }
  });

  it('refuses an account the route opens and nobody can close (a per-user PDA)', async () => {
    const w = await worldWritable((after) => after.set(LEFT, plain(1_259_840n, PUMPSWAP, 120)));
    expect(w).toMatchObject({ ok: false, reason: expect.stringMatching(/nobody can close/) });
  });
});

/** The honest authority world with one more writable account in the swap, `LEFT`, that `edit` may fill. */
const LEFT = addr(71);
const worldWritable = async (edit: (after: Map<Address, AccountState>, T: Address) => void) => {
  const k = await keys();
  const b = k.buyer.address;
  const T = k.T.address;
  const s = await authorityScenario('build-usdc-jup-authority-v1', b, T);
  const c0 = await compose(s.input);
  const instructions = c0.instructions.map((x) => (x.programAddress === JUPITER_PROGRAM ? { ...x, accounts: [...x.accounts!, { address: LEFT, role: AccountRole.WRITABLE }] } : x));
  const c = { ...c0, instructions };
  const jup = readJupiterSwap(new Uint8Array(s.build.swap.data!))!;
  const { integrator, entry } = await selfIntegratedAddresses(b, 0n, PROGRAM);
  const fund = s.side.authority!.fundLamports;
  const out = address(recorded('build-usdc-jup-authority-v1').outputMint);
  const before = new Map<Address, AccountState>([
    [b, plain(10_000_000_000n)],
    [s.buyerUsdc, tokenAccount(USDC, b, 1_000_000_000n)],
  ]);
  const after = new Map(before);
  after.set(s.buyerUsdc, tokenAccount(USDC, b, 1_000_000_000n - jup.amountIn - s.input.cost));
  after.set(s.destination, tokenAccount(out, b, jup.minOut));
  for (const a of [integrator, entry]) after.set(a, plain(2_000_000n, PROGRAM, 100));
  after.set(T, plain(fund));
  after.set(b, plain(10_000_000_000n - fund - twoSignatureFee(c) - 2_039_280n - 4_000_000n));
  edit(after, T);
  return preflight(fakeRpc(before, after, new Set(RECORDED_PROGRAMS)).rpc, {
    buyer: b,
    program: PROGRAM,
    usdcMint: USDC,
    buyerUsdc: s.buyerUsdc,
    composed: c,
    leg: 'usdcIn',
    inputMint: USDC,
    outputMint: out,
    intermediates: s.build.routeMints.filter((m) => m !== USDC && m !== out),
    amountIn: jup.amountIn,
    minOut: jup.minOut,
    cost: s.input.cost,
    authority: T,
    authorityFund: s.side.authority!.fundLamports,
    authorityCloses: s.side.authority!.closes,
  });
};

describe('signing order: the wallet first, T’s slot empty, then T over the message it returned (10 December 2026)', () => {
  // Phantom blocked every swap whose T had signed first as "This dApp could be malicious": the
  // wallet signs first, then the page's other signers (docs/architecture.md §5); every allowed and
  // refused change is in walletFirst.test.ts, the order itself here
  const FLOORS = { computeUnits: 300_000, loadedAccountsData: 0 };
  const who = (k: { buyer: KeyPairSigner; T: KeyPairSigner }) => ({ buyer: k.buyer.address, authority: k.T.address });
  const signWith = async (signer: KeyPairSigner, wire: Uint8Array) =>
    new Uint8Array(getTransactionEncoder().encode(await partiallySignTransaction([signer.keyPair], getTransactionDecoder().decode(wire))));
  /** `wire` with `who`'s slot set to `sig`, null emptying it: what a wallet could hand back. */
  const withSlot = (wire: Uint8Array, slot: Address, sig: Uint8Array | null) => {
    const tx = getTransactionDecoder().decode(wire);
    return new Uint8Array(getTransactionEncoder().encode({ ...tx, signatures: { ...tx.signatures, [slot]: sig as SignatureBytes | null } }));
  };
  /** Both signatures of the bytes to send verify over `messageBytes`, and there are no others. */
  const bothVerify = async (wire: Uint8Array, messageBytes: Uint8Array, signers: Address[]) => {
    const tx = getTransactionDecoder().decode(wire);
    if (!Buffer.from(tx.messageBytes).equals(Buffer.from(messageBytes))) return false;
    for (const who of signers) if (!tx.signatures[who] || !(await verifySignature(await getPublicKeyFromAddress(who), tx.signatures[who]!, messageBytes))) return false;
    return Object.keys(tx.signatures).length === signers.length;
  };
  /** The recorded build under T, composed, and the wallet's signature over it, T's slot left empty. */
  const signedByWallet = async () => {
    const { k, s, c } = await at('build-usdc-jup-authority-v1');
    return { k, s, c, signed: await signWith(k.buyer, c.wire) };
  };

  it('the wallet is handed the message built with every slot empty: T signs nothing before it', async () => {
    const { k, c } = await at('build-usdc-jup-authority-v1');
    const tx = getTransactionDecoder().decode(c.wire);
    expect(Buffer.from(tx.messageBytes).equals(Buffer.from(c.messageBytes))).toBe(true);
    expect(Object.keys(tx.signatures)).toEqual([k.buyer.address, k.T.address]);
    expect(tx.signatures[k.buyer.address]).toBeNull();
    expect(tx.signatures[k.T.address]).toBeNull();
  });

  it('accepts the wallet’s bytes unchanged; T signs them as they are, both signatures over the message built', async () => {
    const { k, c, signed } = await signedByWallet();
    const v = await verifyWalletFirst(signed, c, who(k), FLOORS);
    expect(v.ok ? null : v.code).toBeNull();
    const checked = (v as { checked: WalletChecked }).checked;
    expect(checked.wire).toBe(signed);
    const both = (await signAsAuthority(checked, k.T.keyPair, k.T.address))!;
    expect(await bothVerify(both, c.messageBytes, [k.buyer.address, k.T.address])).toBe(true);
    // the wallet's signature as it returned it
    expect(getTransactionDecoder().decode(both).signatures[k.buyer.address]).toEqual(getTransactionDecoder().decode(signed).signatures[k.buyer.address]);
  });

  it('T never signs a wire that carries another message than the one checked', async () => {
    const { k, s, c, signed } = await signedByWallet();
    const checked = ((await verifyWalletFirst(signed, c, who(k), FLOORS)) as { checked: WalletChecked }).checked;
    const other = await compose({ ...s.input, cost: s.input.cost + 1n });
    expect(await signAsAuthority({ ...checked, wire: await signWith(k.buyer, other.wire) }, k.T.keyPair, k.T.address)).toBeNull();
  });

  it('refuses a message whose instructions the wallet changed (the entry’s cost moved): instruction-changed, nothing for T to sign', async () => {
    const { k, s, c } = await signedByWallet();
    const other = await compose({ ...s.input, cost: s.input.cost + 1n });
    expect(await verifyWalletFirst(await signWith(k.buyer, other.wire), c, who(k), FLOORS)).toMatchObject({ ok: false, code: 'instruction-changed' });
  });

  it('accepts a Lighthouse assertion appended naming T, and T signs the wallet’s message with it', async () => {
    const { k, c } = await at('build-usdc-jup-authority-v1');
    const lighthouse: Instruction = { programAddress: address('L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95'), accounts: [{ address: k.T.address, role: AccountRole.READONLY }], data: new Uint8Array([9]) };
    const message = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(c.messageBytes));
    const appended = compileTransaction(appendTransactionMessageInstructions([lighthouse], message));
    const returned = await signWith(k.buyer, new Uint8Array(getTransactionEncoder().encode(appended)));
    expect(Object.keys(getTransactionDecoder().decode(returned).signatures)).toEqual([k.buyer.address, k.T.address]);
    const v = await verifyWalletFirst(returned, c, who(k), FLOORS);
    expect(v.ok ? null : v.code).toBeNull();
    const both = (await signAsAuthority((v as { checked: WalletChecked }).checked, k.T.keyPair, k.T.address))!;
    expect(await bothVerify(both, new Uint8Array(appended.messageBytes), [k.buyer.address, k.T.address])).toBe(true);
  });

  it('refuses anything the wallet put in T’s slot: authority-slot-filled', async () => {
    const { k, c, signed } = await signedByWallet();
    const stranger = await generateKeyPairSigner();
    const foreign = await signBytes(stranger.keyPair.privateKey, c.messageBytes);
    expect(await verifyWalletFirst(withSlot(signed, k.T.address, foreign), c, who(k), FLOORS)).toMatchObject({ ok: false, code: 'authority-slot-filled' });
    const buyerSig = getTransactionDecoder().decode(signed).signatures[k.buyer.address]!;
    expect(await verifyWalletFirst(withSlot(signed, k.T.address, buyerSig), c, who(k), FLOORS)).toMatchObject({ ok: false, code: 'authority-slot-filled' });
  });

  it('refuses the buyer’s signature invalid, or missing: buyer-signature-invalid, buyer-not-signed', async () => {
    const { k, c, signed } = await signedByWallet();
    const bad = new Uint8Array(getTransactionDecoder().decode(signed).signatures[k.buyer.address]!);
    bad[0] ^= 0xff;
    expect(await verifyWalletFirst(withSlot(signed, k.buyer.address, bad), c, who(k), FLOORS)).toMatchObject({ ok: false, code: 'buyer-signature-invalid' });
    // the wire handed back as it was asked, the buyer's slot empty
    expect(await verifyWalletFirst(c.wire, c, who(k), FLOORS)).toMatchObject({ ok: false, code: 'buyer-not-signed' });
  });

  it('refuses bytes that are not a transaction; the buyer-only check never takes a swap under T', async () => {
    const { k, s, c, signed } = await signedByWallet();
    expect(await verifyWalletFirst(new Uint8Array([0x81, 2, 0]), c, who(k), FLOORS)).toMatchObject({ ok: false, code: 'not-a-transaction' });
    await expect(verifySigned(signed, c, s.expected)).rejects.toThrow(/verifyWalletFirst/);
  });
});

void RENT_SYSVAR;
void RENT_STATE;
void enc;
