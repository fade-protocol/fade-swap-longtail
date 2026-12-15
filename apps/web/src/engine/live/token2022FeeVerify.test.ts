// Token-2022 tokens with a transfer fee through the verifier (phase 2, docs/architecture.md §5):
// real Jupiter v1 builds (fixtures/m4t22, read-only on 14 December 2026: OPENAI and SI paid, OPENAI,
// SI and MASK received) composed under the swap authority T with their mints as read on chain at
// epoch 1114 (fixtures/token2022). The good composition passes, probe and final; each mutation of
// the fee move, the harvest or their order is refused with its reason.
import { describe, expect, it } from 'vitest';
import { AccountRole, generateKeyPairSigner, type Address, type Instruction } from '@solana/kit';
import { TOKEN_PROGRAM } from '@swapback/fade';
import { compose } from '../compose';
import { findAta } from '../fade/state';
import { TOKEN_2022_PROGRAM, feeOf, grossFor } from '../token2022';
import { verifyComposed, type Expected } from '../verify';
import { JUPITER_PROGRAM, checkJupiterSwap, harvestWithheld, readJupiterSwap, tokenTransferChecked, tokenTransferCheckedWithFee } from './jupiterCheck';
import { RECORDED_MINTS, RECORDED_TOKEN_PROGRAMS, USDC, authorityScenario, forAuthority, workerBuild } from './testing';
import { parseBuild } from './api';

const OPENAI = RECORDED_MINTS.OPENAI.mint;
const SI = RECORDED_MINTS.SI.mint;
const MASK = RECORDED_MINTS.MASK.mint;

const setup = async (name: string, o: { probe?: boolean } = {}) => {
  const buyer = (await generateKeyPairSigner()).address;
  const T = (await generateKeyPairSigner()).address;
  const s = await authorityScenario(`m4t22/${name}`, buyer, T, { sweep: 1n, probe: o.probe, tokenPrograms: RECORDED_TOKEN_PROGRAMS });
  const c = await compose(s.input);
  const ixs = c.instructions;
  const verify = (list: readonly Instruction[] = ixs, e: Expected = s.expected) => verifyComposed(buyer, list, e);
  const isWithFee = (i: Instruction) => i.programAddress === TOKEN_2022_PROGRAM && i.data?.[0] === 26 && i.data?.[1] === 1;
  const isHarvest = (i: Instruction) => i.programAddress === TOKEN_2022_PROGRAM && i.data?.[0] === 26 && i.data?.[1] === 4;
  return {
    buyer,
    T,
    s,
    ixs,
    verify,
    moveAt: ixs.findIndex(isWithFee),
    harvestAt: ixs.findIndex(isHarvest),
    swapAt: ixs.findIndex((i) => i.programAddress === JUPITER_PROGRAM),
    plan: s.expected.authority!,
  };
};
const replaceAt = (ixs: readonly Instruction[], at: number, ix: Instruction) => ixs.map((x, i) => (i === at ? ix : x));
const without = (ixs: readonly Instruction[], at: number) => ixs.filter((_, i) => i !== at);
const insertAt = (ixs: readonly Instruction[], at: number, ix: Instruction) => [...ixs.slice(0, at), ix, ...ixs.slice(at)];
const feeIx = (data: number[]): Instruction => ({ programAddress: TOKEN_2022_PROGRAM, accounts: [], data: new Uint8Array(data) });

