// A pair with no USDC side, paid by conversion (docs/architecture.md §3, D-4, founders 7 December
// 2026): the main route and a second, small route converting about 1.005 % of the input into the
// buyer's own USDC account, then the entry, in one v1 transaction. Sized on M4's recordings, and
// the verifier, the effects check and the sizing held to exactly that shape and nothing looser.
import { describe, expect, it } from 'vitest';
import { address, generateKeyPairSigner, getAddressDecoder, getAddressEncoder, type Address, type Instruction } from '@solana/kit';
import { TOKEN_PROGRAM, isOpenEntry } from '@swapback/fade';
import { CONVERSION_PPM, MAX_CONVERSION_PPM, TWO_ROUTE_TRIES, conversionFor, conversionProbe, conversionWithinBound, valueFromProbe } from '../conversion';
import { compose } from '../compose';
import { composeChecked } from '../fade/prepare';
import { findAta } from '../fade/state';
import { verifyComposed } from '../verify';
import { checkEffects, type AccountState, type EffectsExpect } from './effects';
import { JUPITER_PROGRAM, authoritySide, readJupiterSwap } from './jupiterCheck';
import { MAINNET_PROGRAM } from './m4';
import { MAINNET_RENT, PROGRAM, SOL, USDC, noUsdcScenario } from './testing';

const BONK = address('DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263');
const USDT = address('Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB');
const JUP = address('JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN');

/** M4's no-USDC cases (docs/m4-measurements.md): the main route at 30 and the conversion at 16, then the retry at 24 and 12. */
const CASES = [
  ['m4/sol-bonk-50-ma30', 'm4/sol-usdc-0.5-ma16'],
  ['m4/sol-bonk-5000-ma30', 'm4/sol-usdc-50-ma16'],
  ['m4/bonk-sol-50-ma30', 'm4/bonk-usdc-0.5-ma16'],
  ['m4/bonk-sol-5000-ma30', 'm4/bonk-usdc-50-ma16'],
  ['m4/sol-bonk-50-ma24', 'm4/sol-usdc-0.5-ma12'],
  ['m4/sol-bonk-5000-ma24', 'm4/sol-usdc-50-ma12'],
  ['m4/bonk-sol-50-ma24', 'm4/bonk-usdc-0.5-ma12'],
  ['m4/bonk-sol-5000-ma24', 'm4/bonk-usdc-50-ma12'],
] as const;

const keys = async () => ({ buyer: (await generateKeyPairSigner()).address, T: (await generateKeyPairSigner()).address });
/** The worst entry (a buyer's first, the queued chain named: 17 accounts in `open_entry`) for Fade's mainnet program. */
const worst = { programAddress: MAINNET_PROGRAM, nextChainId: 2n };

describe('the conversion’s size (engine/conversion.ts)', () => {
  it('converts 1.005 % of the input, values the swap so that its 1 % fits the probe’s least USDC, and scales down for a capped entry', () => {
    expect(conversionProbe(1_000_000n)).toBe(10_050n);
    expect(conversionProbe(1n)).toBe(1n);
    // 1 % of the value derived from the probe's minimum never exceeds that minimum
    for (const minOut of [1n, 99n, 494_706n, 49_999_999n]) expect(valueFromProbe(minOut) / 100n).toBeLessThanOrEqual(minOut);
    expect(valueFromProbe(1_005_000n)).toBe(100_000_000n);
    // uncapped: the probe; capped at a quarter of 1 %: a quarter of it, rounded up; never more
    expect(conversionFor(10_050n, 100_000_000n, 1_000_000n)).toBe(10_050n);
    expect(conversionFor(10_050n, 100_000_000n, 250_000n)).toBe(2_513n);
    expect(conversionFor(10_050n, 100_000_000n, 2_000_000n)).toBe(10_050n);
    expect(conversionWithinBound(10_500n, 1_000_000n)).toBe(true);
    expect(conversionWithinBound(10_501n, 1_000_000n)).toBe(false);
    expect(conversionWithinBound(0n, 1_000_000n)).toBe(false);
    expect(CONVERSION_PPM < MAX_CONVERSION_PPM).toBe(true);
    expect(TWO_ROUTE_TRIES).toEqual([
      { main: 30, conversion: 16 },
      { main: 24, conversion: 12 },
    ]);
  });
});

