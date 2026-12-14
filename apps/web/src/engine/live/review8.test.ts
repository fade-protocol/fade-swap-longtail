// Round 8 of the funds review (30 November 2026): the fee of two signatures, T's float, the
// funding sized from the rent, the recorded shapes under an authority, and rules left unbitten.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  AccountRole,
  address,
  generateKeyPairSigner,
  getAddressDecoder,
  getAddressEncoder,
  getBase64Decoder,
  getTransactionDecoder,
  getTransactionEncoder,
  partiallySignTransaction,
  type Address,
  type Instruction,
} from '@solana/kit';
import { TOKEN_PROGRAM, selfIntegratedAddresses } from '@swapback/fade';
import { compose, createAtaIdempotent } from '../compose';
import { findAta } from '../fade/state';
import { networkFeeOf, verifyComposed, verifyWalletFirst, type WalletChecked } from '../verify';
import { RENT_SYSVAR, rentExempt, type AccountState } from './effects';
import { signAsAuthority } from '../authority';
import { FUND_PER_ACCOUNT, JUPITER_PROGRAM, fundPerAccount, readJupiterSwap } from './jupiterCheck';
import { preflight, type PreflightRpc } from './preflight';
import { MAINNET_RENT, PROGRAM, RECORDED_AUTHORITY_BUILDS, RENT_STATE, SOL, USDC, authorityScenario, recorded } from './testing';

const enc = getAddressEncoder();
const SYSTEM = address('11111111111111111111111111111111');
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



/** Two signatures and the priority fee, computed apart from networkFeeOf. */
const twoSignatureFee = (c: { config: { priorityFeeLamports?: bigint } | null }) => 2n * 5_000n + (c.config?.priorityFeeLamports ?? 0n);
const LEFT = addr(71);
const ATA_RENT = 2_039_280n;

/**
 * An honest authority world for any recorded authority build (USDC in or out, SOL in or out), with
 * one more writable account in the swap (LEFT) that `edit` may fill, and the fee taken as two
 * signatures and the priority fee.
 */
const authorityWorld = async (name: string, edit: (w: { after: Map<Address, AccountState>; before: Map<Address, AccountState>; T: Address; buyer: Address; amountIn: bigint; fund: bigint }) => void = () => {}) => {
  const buyer = (await generateKeyPairSigner()).address;
  const T = (await generateKeyPairSigner()).address;
  const s = await authorityScenario(name, buyer, T);
  const c0 = await compose(s.input);
  const instructions = c0.instructions.map((x) => (x.programAddress === JUPITER_PROGRAM ? { ...x, accounts: [...x.accounts!, { address: LEFT, role: AccountRole.WRITABLE }] } : x));
  const c = { ...c0, instructions };
  const body = recorded(name);
  const inputMint = address(body.inputMint);
  const outputMint = address(body.outputMint);
  const jup = readJupiterSwap(new Uint8Array(s.build.swap.data!))!;
  const { integrator, entry } = await selfIntegratedAddresses(buyer, 0n, PROGRAM);
  const fund = s.side.authority!.fundLamports;
  const usdcIn = inputMint === USDC;
  const before = new Map<Address, AccountState>([[buyer, plain(10_000_000_000n)]]);
  if (usdcIn) before.set(s.buyerUsdc, tokenAccount(USDC, buyer, 1_000_000_000n));
  const after = new Map(before);
  let buyerSol = 10_000_000_000n - fund - twoSignatureFee(c) - 4_000_000n;
  for (const a of [integrator, entry]) after.set(a, plain(2_000_000n, PROGRAM, 100));
  if (usdcIn) after.set(s.buyerUsdc, tokenAccount(USDC, buyer, 1_000_000_000n - jup.amountIn - s.input.cost));
  else {
    after.set(s.buyerUsdc, tokenAccount(USDC, buyer, jup.minOut - s.input.cost));
    buyerSol -= ATA_RENT;
  }
  if (outputMint === SOL) buyerSol += jup.minOut; // into his wSOL account, closed to him
  else if (outputMint !== USDC) {
    after.set(s.destination, tokenAccount(outputMint, buyer, jup.minOut));
    buyerSol -= ATA_RENT;
  }
  // T spent the SOL paid in on its wrap; its accounts' rent went to them and back to the buyer
  after.set(T, plain(fund - (inputMint === SOL ? jup.amountIn : 0n)));
  after.set(buyer, plain(buyerSol));
  edit({ after, before, T, buyer, amountIn: jup.amountIn, fund });
  const r = await preflight(fakeRpc(before, after, new Set(RECORDED_PROGRAMS)).rpc, {
    buyer,
    program: PROGRAM,
    usdcMint: USDC,
    buyerUsdc: s.buyerUsdc,
    composed: c,
    leg: usdcIn ? 'usdcIn' : 'usdcOut',
    inputMint,
    outputMint,
    intermediates: s.build.routeMints.filter((m) => m !== inputMint && m !== outputMint),
    amountIn: jup.amountIn,
    minOut: jup.minOut,
    cost: s.input.cost,
    authority: T,
    authorityFund: s.side.authority!.fundLamports,
    authorityCloses: s.side.authority!.closes,
  });
  return { r, s, c, fund, T, buyer };
};