describe('a fee token, paid or received, passes the verifier as composed', () => {
  for (const name of ['openai-usdc-50-ma40', 'si-usdc-50-ma40', 'usdc-openai-50-ma40', 'usdc-si-50-ma40', 'usdc-mask-50-ma40'])
    it(name, async () => {
      expect(await (await setup(name)).verify()).toEqual({ ok: true });
      expect(await (await setup(name, { probe: true })).verify()).toEqual({ ok: true });
    });

  it('paying OPENAI: the buyer moves the amount grossed up by TransferCheckedWithFee, its fee pinned, and T’s account is harvested after the swap, before its close', async () => {
    const { buyer, T, ixs, moveAt, harvestAt, swapAt, plan } = await setup('openai-usdc-50-ma40');
    const spent = readJupiterSwap(new Uint8Array(ixs[swapAt].data!))!.amountIn;
    const fee = RECORDED_TOKEN_PROGRAMS.get(OPENAI)!.transferFee!;
    expect(fee).toEqual({ bps: 100, max: 2n ** 64n - 1n });
    expect(plan.moveIn).toMatchObject({ net: spent, amount: grossFor(spent, fee), fee: feeOf(grossFor(spent, fee), fee) });
    const tIn = await findAta(T, OPENAI, TOKEN_2022_PROGRAM);
    expect(ixs[moveAt]).toEqual(tokenTransferCheckedWithFee(await findAta(buyer, OPENAI, TOKEN_2022_PROGRAM), OPENAI, tIn, buyer, plan.moveIn!.amount, 9, plan.moveIn!.fee!));
    expect(ixs[moveAt].data!.length).toBe(19);
    expect(moveAt).toBeLessThan(swapAt);
    expect(ixs[harvestAt]).toEqual(harvestWithheld(OPENAI, [tIn]));
    expect(harvestAt).toBeGreaterThan(swapAt);
    const closeAt = ixs.findIndex((i) => i.programAddress === TOKEN_2022_PROGRAM && i.data?.[0] === 9 && i.accounts?.[0]?.address === tIn);
    expect(harvestAt).toBeLessThan(closeAt);
    expect(plan.harvests).toEqual([{ mint: OPENAI, accounts: [tIn] }]);
    // no plain TransferChecked anywhere
    expect(ixs.some((i) => i.programAddress === TOKEN_2022_PROGRAM && i.data?.[0] === 12)).toBe(false);
  });

  it('receiving MASK: no move of a fee token, T’s MASK account harvested (Jupiter opens it), the minimum out net as quoted', async () => {
    const { T, ixs, plan, moveAt, harvestAt } = await setup('usdc-mask-50-ma40');
    expect(moveAt).toBe(-1);
    expect(plan.moveIn?.fee).toBeUndefined();
    expect(ixs[harvestAt]).toEqual(harvestWithheld(MASK, [await findAta(T, MASK, TOKEN_2022_PROGRAM)]));
  });

  it('the probe carries the harvest too (the simulation runs it), and no close of T’s', async () => {
    const { ixs, harvestAt, T } = await setup('si-usdc-50-ma40', { probe: true });
    expect(harvestAt).toBeGreaterThan(-1);
    expect(ixs.some((i) => i.data?.[0] === 9 && i.accounts?.[2]?.address === T && i.accounts?.[0]?.address === ixs[harvestAt].accounts![1].address)).toBe(false);
  });
});

describe('mutations of the fee move: refused', () => {
  const MOVE = /tokens moved somewhere other than the swap authority’s input account/;

  it('a plain TransferChecked for a fee mint, even of the right amount', async () => {
    const { ixs, verify, moveAt, plan, buyer } = await setup('openai-usdc-50-ma40');
    const m = plan.moveIn!;
    expect(await verify(replaceAt(ixs, moveAt, tokenTransferChecked(TOKEN_2022_PROGRAM, m.from, m.mint!, m.to, buyer, m.amount, 9)))).toMatchObject({ ok: false, reason: MOVE });
  });

  it('the fee argument one unit off, either way', async () => {
    const { ixs, verify, moveAt, plan, buyer } = await setup('si-usdc-50-ma40');
    const m = plan.moveIn!;
    for (const d of [-1n, 1n])
      expect(await verify(replaceAt(ixs, moveAt, tokenTransferCheckedWithFee(m.from, m.mint!, m.to, buyer, m.amount, 6, m.fee! + d)))).toMatchObject({ ok: false, reason: MOVE });
  });

  it('an amount one unit above or below the least gross, its fee recomputed', async () => {
    const { ixs, verify, moveAt, plan, buyer } = await setup('openai-usdc-50-ma40');
    const m = plan.moveIn!;
    const fee = RECORDED_TOKEN_PROGRAMS.get(OPENAI)!.transferFee!;
    for (const d of [-1n, 1n]) {
      const amount = m.amount + d;
      expect(await verify(replaceAt(ixs, moveAt, tokenTransferCheckedWithFee(m.from, m.mint!, m.to, buyer, amount, 9, feeOf(amount, fee))))).toMatchObject({ ok: false, reason: MOVE });
    }
  });

  it('a plan whose net is not what the swaps spend (the move consistent with it)', async () => {
    const { ixs, verify, moveAt, plan, buyer, s } = await setup('openai-usdc-50-ma40');
    const m = plan.moveIn!;
    const fee = RECORDED_TOKEN_PROGRAMS.get(OPENAI)!.transferFee!;
    const net = m.net! + 1_000n;
    const amount = grossFor(net, fee);
    const moved = { ...m, net, amount, fee: feeOf(amount, fee) };
    const e: Expected = { ...s.expected, authority: { ...plan, moveIn: moved } };
    expect(await verify(replaceAt(ixs, moveAt, tokenTransferCheckedWithFee(m.from, m.mint!, m.to, buyer, amount, 9, moved.fee)), e)).toEqual({
      ok: false,
      reason: 'the swap authority receives another amount than the swaps spend',
    });
  });

  it('the move from another account, to another account, or under SPL Token', async () => {
    const { ixs, verify, moveAt, plan, buyer, T } = await setup('openai-usdc-50-ma40');
    const m = plan.moveIn!;
    const other = (await generateKeyPairSigner()).address;
    expect(await verify(replaceAt(ixs, moveAt, tokenTransferCheckedWithFee(other, m.mint!, m.to, buyer, m.amount, 9, m.fee!)))).toMatchObject({ ok: false });
    expect(await verify(replaceAt(ixs, moveAt, tokenTransferCheckedWithFee(m.from, m.mint!, await findAta(T, OPENAI), buyer, m.amount, 9, m.fee!)))).toMatchObject({ ok: false });
    expect(await verify(replaceAt(ixs, moveAt, { ...ixs[moveAt], programAddress: TOKEN_PROGRAM }))).toMatchObject({ ok: false });
  });
});