describe('the two routes and the entry in one v1 transaction, on M4’s recordings', () => {
  it('fit, probe and final, at 44 to 54 accounts (30 and 16) and fewer on the retry (24 and 12), and pass the verifier', async () => {
    const sizes: Record<string, number> = {};
    for (const [main, conv] of CASES) {
      const { buyer, T } = await keys();
      for (const probe of [true, false]) {
        const s = await noUsdcScenario(main, conv, buyer, T, { probe, sweep: 1n, ...worst });
        const c = await composeChecked(s.input, s.expected);
        if (!c.ok) throw new Error(`${main} + ${conv}: ${c.detail}`);
        expect(c.composed.version).toBe(1);
        expect(c.composed.bytes).toBeLessThanOrEqual(c.composed.byteLimit);
        if (!probe) sizes[`${main}+${conv}`] = c.composed.accounts;
      }
    }
    // the main route at 30, the conversion at 16: docs/m4-measurements.md's 46, 54, 44 and 52
    expect(Object.values(sizes).slice(0, 4)).toEqual([46, 54, 44, 52]);
    for (const n of Object.values(sizes)) expect(n).toBeLessThanOrEqual(54);
  });

  it('carries the swap, then the conversion into the buyer’s own USDC account, then the entry; SOL paid in wrapped once per route, T’s shared accounts opened and closed once', async () => {
    const { buyer, T } = await keys();
    const s = await noUsdcScenario('m4/sol-bonk-50-ma30', 'm4/sol-usdc-0.5-ma16', buyer, T, { sweep: 1n });
    const ixs = (await compose(s.input)).instructions;
    const swaps = ixs.flatMap((i, at) => (i.programAddress === JUPITER_PROGRAM ? [at] : []));
    const open = ixs.findIndex((i) => isOpenEntry(i, PROGRAM));
    expect(swaps).toHaveLength(2);
    expect(swaps[0] < swaps[1] && swaps[1] < open).toBe(true);
    const conv = ixs[swaps[1]];
    expect(readJupiterSwap(new Uint8Array(conv.data!))!.amountIn).toBe(s.conversionIn);
    expect(conv.accounts![4].address).toBe(USDC);
    expect(conv.accounts![7].address).toBe(s.buyerUsdc);
    // the buyer's USDC account is created before anything, the conversion delivers into it
    expect(ixs.findIndex((i) => i.accounts?.[1]?.address === s.buyerUsdc && i.accounts?.[2]?.address === buyer)).toBeLessThan(swaps[0]);
    // T's wSOL: created once, closed once by Jupiter's cleanup; funded with both routes' SOL
    const tWsol = await findAta(T, SOL);
    expect(ixs.filter((i) => i.accounts?.[1]?.address === tWsol && i.data?.length === 1 && i.data[0] === 1)).toHaveLength(1);
    expect(ixs.filter((i) => i.programAddress === TOKEN_PROGRAM && i.data?.[0] === 9 && i.accounts?.[0]?.address === tWsol)).toHaveLength(1);
    expect(s.side.authority!.fundLamports).toBeGreaterThan(s.amountIn + s.conversionIn);
    expect(s.side.wrapLamports).toBe(s.amountIn + s.conversionIn);
  });

  it('moves both routes’ input to T in one transfer when the input is a token', async () => {
    const { buyer, T } = await keys();
    const s = await noUsdcScenario('m4/bonk-sol-50-ma30', 'm4/bonk-usdc-0.5-ma16', buyer, T, { sweep: 1n });
    expect(s.side.authority!.moveIn).toEqual({ from: await findAta(buyer, BONK), to: await findAta(T, BONK), amount: s.amountIn + s.conversionIn, net: s.amountIn + s.conversionIn });
    expect(await verifyComposed(buyer, (await compose(s.input)).instructions, s.expected)).toEqual({ ok: true });
  });
});

