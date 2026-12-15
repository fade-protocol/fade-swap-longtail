// Token-2022 through the verifier (docs/architecture.md §5 "Token-2022"): real Jupiter builds for
// Token-2022 pairs (fixtures/m4t22, read-only on 14 December 2026), composed under the swap
// authority with their mints as read on chain (fixtures/token2022), pass every check; each mutation
// a wrong program, a plain Transfer, a wrong mint, decimals or amount, an address derived under the
// other program, a close under the wrong program, a mint not read: refused.
import { describe, expect, it } from 'vitest';
import { AccountRole, address, generateKeyPairSigner, type Address, type Instruction } from '@solana/kit';
import { TOKEN_PROGRAM } from '@swapback/fade';
import { ASSOCIATED_TOKEN_PROGRAM, compose, createAtaIdempotent } from '../compose';
import { findAta } from '../fade/state';
import { TOKEN_2022_PROGRAM, type TokenPrograms } from '../token2022';
import { verifyComposed, type Expected } from '../verify';
import { FUND_PER_ACCOUNT, closeAccount, fundPerAccount, tokenTransfer, tokenTransferChecked } from './jupiterCheck';
import { JUPITER_AMMS, ROUTE_PROGRAMS } from './jupiterPrograms';
import { accountSizeOf, lamportsUpFront, unknownRouteProgram } from './preflight';
import { MAINNET_RENT, PROGRAM, RECORDED_MINTS, RECORDED_TOKEN_PROGRAMS, authorityScenario } from './testing';
import { rentExempt } from './effects';

const PUMP = RECORDED_MINTS.PUMP.mint;
const PYUSD = RECORDED_MINTS.PYUSD.mint;

const setup = async (name: string, o: { tokenPrograms?: TokenPrograms | null; probe?: boolean } = {}) => {
  const buyer = (await generateKeyPairSigner()).address;
  const T = (await generateKeyPairSigner()).address;
  const tokenPrograms = o.tokenPrograms === null ? undefined : (o.tokenPrograms ?? RECORDED_TOKEN_PROGRAMS);
  const s = await authorityScenario(`m4t22/${name}`, buyer, T, { sweep: 1n, probe: o.probe, tokenPrograms });
  const c = await compose(s.input);
  const verify = (ixs: readonly Instruction[] = c.instructions, e: Expected = s.expected) => verifyComposed(buyer, ixs, e);
  return { buyer, T, s, c, verify };
};
const replaceAt = (ixs: readonly Instruction[], at: number, ix: Instruction) => ixs.map((x, i) => (i === at ? ix : x));
const swapAt = (ixs: readonly Instruction[]) => ixs.findIndex((i) => i.programAddress === address('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'));
const withAccount = (ix: Instruction, at: number, a: Address): Instruction => ({ ...ix, accounts: ix.accounts!.map((m, i) => (i === at ? { ...m, address: a } : m)) });

describe('a Token-2022 pair, its mint read on chain, passes the verifier', () => {
  for (const name of ['usdc-pump-50-ma40', 'pump-usdc-50-ma40', 'usdc-pyusd-50-ma40', 'pyusd-usdc-50-ma40', 'usdc-tslax-500-ma40', 'spcx-usdc-50-ma40', 'usdc-pump-5000-ma40'])
    it(name, async () => {
      const { verify } = await setup(name);
      expect(await verify()).toEqual({ ok: true });
      const probe = await setup(name, { probe: true });
      expect(await probe.verify()).toEqual({ ok: true });
    });

  it('the buyer’s destination is created under Token-2022, at its Token-2022 address', async () => {
    const { buyer, c } = await setup('usdc-pump-50-ma40');
    const create = c.instructions.find((i) => i.programAddress === ASSOCIATED_TOKEN_PROGRAM && i.accounts![2].address === buyer && i.accounts![3].address === PUMP)!;
    expect(create.accounts![5].address).toBe(TOKEN_2022_PROGRAM);
    expect(create.accounts![1].address).toBe(await findAta(buyer, PUMP, TOKEN_2022_PROGRAM));
    expect(create.accounts![1].address).not.toBe(await findAta(buyer, PUMP));
  });

  it('a Token-2022 input moves to the swap authority by TransferChecked, its mint and decimals named, and T’s account closes under Token-2022', async () => {
    const { buyer, T, c, s } = await setup('pump-usdc-50-ma40');
    const move = c.instructions.find((i) => i.programAddress === TOKEN_2022_PROGRAM && i.data![0] === 12)!;
    expect(move.accounts!.map((a) => a.address)).toEqual([await findAta(buyer, PUMP, TOKEN_2022_PROGRAM), PUMP, await findAta(T, PUMP, TOKEN_2022_PROGRAM), buyer]);
    expect(move.data![9]).toBe(6);
    expect(c.instructions.some((i) => i.programAddress === TOKEN_PROGRAM && i.data![0] === 3)).toBe(false);
    const tIn = await findAta(T, PUMP, TOKEN_2022_PROGRAM);
    expect(c.instructions.some((i) => i.programAddress === TOKEN_2022_PROGRAM && i.data![0] === 9 && i.accounts![0].address === tIn && i.accounts![1].address === buyer)).toBe(true);
    expect(s.expected.authority!.closes).toContain(tIn);
  });

  it('T’s Token-2022 account is funded at its own size, never above the cap', async () => {
    const { s } = await setup('pump-usdc-50-ma40');
    const size = RECORDED_TOKEN_PROGRAMS.get(PUMP)!.accountSize;
    expect(size).toBe(175);
    expect(fundPerAccount(MAINNET_RENT, size)).toBe((rentExempt(175, MAINNET_RENT) * 5n) / 4n);
    expect(fundPerAccount(MAINNET_RENT, size)).toBeGreaterThan(fundPerAccount(MAINNET_RENT));
    expect(fundPerAccount(MAINNET_RENT, 191)).toBeLessThan(FUND_PER_ACCOUNT);
    expect(s.expected.authority!.fundLamports).toBeGreaterThanOrEqual(fundPerAccount(MAINNET_RENT, size));
  });
});

