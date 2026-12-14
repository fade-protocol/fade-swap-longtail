// The first funds review of the live engine (30 November 2026): one regression per confirmed
// finding, each failing on 2332083.
import { describe, expect, it } from 'vitest';
import { AccountRole, address, generateKeyPairSigner, getAddressDecoder, getAddressEncoder, type Address, type Instruction } from '@solana/kit';
import { TOKEN_PROGRAM, isOpenEntry } from '@swapback/fade';
import { compose, createAtaIdempotent } from '../compose';
import { planEntry, toBase, type EntryLimits } from '../entryPlan';
import { planMoved } from '../fade/results';
import { findAta } from '../fade/state';
import { MAX_MICRO_LAMPORTS, networkFeeOf, verifyComposed } from '../verify';
import { checkEffects, type AccountState, type EffectsExpect } from './effects';
import { MAX_BUILD_MICRO_LAMPORTS } from './engine';
import { JUPITER_PROGRAM, TOKEN_2022 } from './jupiterCheck';
import { MAINNET_RENT, PROGRAM, SOL, USDC, scenario } from './testing';

const JUP_MINT = address('JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN');
const USDT = address('Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB');
const ATTACKER = address('7aDTsspkQNGKmrexAN7FLx9oxU3iPczSSvHNggyuqYkR');
const fresh = async () => (await generateKeyPairSigner()).address;
const composedOf = async (name: string) => {
  const buyer = await fresh();
  const s = await scenario(name, buyer);
  return { buyer, s, ixs: [...(await compose(s.input)).instructions] };
};

describe('finding 0: the route’s own accounts and data', () => {
  // the reviewer's probe (jup-probe/probe/p.test.ts): it passed on 2332083
  for (const name of ['build-sol-usdc-v1', 'build-usdc-bonk-v1', 'build-usdc-sol-v0'])
    it(`refuses the probe’s extra accounts and garbage route plan on ${name}`, async () => {
      const { buyer, s, ixs } = await composedOf(name);
      const at = ixs.findIndex((i) => i.programAddress === JUPITER_PROGRAM);
      const sw = ixs[at];
      const extra = [
        // the signer flag here is shape hygiene: his signature reaches the route's programs anyway
        { address: buyer, role: AccountRole.READONLY_SIGNER },
        { address: await findAta(buyer, JUP_MINT), role: AccountRole.WRITABLE },
        { address: await findAta(buyer, USDT), role: AccountRole.WRITABLE },
        { address: s.buyerUsdc, role: AccountRole.WRITABLE },
        { address: s.wsol, role: AccountRole.WRITABLE },
        { address: ATTACKER, role: AccountRole.WRITABLE },
        { address: TOKEN_2022, role: AccountRole.READONLY },
      ];
      const d = new Uint8Array(sw.data!);
      const fixedLen = d[0] === 0xbb ? 8 + 22 : 9 + 22;
      const data = new Uint8Array([...d.slice(0, fixedLen), 0xff, 0xff, 0xff, 0xff, 1, 2, 3]);
      // the whole probe, and each part of it alone
      const variants: Instruction[] = [
        { ...sw, accounts: [...sw.accounts!, ...extra], data },
        { ...sw, data },
        // (the buyer named again as a signer alone is accepted since round 3: PumpSwap's routes do it,
        // and his signature reaches the route's programs anyway; review3.test.ts)
        { ...sw, accounts: [...sw.accounts!, extra[1]] },
        { ...sw, accounts: [...sw.accounts!, extra[6]] },
      ];
      for (const v of variants) {
        const mutated = ixs.map((x, j) => (j === at ? v : x));
        expect((await verifyComposed(buyer, mutated, s.expected)).ok).toBe(false);
      }
    });

  it('refuses a v0 shared route whose program accounts are not Jupiter’s (the reviewer’s second probe)', async () => {
    const { buyer, s, ixs } = await composedOf('build-usdc-sol-v0');
    const at = ixs.findIndex((i) => i.programAddress === JUPITER_PROGRAM);
    const acc = [...ixs[at].accounts!];
    acc[3] = { ...acc[3], address: await findAta(ATTACKER, USDC) };
    acc[4] = { ...acc[4], address: await findAta(ATTACKER, SOL) };
    expect((await verifyComposed(buyer, ixs.map((x, j) => (j === at ? { ...x, accounts: acc } : x)), s.expected)).ok).toBe(false);
  });
});