describe('the verifier accepts exactly that shape and nothing looser', () => {
  const setup = async () => {
    const { buyer, T } = await keys();
    const s = await noUsdcScenario('m4/bonk-sol-50-ma30', 'm4/bonk-usdc-0.5-ma16', buyer, T, { sweep: 1n });
    const ixs = [...(await compose(s.input)).instructions];
    const [main, conv] = ixs.flatMap((i, at) => (i.programAddress === JUPITER_PROGRAM ? [at] : []));
    const open = ixs.findIndex((i) => isOpenEntry(i, PROGRAM));
    const verdict = (list: readonly Instruction[]) => verifyComposed(buyer, list, s.expected);
    return { s, ixs, main, conv, open, buyer, T, verdict };
  };
  const withSlot = (i: Instruction, at: number, a: Address): Instruction => ({ ...i, accounts: i.accounts!.map((m, j) => (j === at ? { ...m, address: a } : m)) });
  const withU64 = (i: Instruction, at: number, v: bigint): Instruction => {
    const d = new Uint8Array(i.data!);
    new DataView(d.buffer).setBigUint64(at, v, true);
    return { ...i, data: d };
  };
  const random = () => getAddressDecoder().decode(crypto.getRandomValues(new Uint8Array(32)));

  it('accepts the honest composition', async () => {
    const { ixs, verdict } = await setup();
    expect(await verdict(ixs)).toEqual({ ok: true });
  });

  it('refuses three swaps', async () => {
    const { ixs, conv, verdict } = await setup();
    const three = [...ixs.slice(0, conv + 1), ixs[conv], ...ixs.slice(conv + 1)];
    expect(await verdict(three)).toMatchObject({ ok: false, reason: expect.stringMatching(/more swaps than the swap and its conversion/) });
  });

  it('refuses a conversion missing', async () => {
    const { ixs, conv, verdict } = await setup();
    expect(await verdict(ixs.filter((_, j) => j !== conv))).toMatchObject({ ok: false, reason: 'the conversion is missing' });
  });

  it('refuses a second swap that delivers to an account other than the buyer’s own USDC account', async () => {
    const { ixs, conv, verdict, T } = await setup();
    for (const dest of [random(), await findAta(T, USDC)]) {
      const list = ixs.map((x, j) => (j === conv ? withSlot(x, 7, dest) : x));
      expect(await verdict(list)).toMatchObject({ ok: false, reason: 'the conversion delivers to an account that is not the buyer’s own' });
    }
  });

  it('refuses a second swap to another mint than USDC', async () => {
    const { ixs, conv, verdict } = await setup();
    for (const mint of [USDT, JUP, SOL]) {
      const list = ixs.map((x, j) => (j === conv ? withSlot(x, 4, mint) : x));
      expect((await verdict(list)).ok).toBe(false);
    }
  });

  it('refuses an oversized conversion: above 1.05 % of the swap’s input, or above the amount planned', async () => {
    const { ixs, conv, verdict, s } = await setup();
    const big = (s.amountIn * 2n) / 100n;
    expect(await verdict(ixs.map((x, j) => (j === conv ? withU64(x, 8, big) : x)))).toMatchObject({ ok: false, reason: 'the conversion spends more than the entry needs' });
    expect(await verdict(ixs.map((x, j) => (j === conv ? withU64(x, 8, s.conversionIn + 1n) : x)))).toMatchObject({ ok: false, reason: 'the conversion’s amount differs from the one shown' });
    // and the side is never built around one
    await expect(authoritySide(s.build, { ...s.options, conversion: { ...s.options.conversion, amountIn: big } })).rejects.toThrow(/larger than the entry needs/);
  });

  it('refuses a conversion whose minimum out does not cover the entry’s cost', async () => {
    const { ixs, conv, verdict, s } = await setup();
    // the quoted out at the slippage leaves less than the cost
    const list = ixs.map((x, j) => (j === conv ? withU64(x, 16, s.cost - 1n) : x));
    expect(await verdict(list)).toMatchObject({ ok: false, reason: 'the conversion’s minimum out is below the one shown' });
  });

  it('refuses the entry before the conversion, and the two routes in the other order', async () => {
    const { ixs, conv, main, open, verdict } = await setup();
    const early = ixs.filter((_, j) => j !== open);
    early.splice(conv, 0, ixs[open]);
    expect((await verdict(early)).ok).toBe(false);
    const swapped = ixs.map((x, j) => (j === main ? ixs[conv] : j === conv ? ixs[main] : x));
    expect((await verdict(swapped)).ok).toBe(false);
  });

  it('refuses a conversion for a USDC pair, and two swaps where one is expected', async () => {
    const { s, ixs, verdict } = await setup();
    await expect(authoritySide(s.build, { ...s.options, leg: 'usdcOut' })).rejects.toThrow(/no USDC side/);
    const one = { ...s.expected, swaps: 1 as const };
    expect(await verifyComposed(s.input.buyer, ixs, one)).toMatchObject({ ok: false, reason: 'more swaps than the swap' });
    expect((await verdict(ixs)).ok).toBe(true);
  });
});