describe('mutations: refused', () => {
  it('a Token-2022 mint the engine did not read: its slot holds Token-2022, the verifier expects SPL Token', async () => {
    const { verify } = await setup('usdc-pump-50-ma40', { tokenPrograms: null });
    expect(await verify()).toMatchObject({ ok: false });
  });

  it('a slot’s token program swapped for the other one', async () => {
    const { c, verify } = await setup('usdc-pump-50-ma40');
    const at = swapAt(c.instructions);
    // route_v2: slot 6 the output program, Token-2022 for PUMP
    expect(await verify(replaceAt(c.instructions, at, withAccount(c.instructions[at], 6, TOKEN_PROGRAM)))).toEqual({ ok: false, reason: 'the swap moves a Token-2022 token under another program than its mint’s' });
    // the input's slot (USDC, legacy) set to Token-2022
    expect(await verify(replaceAt(c.instructions, at, withAccount(c.instructions[at], 5, TOKEN_2022_PROGRAM)))).toEqual({ ok: false, reason: 'the swap moves a token outside the SPL Token program' });
  });

  it('a Token-2022 mint claimed for a mint that is SPL Token’s (the expected programs lie): its slot refuses', async () => {
    const lie = new Map([...RECORDED_TOKEN_PROGRAMS, [address('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'), { program: TOKEN_2022_PROGRAM, decimals: 6, accountSize: 170 }]]);
    const honest = await setup('usdc-pump-50-ma40');
    const lying = { ...honest.s.expected, tokenPrograms: lie };
    expect(await honest.verify(honest.c.instructions, lying)).toMatchObject({ ok: false });
  });

  it('the move into T as a plain Transfer under SPL Token, or under Token-2022', async () => {
    const { buyer, T, c, verify } = await setup('pump-usdc-50-ma40');
    const at = c.instructions.findIndex((i) => i.programAddress === TOKEN_2022_PROGRAM && i.data![0] === 12);
    const amount = new DataView(c.instructions[at].data!.buffer, c.instructions[at].data!.byteOffset).getBigUint64(1, true);
    const from = await findAta(buyer, PUMP, TOKEN_2022_PROGRAM);
    const to = await findAta(T, PUMP, TOKEN_2022_PROGRAM);
    expect(await verify(replaceAt(c.instructions, at, tokenTransfer(from, to, buyer, amount)))).toMatchObject({ ok: false, reason: 'tokens moved somewhere other than the swap authority’s input account' });
    const plain2022 = { ...tokenTransfer(from, to, buyer, amount), programAddress: TOKEN_2022_PROGRAM };
    expect(await verify(replaceAt(c.instructions, at, plain2022))).toMatchObject({ ok: false, reason: 'a Token-2022 instruction other than the swap authority’s' });
  });

  it('TransferChecked with another mint, other decimals, another amount, another source or destination', async () => {
    const { buyer, T, c, verify } = await setup('pump-usdc-50-ma40');
    const at = c.instructions.findIndex((i) => i.programAddress === TOKEN_2022_PROGRAM && i.data![0] === 12);
    const amount = new DataView(c.instructions[at].data!.buffer, c.instructions[at].data!.byteOffset).getBigUint64(1, true);
    const from = await findAta(buyer, PUMP, TOKEN_2022_PROGRAM);
    const to = await findAta(T, PUMP, TOKEN_2022_PROGRAM);
    const refused = { ok: false, reason: 'tokens moved somewhere other than the swap authority’s input account' };
    expect(await verify(replaceAt(c.instructions, at, tokenTransferChecked(TOKEN_2022_PROGRAM, from, PUMP, to, buyer, amount, 6)))).toEqual({ ok: true });
    expect(await verify(replaceAt(c.instructions, at, tokenTransferChecked(TOKEN_2022_PROGRAM, from, PYUSD, to, buyer, amount, 6)))).toEqual(refused);
    expect(await verify(replaceAt(c.instructions, at, tokenTransferChecked(TOKEN_2022_PROGRAM, from, PUMP, to, buyer, amount, 9)))).toEqual(refused);
    expect(await verify(replaceAt(c.instructions, at, tokenTransferChecked(TOKEN_2022_PROGRAM, from, PUMP, to, buyer, amount + 1n, 6)))).toEqual(refused);
    // the buyer's account derived under SPL Token's seeds: not his Token-2022 account
    expect(await verify(replaceAt(c.instructions, at, tokenTransferChecked(TOKEN_2022_PROGRAM, await findAta(buyer, PUMP), PUMP, to, buyer, amount, 6)))).toEqual(refused);
    expect(await verify(replaceAt(c.instructions, at, tokenTransferChecked(TOKEN_2022_PROGRAM, from, PUMP, await findAta(T, PUMP), buyer, amount, 6)))).toEqual(refused);
    expect(await verify(replaceAt(c.instructions, at, tokenTransferChecked(TOKEN_2022_PROGRAM, from, PUMP, await findAta(buyer, PUMP, TOKEN_2022_PROGRAM), buyer, amount, 6)))).toEqual(refused);
    // twice
    expect(await verify([...c.instructions.slice(0, at + 1), c.instructions[at], ...c.instructions.slice(at + 1)])).toEqual(refused);
  });

  it('the buyer’s destination created under SPL Token, or at an SPL-derived address under Token-2022', async () => {
    const { buyer, c, verify } = await setup('usdc-pump-50-ma40');
    const at = c.instructions.findIndex((i) => i.programAddress === ASSOCIATED_TOKEN_PROGRAM && i.accounts![2].address === buyer && i.accounts![3].address === PUMP);
    expect(await verify(replaceAt(c.instructions, at, createAtaIdempotent(buyer, await findAta(buyer, PUMP), buyer, PUMP)))).toEqual({ ok: false, reason: 'an account created under a token program other than its mint’s' });
    expect(await verify(replaceAt(c.instructions, at, createAtaIdempotent(buyer, await findAta(buyer, PUMP), buyer, PUMP, TOKEN_2022_PROGRAM)))).toEqual({ ok: false, reason: 'an account created at an address that is not the buyer’s own' });
  });

  it('T’s Token-2022 account closed under SPL Token; a buyer’s Token-2022 account closed under Token-2022', async () => {
    const { buyer, T, c, verify } = await setup('pump-usdc-50-ma40');
    const tIn = await findAta(T, PUMP, TOKEN_2022_PROGRAM);
    const at = c.instructions.findIndex((i) => i.programAddress === TOKEN_2022_PROGRAM && i.data![0] === 9 && i.accounts![0].address === tIn);
    expect(await verify(replaceAt(c.instructions, at, closeAccount(tIn, buyer, T)))).toEqual({ ok: false, reason: 'an account of the swap authority closed under another program than its own' });
    // closed to T rather than to the buyer
    expect(await verify(replaceAt(c.instructions, at, closeAccount(tIn, T, T, TOKEN_2022_PROGRAM)))).toEqual({ ok: false, reason: 'an account of the swap authority closed to someone other than the buyer' });
    const his = await findAta(buyer, PUMP, TOKEN_2022_PROGRAM);
    expect(await verify(replaceAt(c.instructions, at, closeAccount(his, T, buyer, TOKEN_2022_PROGRAM)))).toEqual({ ok: false, reason: 'an account closed that is not the buyer’s wSOL account' });
  });

  it('any other Token-2022 instruction: refused (an approve, a burn, a harvest)', async () => {
    const { buyer, c, verify } = await setup('pump-usdc-50-ma40');
    const his = await findAta(buyer, PUMP, TOKEN_2022_PROGRAM);
    const approve: Instruction = { programAddress: TOKEN_2022_PROGRAM, accounts: [{ address: his, role: AccountRole.WRITABLE }, { address: buyer, role: AccountRole.READONLY }, { address: buyer, role: AccountRole.READONLY_SIGNER }], data: Uint8Array.of(4, 1, 0, 0, 0, 0, 0, 0, 0) };
    expect(await verify([...c.instructions.slice(0, 1), approve, ...c.instructions.slice(1)])).toEqual({ ok: false, reason: 'a Token-2022 instruction other than the swap authority’s' });
    const harvest: Instruction = { programAddress: TOKEN_2022_PROGRAM, accounts: [{ address: PUMP, role: AccountRole.WRITABLE }], data: Uint8Array.of(26, 4) };
    expect(await verify([...c.instructions.slice(0, 1), harvest, ...c.instructions.slice(1)])).toMatchObject({ ok: false });
  });

  it('a Token-2022 instruction in a legacy pair: outside the allowlist', async () => {
    const { buyer, c, verify } = await setup('usdc-pump-50-ma40', { tokenPrograms: new Map() });
    const ix: Instruction = { programAddress: TOKEN_2022_PROGRAM, accounts: [{ address: buyer, role: AccountRole.WRITABLE }], data: Uint8Array.of(9) };
    expect(await verify([...c.instructions.slice(0, 1), ix, ...c.instructions.slice(1)])).toMatchObject({ ok: false });
  });
});

