// The effects check on Token-2022 accounts (review of PR #80, finding 3 of the second review): the
// buyer's Token-2022 destination laid out as Token-2022 writes it (the 165-byte base, the account-type
// byte 2, then its extensions: ImmutableOwner for every associated account, a hook flag for a mint
// with a hook (PUMP, its program unset), and a fee amount too for a mint with a fee config (PYUSD,
// its fee 0)) is read as his token account, its
// minimum out held; a destination that does not read as his token account after the swap is refused,
// never skipped.
import { describe, expect, it } from 'vitest';
import { address, getAddressDecoder, getAddressEncoder, type Address } from '@solana/kit';
import { TOKEN_PROGRAM } from '@swapback/fade';
import { findAta } from '../fade/state';
import { TOKEN_2022_PROGRAM, tokenAccountSize } from '../token2022';
import { checkEffects, tokenAccountOf, withheldOf, type AccountState, type EffectsExpect } from './effects';
import { JUPITER_AMMS } from './jupiterPrograms';
import { MAINNET_RENT, PROGRAM, RECORDED_MINTS, SOL, USDC } from './testing';

const enc = getAddressEncoder();
const SYSTEM = address('11111111111111111111111111111111');
const addr = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));

/** A Token-2022 account as the program writes it: base, type byte 2, then each extension (u16 type, u16 length, zeroed value). */
const t22Account = (mint: Address, owner: Address, amount: bigint, extensions: readonly [number, number][]): AccountState => {
  const size = 166 + extensions.reduce((n, [, len]) => n + 4 + len, 0);
  const d = new Uint8Array(size);
  const v = new DataView(d.buffer);
  d.set(enc.encode(mint), 0);
  d.set(enc.encode(owner), 32);
  v.setBigUint64(64, amount, true);
  d[108] = 1;
  d[165] = 2;
  let at = 166;
  for (const [type, len] of extensions) {
    v.setUint16(at, type, true);
    v.setUint16(at + 2, len, true);
    at += 4 + len;
  }
  return { exists: true, owner: TOKEN_2022_PROGRAM, lamports: 2_500_000n, data: d };
};
const IMMUTABLE_OWNER: [number, number] = [7, 0];
const FEE_AMOUNT: [number, number] = [2, 8];
const HOOK_ACCOUNT: [number, number] = [15, 1];
/** PUMP's accounts: its mint carries a transfer hook (unset). */
const PUMP_EXT: readonly [number, number][] = [IMMUTABLE_OWNER, HOOK_ACCOUNT];

const splAccount = (mint: Address, owner: Address, amount: bigint): AccountState => {
  const d = new Uint8Array(165);
  d.set(enc.encode(mint), 0);
  d.set(enc.encode(owner), 32);
  new DataView(d.buffer).setBigUint64(64, amount, true);
  d[108] = 1;
  return { exists: true, owner: TOKEN_PROGRAM, lamports: 2_039_280n, data: d };
};
const plain = (lamports: bigint): AccountState => ({ exists: true, owner: SYSTEM, lamports, data: new Uint8Array() });
const none: AccountState = { exists: false, owner: null, lamports: 0n, data: new Uint8Array() };

/** USDC in, 100 USDC for at least 290 units of a Token-2022 output, delivered to the buyer's Token-2022 account. */
const world = async (mint: Address, extensions: readonly [number, number][], delivered: bigint, after?: (buyer: Address) => AccountState) => {
  const buyer = addr(1);
  const usdc = await findAta(buyer, USDC);
  const dest = await findAta(buyer, mint, TOKEN_2022_PROGRAM);
  const entry = addr(9);
  const addresses = [buyer, usdc, dest, entry];
  const pre = [plain(1_000_000_000n), splAccount(USDC, buyer, 500_000_000n), none, none];
  const destAfter = after ? after(buyer) : t22Account(mint, buyer, delivered, extensions);
  const post = [plain(1_000_000_000n - 5_000n - destAfter.lamports - 3_000_000n), splAccount(USDC, buyer, 399_000_000n), destAfter, { exists: true, owner: PROGRAM, lamports: 3_000_000n, data: new Uint8Array() }];
  const x: EffectsExpect = {
    buyer,
    buyerUsdc: usdc,
    wsol: await findAta(buyer, SOL),
    source: usdc,
    destination: dest,
    inputIsSol: false,
    outputIsSol: false,
    leg: 'usdcIn',
    amountIn: 100_000_000n,
    minOut: 290n,
    cost: 1_000_000n,
    maxFeeLamports: 5_000n,
    rentAccounts: new Set([dest, entry]),
    fadeAccounts: new Set([entry]),
    ammPrograms: new Set(Object.keys(JUPITER_AMMS)),
    rent: MAINNET_RENT,
  };
  return checkEffects(addresses, pre, post, x);
};