describe('finding 0: what the simulation shows the swap moved', () => {
  const enc = getAddressEncoder();
  const tokenAccount = (mint: Address, owner: Address, amount: bigint, delegate: Address | null = null, closeAuthority: Address | null = null): AccountState => {
    const d = new Uint8Array(165);
    const v = new DataView(d.buffer);
    d.set(enc.encode(mint), 0);
    d.set(enc.encode(owner), 32);
    v.setBigUint64(64, amount, true);
    if (delegate) {
      v.setUint32(72, 1, true);
      d.set(enc.encode(delegate), 76);
    }
    d[108] = 1;
    if (closeAuthority) {
      v.setUint32(129, 1, true);
      d.set(enc.encode(closeAuthority), 133);
    }
    return { exists: true, owner: TOKEN_PROGRAM, lamports: 2_039_280n, data: d };
  };
  const system = (lamports: bigint): AccountState => ({ exists: true, owner: address('11111111111111111111111111111111'), lamports, data: new Uint8Array() });
  const none: AccountState = { exists: false, owner: null, lamports: 0n, data: new Uint8Array() };
  const addr = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));

  /** USDC in, 100 USDC for at least 1 JUP-ish unit, entry 1 USDC; his USDT account is also writable. */
  const world = async () => {
    const buyer = addr(1);
    const usdc = await findAta(buyer, USDC);
    const jup = await findAta(buyer, JUP_MINT);
    const usdt = await findAta(buyer, USDT);
    const wsol = await findAta(buyer, SOL);
    const entry = addr(9);
    const addresses = [buyer, usdc, jup, usdt, entry, ATTACKER];
    const pre = [system(1_000_000_000n), tokenAccount(USDC, buyer, 500_000_000n), none, tokenAccount(USDT, buyer, 50_000_000n), none, system(1n)];
    const post = [system(1_000_000_000n - 5_000n - 2_039_280n - 3_000_000n), tokenAccount(USDC, buyer, 399_000_000n), tokenAccount(JUP_MINT, buyer, 300_000_000n), tokenAccount(USDT, buyer, 50_000_000n), system(3_000_000n), system(1n)];
    const x: EffectsExpect = {
      buyer,
      buyerUsdc: usdc,
      wsol,
      source: usdc,
      destination: jup,
      inputIsSol: false,
      outputIsSol: false,
      leg: 'usdcIn',
      amountIn: 100_000_000n,
      minOut: 290_000_000n,
      cost: 1_000_000n,
      maxFeeLamports: 5_000n,
      rentAccounts: new Set([jup, entry]),
      fadeAccounts: new Set([entry]),
      ammPrograms: new Set(),
      rent: MAINNET_RENT,
    };
    return { addresses, pre, post, x, usdt, buyer };
  };
  const at = (w: Awaited<ReturnType<typeof world>>, a: Address) => w.addresses.indexOf(a);

  it('accepts the honest swap: the amount and the entry out of USDC, at least the minimum in, fee and rent in SOL', async () => {
    const w = await world();
    expect(checkEffects(w.addresses, w.pre, w.post, w.x)).toBeNull();
  });

  it('refuses a debit of another of his token accounts (the USDT a rogue route step spends)', async () => {
    const w = await world();
    w.post[at(w, w.usdt)] = tokenAccount(USDT, w.buyer, 1n);
    expect(checkEffects(w.addresses, w.pre, w.post, w.x)).toMatch(/another of the buyer’s token accounts/);
  });

  it('refuses more USDC out than the swap and its entry, and less than the minimum in', async () => {
    const w = await world();
    w.post[1] = tokenAccount(USDC, w.buyer, 398_999_999n);
    expect(checkEffects(w.addresses, w.pre, w.post, w.x)).toMatch(/USDC/);
    const v = await world();
    v.post[2] = tokenAccount(JUP_MINT, v.buyer, 289_999_999n);
    expect(checkEffects(v.addresses, v.pre, v.post, v.x)).toMatch(/less than the minimum/);
  });

  it('refuses a delegate, a close authority or a new owner on his accounts', async () => {
    for (const post of [tokenAccount(USDT, addr(1), 50_000_000n, ATTACKER), tokenAccount(USDT, addr(1), 50_000_000n, null, ATTACKER), tokenAccount(USDT, ATTACKER, 50_000_000n)]) {
      const w = await world();
      w.post[at(w, w.usdt)] = post;
      expect(checkEffects(w.addresses, w.pre, w.post, w.x)).not.toBeNull();
    }
  });

  it('refuses SOL sent anywhere beyond the fee and the rent', async () => {
    const w = await world();
    w.post[0] = system(w.post[0].lamports - 1n);
    w.post[5] = system(2n);
    expect(checkEffects(w.addresses, w.pre, w.post, w.x)).toMatch(/SOL/);
  });

  it('SOL out: the SOL the buyer ends with, wrapped or not, covers the minimum', async () => {
    const w = await world();
    const wsol = w.x.wsol;
    const x = { ...w.x, destination: wsol, outputIsSol: true, minOut: 1_000_000_000n, rentAccounts: new Set([w.addresses[4]]) };
    const addresses = [w.addresses[0], w.addresses[1], wsol, w.addresses[4]];
    const pre = [system(1_000_000_000n), tokenAccount(USDC, w.buyer, 500_000_000n), none, none];
    const good = [system(2_000_000_000n - 5_000n - 3_000_000n), tokenAccount(USDC, w.buyer, 399_000_000n), none, system(3_000_000n)];
    expect(checkEffects(addresses, pre, good, x)).toBeNull();
    const short = [system(2_000_000_000n - 5_000n - 3_000_000n - 1n), ...good.slice(1)];
    expect(checkEffects(addresses, pre, short, x)).toMatch(/less SOL/);
  });
});

