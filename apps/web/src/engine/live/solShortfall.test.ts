// A wallet that holds the swap's USDC but too little SOL (9 December 2026): the founder's USDC to
// SOL swap was refused as "Fade refused this reward chance", while Fade's open_entry had only failed
// to take the entry account's rent from a wallet with 0.0057 SOL. Before any simulation the
// preflight now adds up the SOL the swap takes from the wallet before anything comes back, and
// refuses it in plain words, with the amount.
import { describe, expect, it } from 'vitest';
import { address, generateKeyPairSigner, getAddressEncoder, getBase64Decoder, type Address } from '@solana/kit';
import { TOKEN_PROGRAM, getEntrySize, getIntegratorSize, selfIntegratedAddresses } from '@swapback/fade';
import { compose } from '../compose';
import { ENTRY_SOL_BACK, FADE_REFUSED, NOT_ENOUGH_SOL, NOT_ENOUGH_SOL_TO_SWAP, notEnoughSol } from '../states';
import { networkFeeOf } from '../verify';
import { RENT_SYSVAR, rentExempt, type AccountState } from './effects';
import { swapRefusal } from './engine';
import { fundPerAccount, readJupiterSwap } from './jupiterCheck';
import { preflight, solNeededAtQuote, type PreflightRpc } from './preflight';
import { MAINNET_RENT, PROGRAM, RENT_STATE, REVEAL_FEE, USDC, authorityScenario, recorded } from './testing';

const enc = getAddressEncoder();
const SYSTEM = address('11111111111111111111111111111111');
const tokenAccount = (mint: Address, owner: Address, amount: bigint): AccountState => {
  const d = new Uint8Array(165);
  d.set(enc.encode(mint), 0);
  d.set(enc.encode(owner), 32);
  new DataView(d.buffer).setBigUint64(64, amount, true);
  d[108] = 1;
  return { exists: true, owner: TOKEN_PROGRAM, lamports: 2_039_280n, data: d };
};
const plain = (lamports: bigint, owner: Address = SYSTEM, size = 0): AccountState => ({ exists: true, owner, lamports, data: new Uint8Array(size) });

/** A fake RPC over `before`; it counts the simulations, which fail as the chain would for a short wallet. */
const fakeRpc = (before: Map<Address, AccountState>) => {
  const b64 = getBase64Decoder();
  let simulations = 0;
  const encoded = (s: AccountState | undefined) =>
    s?.exists ? { data: [b64.decode(s.data), 'base64'] as const, owner: s.owner!, lamports: s.lamports, executable: false, rentEpoch: 0n, space: BigInt(s.data.length) } : null;
  const rpc = {
    getMultipleAccounts: (addresses: Address[], cfg?: { dataSlice?: unknown }) => ({
      send: async () => ({
        context: { slot: 1n },
        value: addresses.map((a) =>
          cfg?.dataSlice ? { data: ['', 'base64'], owner: SYSTEM, lamports: 1n, executable: false, rentEpoch: 0n, space: 0n } : encoded(a === RENT_SYSVAR ? RENT_STATE : before.get(a)),
        ),
      }),
    }),
    simulateTransaction: () => ({
      send: async () => {
        simulations++;
        return { context: { slot: 1n }, value: { err: 'stop here', unitsConsumed: 1n, logs: [], accounts: null } };
      },
    }),
  } as unknown as PreflightRpc;
  return { rpc, simulations: () => simulations };
};

/** The founder's swap: USDC to SOL under the swap authority, from a wallet with no Fade record yet. */
const usdcToSol = async (lamports: bigint, o: { recordExists?: boolean; name?: string } = {}) => {
  const name = o.name ?? 'build-usdc-sol-authority-v1';
  const buyer = (await generateKeyPairSigner()).address;
  const T = (await generateKeyPairSigner()).address;
  const s = await authorityScenario(name, buyer, T, { probe: true });
  const c = await compose(s.input);
  const jup = readJupiterSwap(new Uint8Array(s.build.swap.data!))!;
  const { integrator } = await selfIntegratedAddresses(buyer, 0n, PROGRAM);
  const before = new Map<Address, AccountState>([
    [buyer, plain(lamports)],
    [s.buyerUsdc, tokenAccount(USDC, buyer, 1_000_000_000n)],
  ]);
  if (o.recordExists) before.set(integrator, plain(2_000_000n, PROGRAM, getIntegratorSize()));
  const plan = s.side.authority!;
  // what leaves the wallet before anything comes back: his wSOL account, his Fade record (first
  // entry only), the entry account, the reveal fee, T's funding and the network fee
  const upFront =
    rentExempt(165, MAINNET_RENT) +
    (o.recordExists ? 0n : rentExempt(getIntegratorSize(), MAINNET_RENT)) +
    rentExempt(getEntrySize(), MAINNET_RENT) +
    REVEAL_FEE +
    plan.fundLamports +
    networkFeeOf(c);
  // what the buyer is asked to hold: that, and his wallet's own rent-exempt balance
  const needed = upFront + rentExempt(0, MAINNET_RENT);
  const { rpc, simulations } = fakeRpc(before);
  const body = recorded(name);
  const pf = await preflight(rpc, {
    buyer,
    program: PROGRAM,
    usdcMint: USDC,
    buyerUsdc: s.buyerUsdc,
    composed: c,
    leg: address(body.inputMint) === USDC ? 'usdcIn' : 'usdcOut',
    inputMint: address(body.inputMint),
    outputMint: address(body.outputMint),
    intermediates: [],
    amountIn: jup.amountIn,
    minOut: jup.minOut,
    cost: s.input.cost,
    authority: T,
    authorityFund: plan.fundLamports,
    authorityCloses: plan.closes,
  });
  return { pf, upFront, needed, simulations: simulations(), fee: networkFeeOf(c), fund: plan.fundLamports, amountIn: jup.amountIn };
};