describe('mutations of the harvest: refused', () => {
  it('missing: T’s account of the fee mint closed with fees withheld', async () => {
    for (const name of ['openai-usdc-50-ma40', 'usdc-mask-50-ma40']) {
      const { ixs, verify, harvestAt } = await setup(name);
      expect(await verify(without(ixs, harvestAt))).toEqual({ ok: false, reason: 'an account of the swap authority closed with fees withheld' });
    }
  });

  it('naming the buyer’s account, a pool’s account, or another account of T’s', async () => {
    const { ixs, verify, harvestAt, buyer, swapAt, T } = await setup('openai-usdc-50-ma40');
    const NOT_T = 'a harvest of an account that is not the swap authority’s';
    expect(await verify(replaceAt(ixs, harvestAt, harvestWithheld(OPENAI, [await findAta(buyer, OPENAI, TOKEN_2022_PROGRAM)])))).toEqual({ ok: false, reason: NOT_T });
    const pool = ixs[swapAt].accounts!.slice(12).find((a) => a.role === AccountRole.WRITABLE)!.address;
    expect(await verify(replaceAt(ixs, harvestAt, harvestWithheld(OPENAI, [ixs[harvestAt].accounts![1].address, pool])))).toEqual({ ok: false, reason: NOT_T });
    // T's USDC account: T's, but not of the harvested mint
    expect(await verify(replaceAt(ixs, harvestAt, harvestWithheld(OPENAI, [await findAta(T, USDC)])))).toEqual({ ok: false, reason: NOT_T });
  });

  it('of a mint without a fee setting, or with no account', async () => {
    const { ixs, verify, harvestAt, T } = await setup('openai-usdc-50-ma40');
    expect(await verify(replaceAt(ixs, harvestAt, harvestWithheld(USDC, [await findAta(T, USDC)])))).toEqual({ ok: false, reason: 'a harvest of a token without a transfer fee' });
    expect(await verify(replaceAt(ixs, harvestAt, harvestWithheld(OPENAI, [])))).toEqual({ ok: false, reason: 'a harvest of a token without a transfer fee' });
  });

  it('the same account twice, or the mint harvested twice', async () => {
    const { ixs, verify, harvestAt } = await setup('openai-usdc-50-ma40');
    const a = ixs[harvestAt].accounts![1].address;
    expect(await verify(replaceAt(ixs, harvestAt, harvestWithheld(OPENAI, [a, a])))).toEqual({ ok: false, reason: 'an account harvested twice' });
    expect(await verify(insertAt(ixs, harvestAt, harvestWithheld(OPENAI, [a])))).toEqual({ ok: false, reason: 'a token’s fees harvested twice' });
  });

  it('before the swap', async () => {
    const { ixs, verify, harvestAt, swapAt } = await setup('openai-usdc-50-ma40');
    expect(await verify(insertAt(without(ixs, harvestAt), swapAt, ixs[harvestAt]))).toEqual({ ok: false, reason: 'a harvest before the swap' });
  });

  it('after the account’s close', async () => {
    const { ixs, verify, harvestAt, T } = await setup('openai-usdc-50-ma40');
    const tIn = await findAta(T, OPENAI, TOKEN_2022_PROGRAM);
    const closeAt = ixs.findIndex((i) => i.data?.[0] === 9 && i.accounts?.[0]?.address === tIn);
    const moved = insertAt(ixs, closeAt + 1, ixs[harvestAt]).filter((_, i) => i !== harvestAt);
    expect(await verify(moved)).toMatchObject({ ok: false });
  });

  it('asking a signature, or under SPL Token', async () => {
    const { ixs, verify, harvestAt, T } = await setup('openai-usdc-50-ma40');
    const h = ixs[harvestAt];
    const signed: Instruction = { ...h, accounts: [...h.accounts!, { address: T, role: AccountRole.READONLY_SIGNER }] };
    expect(await verify(replaceAt(ixs, harvestAt, signed))).toMatchObject({ ok: false });
    expect(await verify(replaceAt(ixs, harvestAt, { ...h, programAddress: TOKEN_PROGRAM }))).toMatchObject({ ok: false, reason: expect.stringMatching(/token instruction other than/) });
  });
});