describe('findings 2 and 5: the signed entry is the one the screen showed', () => {
  const limits = (tenth: number): EntryLimits => ({
    marginBps: 300n,
    protocolShareBps: 200n,
    minCost: 500_000n,
    maxCost: { tenth: toBase(tenth), quarter: toBase(10), half: toBase(5), full: toBase(2) },
  });

  it('refuses a partial entry whose cost rose with the live limits, shape and odds unchanged (the reviewer’s PoC)', () => {
    const shown = planEntry(toBase(10_000), 'full', limits(20));
    const live = planEntry(toBase(10_000), 'full', limits(90));
    if (!shown.ok || !live.ok) throw new Error('plans');
    expect([shown.shape, shown.odds, shown.adjusted]).toEqual([live.shape, live.odds, 'partial']);
    expect(planMoved(shown, live)).toBe(true);
    expect(planMoved(shown, shown)).toBe(false);
  });

  it('refuses a partial entry that became a full one of the same share', () => {
    const shown = planEntry(toBase(3_000), 'tenth', limits(20));
    const live = planEntry(toBase(3_000), 'tenth', limits(90));
    if (!shown.ok || !live.ok) throw new Error('plans');
    expect([shown.adjusted, live.adjusted, shown.shape === live.shape]).toEqual(['partial', 'none', true]);
    expect(planMoved(shown, live)).toBe(true);
  });
});

describe('finding 3: account creations', () => {
  it('refuses an account for a mint the swap does not use, a second creation of the same account and too many', async () => {
    const { buyer, s, ixs } = await composedOf('build-usdc-sol-v1');
    const stranger = getAddressDecoder().decode(new Uint8Array(32).fill(5));
    const foreign = createAtaIdempotent(buyer, await findAta(buyer, stranger), buyer, stranger);
    expect(await verifyComposed(buyer, [foreign, ...ixs], s.expected)).toMatchObject({ ok: false, reason: expect.stringMatching(/does not use/) });
    const ata = ixs.find((i) => i.programAddress === address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'))!;
    expect(await verifyComposed(buyer, [ata, ...ixs], s.expected)).toMatchObject({ ok: false, reason: expect.stringMatching(/twice/) });
    const many = await Promise.all([USDC, USDT, JUP_MINT].map(async (m) => createAtaIdempotent(buyer, await findAta(buyer, m), buyer, m)));
    expect((await verifyComposed(buyer, [...many, ...ixs], s.expected)).ok).toBe(false);
  });
});

describe('finding 4: the wSOL cleanup', () => {
  for (const name of ['build-usdc-sol-v1', 'build-sol-usdc-v1', 'build-usdc-sol-v0', 'build-usdc-bonk-v1'])
    it(`refuses ${name} with its closeAccount dropped, or placed before the swap`, async () => {
      const { buyer, s, ixs } = await composedOf(name);
      const isClose = (i: Instruction) => i.programAddress === TOKEN_PROGRAM && i.data?.[0] === 9;
      const close = ixs.findIndex(isClose);
      expect(close).toBeGreaterThan(-1);
      expect((await verifyComposed(buyer, ixs.filter((i) => !isClose(i)), s.expected)).ok).toBe(false);
      const early = [ixs[close], ...ixs.filter((i) => !isClose(i))];
      expect((await verifyComposed(buyer, early, s.expected)).ok).toBe(false);
      expect((await verifyComposed(buyer, ixs, s.expected)).ok).toBe(true);
    });
});

describe('finding 1: the network fee', () => {
  it('is read from the final composition, and the build’s unit price is capped far below the hard bound', async () => {
    const { s } = await composedOf('build-usdc-sol-v1');
    const c = await compose({ ...s.input, computeUnits: 480_000, microLamports: 11_689n });
    expect(networkFeeOf(c)).toBe(5_000n + (11_689n * 480_000n) / 1_000_000n);
    const v0 = await compose({ ...s.input, version: 0, computeUnits: 480_000, microLamports: 11_689n });
    expect(networkFeeOf(v0)).toBe(5_000n + (11_689n * 480_000n + 999_999n) / 1_000_000n);
    expect(MAX_BUILD_MICRO_LAMPORTS * 20n).toBeLessThanOrEqual(MAX_MICRO_LAMPORTS);
    expect(c.instructions.some((i) => isOpenEntry(i, PROGRAM))).toBe(true);
  });
});