describe('a transfer hook’s program never runs', () => {
  it('is on none of the route lists: a route naming it is refused before the simulation', () => {
    const hook = address('HooKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKK');
    expect(ROUTE_PROGRAMS.has(hook)).toBe(false);
    expect(Object.keys(JUPITER_AMMS)).not.toContain(hook);
    expect(unknownRouteProgram([hook], [true], true)).toBe(hook);
    // Token-2022 itself, under the swap authority
    expect(unknownRouteProgram([TOKEN_2022_PROGRAM], [true], true)).toBeNull();
    expect(unknownRouteProgram([TOKEN_2022_PROGRAM], [true], false)).toBe(TOKEN_2022_PROGRAM);
  });
});

describe('the SOL the buyer needs up front counts a Token-2022 account at its size', () => {
  it('his new PYUSD account at 187 bytes, a legacy one at 165, a Token-2022 mint not read at the ceiling', async () => {
    const { buyer, s } = await setup('usdc-pyusd-50-ma40');
    const c = await compose(s.input);
    const exists = () => false;
    const withPrograms = lamportsUpFront(buyer, c.instructions, PROGRAM, exists, MAINNET_RENT, 0n, RECORDED_TOKEN_PROGRAMS);
    const without = lamportsUpFront(buyer, c.instructions, PROGRAM, exists, MAINNET_RENT, 0n);
    expect(withPrograms - without).toBe(rentExempt(187, MAINNET_RENT) - rentExempt(300, MAINNET_RENT));
    expect(accountSizeOf(RECORDED_TOKEN_PROGRAMS, PYUSD, TOKEN_2022_PROGRAM)).toBe(187);
    expect(accountSizeOf(RECORDED_TOKEN_PROGRAMS, PYUSD, TOKEN_PROGRAM)).toBe(165);
    expect(accountSizeOf(undefined, PYUSD, TOKEN_2022_PROGRAM)).toBe(300);
  });
});

describe('the shared route’s program destination', () => {
  it('may be the destination itself (USDC to PYUSD, recorded so), never another account', async () => {
    const { buyer, T, c, verify } = await setup('usdc-pyusd-50-ma40');
    const at = swapAt(c.instructions);
    expect(c.instructions[at].accounts![4].address).toBe(c.instructions[at].accounts![5].address);
    expect(await verify()).toEqual({ ok: true });
    const other = (await generateKeyPairSigner()).address;
    expect(await verify(replaceAt(c.instructions, at, withAccount(c.instructions[at], 4, other)))).toMatchObject({ ok: false });
    expect(await verify(replaceAt(c.instructions, at, withAccount(c.instructions[at], 4, await findAta(T, address('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')))))).toMatchObject({ ok: false });
    expect(await verify(replaceAt(c.instructions, at, withAccount(c.instructions[at], 4, await findAta(buyer, PYUSD))))).toMatchObject({ ok: false });
  });
});