describe('A: the fee of two signatures', () => {
  it('networkFeeOf counts every signature the header requires', async () => {
    const s = await authorityScenario('build-usdc-jup-authority-v1', (await generateKeyPairSigner()).address, (await generateKeyPairSigner()).address);
    const c = await compose(s.input);
    expect(networkFeeOf(c)).toBe(twoSignatureFee(c));
    expect(networkFeeOf(c)).not.toBe(5_000n + (c.config?.priorityFeeLamports ?? 0n));
  });
});

describe('D: every recorded authority build, honest, through compose, verify and the preflight', () => {
  for (const name of RECORDED_AUTHORITY_BUILDS)
    it(`${name} passes, its fee two signatures, T's rest swept`, async () => {
      const { r, s, c, fund } = await authorityWorld(name);
      expect(await verifyComposed(s.input.buyer, (await compose(s.input)).instructions, s.expected)).toEqual({ ok: true });
      expect(r).toMatchObject({ ok: true });
      if (r.ok) expect(r.sweepLamports).toBe(fund - (recorded(name).inputMint === SOL ? BigInt(recorded(name).inAmount) : 0n));
      void c;
    });

  it('a single signature’s fee taken off the buyer is not what an honest swap shows: the two-signature world is', async () => {
    // the honest world takes 2 × 5,000; a networkFeeOf of one 5,000 refuses it (the mutation in the report)
    const { r } = await authorityWorld('build-usdc-jup-authority-v1');
    expect(r).toMatchObject({ ok: true });
  });
});

describe('B: T’s float drained to another account', () => {
  it('refuses T at fund − X with another account at +X (USDC in)', async () => {
    const X = 1_000_000n;
    const { r } = await authorityWorld('build-usdc-jup-authority-v1', ({ after, before, T, fund }) => {
      before.set(LEFT, plain(1_000_000n));
      after.set(LEFT, plain(1_000_000n + X));
      after.set(T, plain(fund - X));
    });
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/spends more of the buyer’s SOL/) });
  });

  it('refuses T losing part of the SOL paid in (SOL in)', async () => {
    const X = 10_000n;
    const { r } = await authorityWorld('build-sol-usdc-authority-v1', ({ after, before, T }) => {
      before.set(LEFT, plain(1_000_000n));
      after.set(LEFT, plain(1_000_000n + X));
      after.set(T, plain(after.get(T)!.lamports - X));
    });
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/SOL/) });
  });
});

describe('C: the funding sized from the rent', () => {
  it('is the token account rent by the sysvar plus a quarter, at today’s and SIMD-0438’s terms; a fixed amount without a sysvar', async () => {
    expect(fundPerAccount(MAINNET_RENT)).toBe((rentExempt(165, MAINNET_RENT) * 5n) / 4n);
    expect(fundPerAccount(MAINNET_RENT)).toBe(1_860_550n);
    const simd0438 = { lamportsPerByteYear: 6_960n, exemptionThreshold: 1 };
    expect(fundPerAccount(simd0438)).toBe((rentExempt(165, simd0438) * 5n) / 4n);
    expect(fundPerAccount(null)).toBe(FUND_PER_ACCOUNT);
    // the build funds exactly the accounts T opens, no spare one
    const s = await authorityScenario('build-usdc-sol-authority-v1', addr(1), (await generateKeyPairSigner()).address);
    const opened = s.side.authority!.fundLamports / fundPerAccount(MAINNET_RENT);
    expect(s.side.authority!.fundLamports % fundPerAccount(MAINNET_RENT)).toBe(0n);
    expect(opened).toBe(2n); // T's wSOL account (Jupiter's) and T's USDC input account (ours)
  });

  it('never exceeds the fixed amount, whatever rent the RPC answers', async () => {
    // a lying RPC: 1000 times today's lamports per byte-year, then the most the sysvar can encode
    const huge = { lamportsPerByteYear: MAINNET_RENT.lamportsPerByteYear * 1000n, exemptionThreshold: MAINNET_RENT.exemptionThreshold };
    expect((rentExempt(165, huge) * 5n) / 4n).toBe(1_860_550_000n);
    expect(fundPerAccount(huge)).toBe(FUND_PER_ACCOUNT);
    expect(FUND_PER_ACCOUNT).toBe(3_000_000n);
    expect(fundPerAccount({ lamportsPerByteYear: 1n << 60n, exemptionThreshold: 100 })).toBe(FUND_PER_ACCOUNT);
    // the old terms (3,480 lamports, 2 years) still fit under the cap, unchanged
    const legacy = { lamportsPerByteYear: 3_480n, exemptionThreshold: 2 };
    expect(fundPerAccount(legacy)).toBe(2_549_100n);
    // the build's funding follows: 2 accounts at most 2 x 3,000,000, not 2 x 1.86 SOL
    const s = await authorityScenario('build-usdc-sol-authority-v1', addr(1), (await generateKeyPairSigner()).address, { rent: huge });
    expect(s.side.authority!.fundLamports).toBe(FUND_PER_ACCOUNT * 2n);
  });
});