describe('the effects check on Token-2022 accounts', () => {
  const PUMP = RECORDED_MINTS.PUMP;
  const PYUSD = RECORDED_MINTS.PYUSD;

  it('reads a Token-2022 account with its extensions as a token account, at the size Token-2022 gives it', () => {
    const pump = t22Account(PUMP.mint, addr(1), 7n, PUMP_EXT);
    const pyusd = t22Account(PYUSD.mint, addr(1), 9n, [IMMUTABLE_OWNER, FEE_AMOUNT, HOOK_ACCOUNT]);
    expect(pump.data.length).toBe(tokenAccountSize(PUMP));
    expect(pyusd.data.length).toBe(tokenAccountSize(PYUSD));
    expect(tokenAccountOf(pump)).toMatchObject({ owner: addr(1), amount: 7n });
    expect(tokenAccountOf(pyusd)).toMatchObject({ owner: addr(1), amount: 9n });
  });

  it('passes a delivery at the minimum into his Token-2022 account, and refuses one below it', async () => {
    for (const [mint, ext] of [
      [PUMP.mint, PUMP_EXT],
      [PYUSD.mint, [IMMUTABLE_OWNER, FEE_AMOUNT, HOOK_ACCOUNT]],
    ] as const) {
      expect(await world(mint, ext, 290n)).toBeNull();
      expect(await world(mint, ext, 289n)).toMatch(/delivers less than the minimum shown/);
    }
  });

  it('refuses a destination that does not read as his token account after the swap, instead of skipping its minimum', async () => {
    // the account-type byte of a mint, a legacy owner with a Token-2022 size, an account left absent
    const asMint = (buyer: Address) => {
      const a = t22Account(PUMP.mint, buyer, 1_000n, PUMP_EXT);
      a.data[165] = 1;
      return a;
    };
    const wrongProgram = (buyer: Address) => ({ ...t22Account(PUMP.mint, buyer, 1_000n, PUMP_EXT), owner: TOKEN_PROGRAM });
    for (const after of [asMint, wrongProgram, () => none])
      expect(await world(PUMP.mint, PUMP_EXT, 1_000n, after)).toMatch(/destination is not the buyer’s token account/);
    // someone else's account at his destination's address
    expect(await world(PUMP.mint, PUMP_EXT, 1_000n, () => t22Account(PUMP.mint, addr(5), 1_000n, PUMP_EXT))).toMatch(/destination is not the buyer’s token account/);
  });
});

/** A fee token's account with `withheld` in its TransferFeeAmount (ImmutableOwner first, then the fee amount at 170..178). */
const withFee = (mint: Address, owner: Address, amount: bigint, withheld: bigint): AccountState => {
  const a = t22Account(mint, owner, amount, [IMMUTABLE_OWNER, FEE_AMOUNT]);
  new DataView(a.data.buffer).setBigUint64(174, withheld, true);
  return a;
};

describe('the effects check on a token with a transfer fee (phase 2)', () => {
  const OPENAI = RECORDED_MINTS.OPENAI.mint;

  it('reads the fee withheld in an account apart from what its owner can spend', () => {
    const a = withFee(OPENAI, addr(1), 1_000n, 37n);
    expect(withheldOf(a.data)).toBe(37n);
    expect(tokenAccountOf(a)).toMatchObject({ amount: 1_000n, withheld: 37n });
    expect(withheldOf(t22Account(OPENAI, addr(1), 1_000n, [IMMUTABLE_OWNER]).data)).toBe(0n);
    expect(withheldOf(splAccount(USDC, addr(1), 5n).data)).toBe(0n);
  });

  it('a received fee token: its minimum out is what he can spend, the fee withheld in his account not counted', async () => {
    const at = (withheld: bigint, amount: bigint) => (buyer: Address) => withFee(OPENAI, buyer, amount, withheld);
    expect(await world(OPENAI, [IMMUTABLE_OWNER, FEE_AMOUNT], 0n, at(3n, 290n))).toBeNull();
    expect(await world(OPENAI, [IMMUTABLE_OWNER, FEE_AMOUNT], 0n, at(3n, 289n))).toMatch(/delivers less than the minimum shown/);
  });

  /** OPENAI paid (100 units net, its fee 1 on top), at least 290 USDC received into his USDC account. */
  const paying = async (spent: bigint, sourceFee: bigint | undefined) => {
    const buyer = addr(1);
    const usdc = await findAta(buyer, USDC);
    const source = await findAta(buyer, OPENAI, TOKEN_2022_PROGRAM);
    const addresses = [buyer, usdc, source];
    const pre = [plain(1_000_000_000n), splAccount(USDC, buyer, 500n), withFee(OPENAI, buyer, 1_000n, 0n)];
    const post = [plain(1_000_000_000n - 5_000n), splAccount(USDC, buyer, 790n), withFee(OPENAI, buyer, 1_000n - spent, 0n)];
    const x: EffectsExpect = {
      buyer,
      buyerUsdc: usdc,
      wsol: await findAta(buyer, SOL),
      source,
      destination: usdc,
      inputIsSol: false,
      outputIsSol: false,
      leg: 'usdcOut',
      amountIn: 100n,
      minOut: 290n,
      cost: 0n,
      maxFeeLamports: 5_000n,
      rentAccounts: new Set(),
      fadeAccounts: new Set(),
      ammPrograms: new Set(Object.keys(JUPITER_AMMS)),
      rent: MAINNET_RENT,
      ...(sourceFee === undefined ? {} : { sourceFee }),
    };
    return checkEffects(addresses, pre, post, x);
  };

  it('a paid fee token: the source loses at most the amount and its fee, one unit more refused', async () => {
    expect(await paying(101n, 1n)).toBeNull();
    expect(await paying(102n, 1n)).toBe('the swap spends more than the amount shown');
    // without a fee in the plan, the same debit is refused
    expect(await paying(101n, undefined)).toBe('the swap spends more than the amount shown');
  });
});
