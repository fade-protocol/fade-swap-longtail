// Round 12 of the funds review (30 November 2026): under the swap authority, a pool that records the
// buyer (its creator) no longer refuses his route; his own token accounts still do.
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
import { TOKEN_2022_PROGRAM } from '../token2022';
import { networkFeeOf, verifyComposed, verifySigned } from '../verify';
import { RENT_SYSVAR, rentExempt, type AccountState } from './effects';
import { signAsAuthority } from '../authority';
import { FUND_PER_ACCOUNT, JUPITER_PROGRAM, fundPerAccount, readJupiterSwap } from './jupiterCheck';
import { checkHeldState, preflight, type PreflightRpc } from './preflight';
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
const authorityWorld = async (name: string, edit: (w: { after: Map<Address, AccountState>; before: Map<Address, AccountState>; T: Address; buyer: Address; amountIn: bigint; fund: bigint; closes: readonly Address[] }) => void = () => {}) => {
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
  edit({ after, before, T, buyer, amountIn: jup.amountIn, fund, closes: s.side.authority!.closes });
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

const CPMM = address('CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C');
/** A CPMM-like pool account recording the buyer as its creator. */
const poolNaming = (buyer: Address): AccountState => {
  const d = new Uint8Array(637);
  d.set([247, 237, 227, 245, 215, 195, 222, 70]);
  d.set(enc.encode(buyer), 40);
  return { exists: true, owner: CPMM, lamports: rentExempt(637, MAINNET_RENT), data: d };
};

describe('a pool that records the buyer, under the swap authority', () => {
  it('passes: no route holds his signature, and the pool keeps its lamports, owner and size', async () => {
    const { r } = await authorityWorld('build-usdc-jup-authority-v1', ({ after, before, buyer }) => {
      before.set(LEFT, poolNaming(buyer));
      after.set(LEFT, poolNaming(buyer));
    });
    expect(r).toMatchObject({ ok: true });
  });

  it('a token account the buyer owns (with a delegate) is still refused under the authority', async () => {
    const { r } = await authorityWorld('build-usdc-jup-authority-v1', ({ after, before, buyer }) => {
      before.set(LEFT, tokenAccount(USDC, buyer, 5_000_000n));
      after.set(LEFT, tokenAccount(USDC, buyer, 5_000_000n));
    });
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/token account of the buyer/) });
  });

  it('without an authority, an account naming the buyer is still refused', () => {
    const buyer = addr(1);
    const seen = [{ address: LEFT, owner: CPMM as string, space: 637, data: poolNaming(buyer).data, writable: true }];
    expect(checkHeldState(buyer, seen, new Set(), new Set())).toMatch(/names the buyer/);
    expect(checkHeldState(buyer, seen, new Set(), new Set(), true)).toBeNull();
  });
});

void FUND_PER_ACCOUNT;
void fundPerAccount;
void networkFeeOf;
void verifyComposed;
void verifySigned;
void signAsAuthority;
void createAtaIdempotent;
void findAta;
void partiallySignTransaction;
void getTransactionDecoder;
void getTransactionEncoder;
void RECORDED_AUTHORITY_BUILDS;
void RENT_SYSVAR;
void enc;
void ({} as Instruction | undefined);
void TOKEN_PROGRAM;

describe('a fee withheld in an account of the swap authority (Token-2022 phase 2)', () => {
  /** T's account of a fee token, empty, with `withheld` in its TransferFeeAmount. */
  const tFeeAccount = (owner: Address, withheld: bigint): AccountState => {
    const d = new Uint8Array(178);
    d.set(enc.encode(addr(44)), 0);
    d.set(enc.encode(owner), 32);
    d[108] = 1;
    d[165] = 2;
    const v = new DataView(d.buffer);
    v.setUint16(166, 2, true);
    v.setUint16(168, 8, true);
    v.setBigUint64(170, withheld, true);
    return { exists: true, owner: TOKEN_2022_PROGRAM, lamports: ATA_RENT, data: d };
  };
  /** One of T's closes left open after the swap as an empty fee-token account, its rent out of T's funding. */
  const run = async (withheld: bigint) =>
    (
      await authorityWorld('build-usdc-jup-authority-v1', ({ after, T, fund, closes }) => {
        after.set(closes[0], tFeeAccount(T, withheld));
        after.set(T, plain(fund - ATA_RENT));
      })
    ).r;

  it('passes empty with nothing withheld, and is refused at the probe with a fee withheld (its close would fail)', async () => {
    expect(await run(0n)).toMatchObject({ ok: true });
    expect(await run(1n)).toEqual({ ok: false, reason: 'the swap leaves a fee withheld in an account of the swap authority' });
  });
});