describe('a wallet with the swap’s USDC but too little SOL', () => {
  it('is refused before any simulation, with the SOL the swap needs, never as Fade refusing', async () => {
    // the founder's failed swap: 0.0057 SOL against about 0.011 needed
    const { pf, needed, simulations } = await usdcToSol(5_700_000n);
    expect(needed).toBeGreaterThan(5_700_000n);
    expect(pf).toMatchObject({ ok: false, solNeeded: needed });
    expect(simulations).toBe(0);
    const shown = swapRefusal(pf as { reason: string });
    expect(shown).toBe(notEnoughSol(needed));
    expect(shown).not.toBe(FADE_REFUSED);
  });

  it('one lamport short of what it takes up front is refused; that much goes on to the simulation', async () => {
    const { upFront, needed } = await usdcToSol(0n);
    const short = await usdcToSol(upFront - 1n);
    expect(short.pf).toMatchObject({ ok: false, solNeeded: needed });
    expect(short.simulations).toBe(0);
    // a wallet left between 0 and its rent-exempt balance is the simulation's to refuse
    const enough = await usdcToSol(upFront);
    expect(enough.simulations).toBe(1);
    expect(enough.pf).not.toHaveProperty('solNeeded');
  });

  it('a wallet with a Fade record already pays no record: it needs less', async () => {
    const fresh = await usdcToSol(0n);
    const known = await usdcToSol(0n, { recordExists: true });
    expect(fresh.needed - known.needed).toBe(rentExempt(getIntegratorSize(), MAINNET_RENT));
    expect(known.pf).toMatchObject({ ok: false, solNeeded: known.needed });
  });
});

describe('a wallet paying in SOL with too little of it', () => {
  it('is told the amount swapped is part of the SOL it lacks, and to try a smaller amount', async () => {
    const name = 'build-sol-usdc-authority-v1';
    const { amountIn } = await usdcToSol(0n, { name });
    const short = await usdcToSol(amountIn, { name });
    expect(short.pf).toMatchObject({ ok: false, solIn: true });
    expect(short.simulations).toBe(0);
    const shown = swapRefusal(short.pf as { reason: string });
    expect(shown).toBe(notEnoughSol((short.pf as { solNeeded: bigint }).solNeeded, true));
    expect(shown).toMatch(/for this amount, the accounts it opens and its network fee/);
    expect(shown).toMatch(/Try a smaller amount\. /);
    // the entry's SOL comes back with its result: the wallet is told so
    expect(shown.endsWith(ENTRY_SOL_BACK)).toBe(true);
    // the simulation's own SOL failure, for a swap paid in SOL
    expect(swapRefusal({ reason: 'x', solShort: true, solIn: true })).toBe(NOT_ENOUGH_SOL_TO_SWAP);
    expect(swapRefusal({ reason: 'x', solShort: true })).toBe(NOT_ENOUGH_SOL);
  });

  it('holding the amount and every cost goes on to the simulation', async () => {
    const name = 'build-sol-usdc-authority-v1';
    const { upFront, amountIn } = await usdcToSol(0n, { name });
    expect(upFront).toBeGreaterThan(amountIn);
    const enough = await usdcToSol(upFront, { name });
    expect(enough.simulations).toBe(1);
    expect(enough.pf).not.toHaveProperty('solNeeded');
  });
});

describe('the SOL needed, shown with the quote', () => {
  it('is what the pre-sign check asks of a new wallet swapping USDC to SOL, counted before any build', async () => {
    const fresh = await usdcToSol(0n);
    const known = await usdcToSol(0n, { recordExists: true });
    // the quote counts the swap authority's funding for its two accounts, as this build funds it
    expect(fresh.fund).toBe(fundPerAccount(MAINNET_RENT) * 2n);
    expect(solNeededAtQuote({ rent: MAINNET_RENT, crankLamports: REVEAL_FEE, hasRecord: false, networkFeeLamports: fresh.fee })).toBe(fresh.needed);
    expect(solNeededAtQuote({ rent: MAINNET_RENT, crankLamports: REVEAL_FEE, hasRecord: true, networkFeeLamports: known.fee })).toBe(known.needed);
  });

  it('is about 0.011 SOL at today’s rent for a first entry: more than the 0.0057 SOL the founder’s wallet held', () => {
    const lamports = solNeededAtQuote({ rent: MAINNET_RENT, crankLamports: REVEAL_FEE, hasRecord: false, networkFeeLamports: 20_000n });
    expect(lamports).toBeGreaterThan(5_700_000n);
    expect(lamports).toBeGreaterThan(10_000_000n);
    expect(lamports).toBeLessThan(20_000_000n);
  });
});