describe('E: the order and count rules under an authority', () => {
  const composed = async (name: string) => {
    const k = { buyer: await generateKeyPairSigner(), T: await generateKeyPairSigner() };
    const s = await authorityScenario(name, k.buyer.address, k.T.address);
    const c = await compose(s.input);
    return { k, s, c, ixs: [...c.instructions] };
  };
  const swapAt = (ixs: Instruction[]) => ixs.findIndex((i) => i.programAddress === JUPITER_PROGRAM);
  const moveTo = (ixs: Instruction[], from: number, to: number) => {
    const out = [...ixs];
    const [x] = out.splice(from, 1);
    out.splice(to, 0, x);
    return out;
  };

  it('refuses one of T’s accounts closed before the swap', async () => {
    const { k, s, ixs } = await composed('build-usdc-jup-authority-v1');
    const close = ixs.findIndex((i) => i.programAddress === TOKEN_PROGRAM && i.data?.[0] === 9 && i.accounts![2].address === k.T.address);
    expect(await verifyComposed(k.buyer.address, moveTo(ixs, close, swapAt(ixs)), s.expected)).toMatchObject({ ok: false, reason: expect.stringMatching(/closed before the swap/) });
  });

  it('refuses the buyer’s tokens moved to T after the swap', async () => {
    const { k, s, ixs } = await composed('build-usdc-jup-authority-v1');
    const move = ixs.findIndex((i) => i.programAddress === TOKEN_PROGRAM && i.data?.[0] === 3);
    expect(await verifyComposed(k.buyer.address, moveTo(ixs, move, swapAt(ixs) + 1), s.expected)).toMatchObject({ ok: false, reason: expect.stringMatching(/before the swap/) });
  });

  it('refuses T’s wSOL account closed twice, or not closed', async () => {
    const { k, s, ixs } = await composed('build-sol-usdc-authority-v1');
    const tWsol = await findAta(k.T.address, SOL);
    const close = ixs.findIndex((i) => i.programAddress === TOKEN_PROGRAM && i.data?.[0] === 9 && i.accounts![0].address === tWsol);
    expect(close).toBeGreaterThan(-1);
    expect(await verifyComposed(k.buyer.address, [...ixs.slice(0, close + 1), ixs[close], ...ixs.slice(close + 1)], s.expected)).toMatchObject({ ok: false });
    expect(await verifyComposed(k.buyer.address, ixs.filter((_, i) => i !== close), s.expected)).toMatchObject({ ok: false, reason: expect.stringMatching(/wSOL account is not closed/) });
  });

  it('refuses an account creation whose payer is not its owner', async () => {
    const { k, s, ixs } = await composed('build-usdc-jup-authority-v1');
    const b = k.buyer.address;
    const T = k.T.address;
    const tUsdc = await findAta(T, USDC);
    const bJup = await findAta(b, address(recorded('build-usdc-jup-authority-v1').outputMint));
    for (const bad of [createAtaIdempotent(b, tUsdc, T, USDC), createAtaIdempotent(T, bJup, b, address(recorded('build-usdc-jup-authority-v1').outputMint))]) {
      const at = ixs.findIndex((i) => i.programAddress === bad.programAddress && i.accounts![1].address === bad.accounts![1].address);
      const v = at >= 0 ? ixs.map((x, j) => (j === at ? bad : x)) : [bad, ...ixs];
      expect(await verifyComposed(b, v, s.expected)).toMatchObject({ ok: false, reason: expect.stringMatching(/someone other than the buyer/) });
    }
  });

  it('signAsAuthority refuses a key whose private half is not T’s', async () => {
    const { k, c } = await composed('build-usdc-jup-authority-v1');
    // the wallet signs first, T's slot empty; its bytes pass the check
    const walletSigned = new Uint8Array(getTransactionEncoder().encode(await partiallySignTransaction([k.buyer.keyPair], getTransactionDecoder().decode(c.wire))));
    const v = await verifyWalletFirst(walletSigned, c, { buyer: k.buyer.address, authority: k.T.address }, { computeUnits: 300_000, loadedAccountsData: 0 });
    expect(v.ok ? null : v.code).toBeNull();
    const checked = (v as { checked: WalletChecked }).checked;
    const other = await generateKeyPairSigner();
    const forged: CryptoKeyPair = { publicKey: k.T.keyPair.publicKey, privateKey: other.keyPair.privateKey };
    expect(await signAsAuthority(checked, forged, k.T.address)).toBeNull();
    // T's own key, last: the wallet's bytes with T's signature
    const both = (await signAsAuthority(checked, k.T.keyPair, k.T.address))!;
    expect(both).not.toBeNull();
    const sent = getTransactionDecoder().decode(both);
    expect(Buffer.from(sent.messageBytes).equals(Buffer.from(c.messageBytes))).toBe(true);
    expect(sent.signatures[k.buyer.address]).toEqual(getTransactionDecoder().decode(walletSigned).signatures[k.buyer.address]);
    expect(sent.signatures[k.T.address]).not.toBeNull();
  });
});

void RENT_SYSVAR;
void RENT_STATE;
void enc;