describe('the effects check with no USDC side', () => {
  const enc = getAddressEncoder();
  const token = (mint: Address, owner: Address, amount: bigint): AccountState => {
    const d = new Uint8Array(165);
    d.set(enc.encode(mint), 0);
    d.set(enc.encode(owner), 32);
    new DataView(d.buffer).setBigUint64(64, amount, true);
    d[108] = 1;
    return { exists: true, owner: TOKEN_PROGRAM, lamports: 2_039_280n, data: d };
  };
  const system = (lamports: bigint): AccountState => ({ exists: true, owner: address('11111111111111111111111111111111'), lamports, data: new Uint8Array() });
  const none: AccountState = { exists: false, owner: null, lamports: 0n, data: new Uint8Array() };
  /** BONK to JUP, 100,000 BONK units in, 1,005 more converted; the buyer had no USDC account. */
  const world = async (conversion: boolean) => {
    const buyer = getAddressDecoder().decode(new Uint8Array(32).fill(3));
    const [usdc, bonk, jup] = await Promise.all([findAta(buyer, USDC), findAta(buyer, BONK), findAta(buyer, JUP)]);
    const addresses = [buyer, usdc, bonk, jup];
    const pre = [system(1_000_000_000n), conversion ? none : token(USDC, buyer, 5_000_000n), token(BONK, buyer, 200_000n), none];
    const post = [system(1_000_000_000n - 5_000n - (conversion ? 2n : 1n) * 2_039_280n), token(USDC, buyer, conversion ? 3_000n : 4_000_000n), token(BONK, buyer, conversion ? 98_995n : 100_000n), token(JUP, buyer, 7_000n)];
    const x: EffectsExpect = {
      buyer,
      buyerUsdc: usdc,
      wsol: await findAta(buyer, SOL),
      source: bonk,
      destination: jup,
      inputIsSol: false,
      outputIsSol: false,
      leg: 'none',
      amountIn: 100_000n,
      minOut: 7_000n,
      cost: 1_000_000n,
      maxFeeLamports: 5_000n,
      rentAccounts: new Set([usdc, jup]),
      fadeAccounts: new Set(),
      ammPrograms: new Set(),
      rent: MAINNET_RENT,
      ...(conversion ? { conversion: { amountIn: 1_005n, minOut: 1_003_000n } } : {}),
    };
    return { addresses, pre, post, x, buyer };
  };

  it('accepts the entry paid by the conversion (USDC up by its minimum less the cost) and from held USDC (down by the cost)', async () => {
    for (const c of [true, false]) {
      const w = await world(c);
      expect(checkEffects(w.addresses, w.pre, w.post, w.x)).toBeNull();
    }
  });

  it('refuses USDC below the conversion’s minimum less the cost, more input than both routes, and USDC taken from a holder beyond the cost', async () => {
    const w = await world(true);
    w.post[1] = token(USDC, w.buyer, 2_999n);
    expect(checkEffects(w.addresses, w.pre, w.post, w.x)).toMatch(/USDC/);
    const v = await world(true);
    v.post[2] = token(BONK, v.buyer, 98_994n);
    expect(checkEffects(v.addresses, v.pre, v.post, v.x)).toMatch(/more than the amount shown/);
    const h = await world(false);
    h.post[1] = token(USDC, h.buyer, 3_999_999n);
    expect(checkEffects(h.addresses, h.pre, h.post, h.x)).toMatch(/USDC/);
  });
});