describe('every other transfer fee instruction: refused anywhere', () => {
  it('WithdrawWithheldTokensFromAccounts, WithdrawWithheldTokensFromMint, HarvestWithheldTokensToMint’s neighbours, SetTransferFee', async () => {
    const { ixs, verify, harvestAt, T } = await setup('openai-usdc-50-ma40');
    const tIn = await findAta(T, OPENAI, TOKEN_2022_PROGRAM);
    const withdrawFromAccounts: Instruction = { programAddress: TOKEN_2022_PROGRAM, accounts: [{ address: OPENAI, role: AccountRole.READONLY }, { address: tIn, role: AccountRole.WRITABLE }], data: new Uint8Array([26, 3, 1]) };
    const withdrawFromMint: Instruction = { programAddress: TOKEN_2022_PROGRAM, accounts: [{ address: OPENAI, role: AccountRole.WRITABLE }, { address: tIn, role: AccountRole.WRITABLE }], data: new Uint8Array([26, 2]) };
    const setFee = feeIx([26, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    for (const extra of [withdrawFromAccounts, withdrawFromMint, setFee, feeIx([26, 0])]) {
      expect(await verify(insertAt(ixs, harvestAt, extra))).toMatchObject({ ok: false, reason: 'a Token-2022 instruction other than the swap authority’s' });
      expect(await verify(insertAt(ixs, 0, extra))).toMatchObject({ ok: false });
    }
  });
});

describe('Jupiter’s shared route spending straight from T’s source (SI to USDC, v1, 14 December 2026)', () => {
  it('passes with its program source the source itself, and is refused with any other account there', async () => {
    const buyer = (await generateKeyPairSigner()).address;
    const T = (await generateKeyPairSigner()).address;
    const body = await forAuthority('m4t22/si-usdc-50-ma40', T, buyer, RECORDED_TOKEN_PROGRAMS);
    const build = parseBuild(workerBuild(body), { inputMint: SI, outputMint: USDC, amount: BigInt(body.inAmount), slippageBps: 50, maxAccounts: 40, transactionVersion: 1 });
    const ix = build.swap;
    const s = readJupiterSwap(new Uint8Array(ix.data!))!;
    expect(s.layout).toBe('shared_accounts_route_v2');
    const source = await findAta(T, SI, TOKEN_2022_PROGRAM);
    expect(ix.accounts![3].address).toBe(source);
    const x = {
      buyer: T,
      owner: buyer,
      destination: await findAta(buyer, USDC),
      inputMint: SI,
      outputMint: USDC,
      amountIn: s.amountIn,
      minOut: s.minOut,
      forbidden: new Set<Address>(),
      usdcMint: USDC,
      tokenPrograms: RECORDED_TOKEN_PROGRAMS,
    };
    expect(await checkJupiterSwap(ix, x)).toBeNull();
    const at3 = (a: Address): Instruction => ({ ...ix, accounts: ix.accounts!.map((m, i) => (i === 3 ? { ...m, address: a } : m)) });
    expect(await checkJupiterSwap(at3(x.destination), x)).toBe('the swap has an unexpected shape');
    expect(await checkJupiterSwap(at3((await generateKeyPairSigner()).address), x)).toBe('the swap has an unexpected shape');
    // nor may the source stand at the program destination
    const at4 = { ...ix, accounts: ix.accounts!.map((m, i) => (i === 4 ? { ...m, address: source } : m)) };
    expect(await checkJupiterSwap(at4, x)).not.toBeNull();
  });
});

describe('an intermediate fee mint is harvested only when its mint has a fee setting (sim-si-out: a harvest of NVDAx, no fee setting, failed InvalidAccountData)', () => {
  it('NVDAx carries no transfer fee, so no harvest is ever composed or accepted for it', async () => {
    const nvdax = RECORDED_MINTS.NVDAx.mint;
    expect(RECORDED_TOKEN_PROGRAMS.get(nvdax)?.transferFee).toBeUndefined();
    const { ixs, verify, harvestAt, T } = await setup('usdc-si-50-ma40');
    expect(await verify(insertAt(ixs, harvestAt, harvestWithheld(nvdax, [await findAta(T, nvdax, TOKEN_2022_PROGRAM)])))).toEqual({ ok: false, reason: 'a harvest of a token without a transfer fee' });
  });
});
