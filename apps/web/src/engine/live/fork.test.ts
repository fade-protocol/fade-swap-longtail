// The end-to-end run on a mainnet fork (Surfpool, 3 December 2026, web-v1 at cc0229f): one
// regression per bug it found, each failing on cc0229f, on the fork's own recorded answers
// (fixtures/fork: the probe's wire transaction, the state read before it and the simulation's
// answer, as the preflight saw them; Jupiter's quote and build of swap #4).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  address,
  decompileTransactionMessage,
  generateKeyPairSigner,
  getBase64Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Address,
  type Instruction,
  type V1TransactionConfig,
} from '@solana/kit';
import { TOKEN_PROGRAM, isOpenEntry, parseOpenEntry } from '@swapback/fade';
import { LOADED_ACCOUNTS_DATA_LIMIT, compose, loadedAccountsDataLimit } from '../compose';
import { findAta } from '../fade/state';
import { verifyBudget } from '../verify';
import { RENT_SYSVAR, SYSTEM_PROGRAM, statesOf } from './effects';
import { finalAuthorityComposition } from './engine';
import { JUPITER_PROGRAM, belowShownMinimum, minOutOf, readJupiterSwap } from './jupiterCheck';
import { AUTHORITY_ONLY_ROUTE_PROGRAMS, ROUTE_PROGRAMS } from './jupiterPrograms';
import { preflight, type PreflightInput, type PreflightRpc } from './preflight';
import { KNOWN_MINTS, MAINNET_RENT, RENT_STATE, USDC, authorityScenario, recorded } from './testing';

type RecordedAccount = { data: [string, string]; owner: string; lamports: number; executable: boolean; rentEpoch: number; space: number } | null;
interface ForkSimulation {
  wire: string;
  addresses: Address[];
  before: RecordedAccount[];
  simulation: { err: unknown; unitsConsumed: number; loadedAccountsDataSize: number; accounts: RecordedAccount[] };
  landed?: { shownMinOut: string; unitsConsumed: string; sweepLamports: string };
}
const fork = <T = ForkSimulation>(name: string): T => JSON.parse(readFileSync(new URL(`./fixtures/fork/${name}.json`, import.meta.url), 'utf8')) as T;

/** Fade's program on the fork (the mainnet build deployed there). */
const FORK_PROGRAM = address('8Fr9Nf5SySCnPBr4qaFoDM7NHmP7n9vgGYeWfpobdD3x');
const SOL = address('So11111111111111111111111111111111111111112');
const DLMM = address('LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo');

/**
 * The preflight's input for a recorded probe, read back from its wire transaction as the engine
 * built it: the buyer (fee payer), T (the other signer), the swap's mints, amount and minimum out
 * from Jupiter's instruction, the entry's cost from Fade's, T's funding from the buyer's transfer to
 * it, and T's accounts the final composition closes (as `authoritySide` picks them).
 */
const inputOf = async (f: ForkSimulation): Promise<PreflightInput> => {
  const wire = new Uint8Array(getBase64Encoder().encode(f.wire));
  const tx = getTransactionDecoder().decode(wire);
  const msg = decompileTransactionMessage(getCompiledTransactionMessageDecoder().decode(tx.messageBytes));
  const instructions = msg.instructions as readonly Instruction[];
  const buyer = msg.feePayer.address;
  const T = Object.keys(tx.signatures).find((a) => a !== buyer) as Address;
  const swap = instructions.find((i) => i.programAddress === JUPITER_PROGRAM)!;
  const jup = readJupiterSwap(new Uint8Array(swap.data!))!;
  const [inAt, outAt] = jup.layout === 'route_v2' ? [3, 4] : [6, 7];
  const inputMint = swap.accounts![inAt].address;
  const outputMint = swap.accounts![outAt].address;
  const open = instructions.find((i) => isOpenEntry(i, FORK_PROGRAM))!;
  const fund = instructions.find((i) => i.programAddress === SYSTEM_PROGRAM && i.accounts?.[0]?.address === buyer && i.accounts?.[1]?.address === T)!;
  const tWsol = await findAta(T, SOL);
  const opened = instructions.filter((i) => i.programAddress === address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL') && i.accounts?.[2]?.address === T).map((i) => i.accounts![1].address);
  const tIn = inputMint === SOL ? [] : [await findAta(T, inputMint)];
  const closedInRoute = instructions.some((i) => i.programAddress === TOKEN_PROGRAM && i.data?.[0] === 9 && i.accounts?.[0]?.address === tWsol && i.accounts?.[2]?.address === T);
  return {
    buyer,
    program: FORK_PROGRAM,
    usdcMint: USDC,
    buyerUsdc: await findAta(buyer, USDC),
    composed: { wire, instructions: [...instructions], version: 1, config: (msg as { config?: V1TransactionConfig }).config ?? null, messageBytes: new Uint8Array(tx.messageBytes) },
    leg: inputMint === USDC ? 'usdcIn' : 'usdcOut',
    inputMint,
    outputMint,
    intermediates: [],
    amountIn: jup.amountIn,
    minOut: f.landed ? BigInt(f.landed.shownMinOut) : jup.minOut,
    cost: parseOpenEntry(open).data.cost,
    authority: T,
    authorityFund: new DataView(fund.data!.buffer, fund.data!.byteOffset).getBigUint64(4, true),
    authorityCloses: [...new Set([...opened, ...tIn])].filter((a) => !(a === tWsol && closedInRoute)),
  };
};

const encoded = (a: RecordedAccount) => (a ? { ...a, lamports: BigInt(a.lamports), rentEpoch: 0n, space: BigInt(a.space) } : null);

/**
 * The fork's answers, replayed: each writable account's recorded state before, the simulation's
 * recorded answer, the Rent sysvar as on mainnet; a read-only route account is a program when the
 * lists know it (the check under test here is the writable one).
 */
const forkRpc = (f: ForkSimulation, edit: (accounts: RecordedAccount[], before: RecordedAccount[]) => void = () => {}) => {
  const at = new Map(f.addresses.map((a, i) => [a, i]));
  const after = structuredClone(f.simulation.accounts);
  const before = structuredClone(f.before);
  edit(after, before);
  const programs = new Set<string>([...ROUTE_PROGRAMS, ...AUTHORITY_ONLY_ROUTE_PROGRAMS]);
  const rent = { data: [getBase64Decoder().decode(RENT_STATE.data), 'base64'], owner: RENT_STATE.owner, lamports: RENT_STATE.lamports, executable: false, rentEpoch: 0n, space: BigInt(RENT_STATE.data.length) };
  return {
    getMultipleAccounts: (addresses: Address[], cfg?: { dataSlice?: unknown }) => ({
      send: async () => ({
        context: { slot: 1n },
        value: addresses.map((a) =>
          cfg?.dataSlice
            ? { data: ['', 'base64'], owner: SYSTEM_PROGRAM, lamports: 1n, executable: programs.has(a), rentEpoch: 0n, space: 0n }
            : a === RENT_SYSVAR
              ? rent
              : encoded(before[at.get(a)!] ?? null),
        ),
      }),
    }),
    simulateTransaction: (_w: string, cfg: { accounts: { addresses: Address[] } }) => ({
      send: async () => ({
        context: { slot: 1n },
        value: {
          err: f.simulation.err,
          unitsConsumed: BigInt(f.simulation.unitsConsumed),
          loadedAccountsDataSize: f.simulation.loadedAccountsDataSize,
          logs: [],
          accounts: cfg.accounts.addresses.map((a) => encoded(after[at.get(a)!] ?? null)),
        },
      }),
    }),
  } as unknown as PreflightRpc;
};

describe('B1: the loaded-data limit fits Orca Whirlpool', () => {
  // programdata sizes read on the fork (mainnet's programs), bytes: an upgradeable program loads its
  // programdata on top of its own 36-byte account
  const WHIRLPOOL_PROGRAMDATA = 10_485_796;
  const JUPITER_PROGRAMDATA = 2_892_305;
  const FADE_PROGRAMDATA = 492_001;

  it('every composition simulated carries the runtime’s maximum, above Whirlpool, Jupiter and Fade together', async () => {
    expect(LOADED_ACCOUNTS_DATA_LIMIT).toBe(64 * 1024 * 1024);
    const s = await authorityScenario('build-usdc-sol-authority-v1', (await generateKeyPairSigner()).address, (await generateKeyPairSigner()).address, { probe: true });
    const c = await compose(s.input);
    expect(c.config!.loadedAccountsDataSizeLimit).toBe(64 * 1024 * 1024);
    expect(c.config!.loadedAccountsDataSizeLimit!).toBeGreaterThan(WHIRLPOOL_PROGRAMDATA + JUPITER_PROGRAMDATA + FADE_PROGRAMDATA);
  });

  it('the transaction signed takes what the simulation loaded, half again, never above the maximum', async () => {
    expect(loadedAccountsDataLimit(5_888_662)).toBe(8_832_993);
    expect(loadedAccountsDataLimit(60 * 1024 * 1024)).toBe(LOADED_ACCOUNTS_DATA_LIMIT);
    expect(loadedAccountsDataLimit(null)).toBe(LOADED_ACCOUNTS_DATA_LIMIT);
    expect(loadedAccountsDataLimit(0)).toBe(LOADED_ACCOUNTS_DATA_LIMIT);
    const name = 'build-usdc-sol-authority-v1';
    const buyer = (await generateKeyPairSigner()).address;
    const T = (await generateKeyPairSigner()).address;
    const s = await authorityScenario(name, buyer, T, { probe: true });
    const body = recorded(name);
    const options = {
      leg: 'usdcIn' as const,
      buyer,
      authority: T,
      inputMint: address(body.inputMint),
      outputMint: address(body.outputMint),
      amountIn: BigInt(body.inAmount),
      shownMinOut: readJupiterSwap(new Uint8Array(s.build.swap.data!))!.minOut,
      usdcMint: USDC,
      knownMints: KNOWN_MINTS,
      rent: MAINNET_RENT,
    };
    const p = { input: s.input, plan: { odds: s.expected.odds } } as unknown as Parameters<typeof finalAuthorityComposition>[2];
    const limitOf = async (loaded: number | null) => {
      const f = await finalAuthorityComposition(s.build, options, p, { unitsConsumed: 150_000n, sweepLamports: 0n, loadedAccountsDataSize: loaded });
      return f.ok ? f.composed.config!.loadedAccountsDataSizeLimit : f.detail;
    };
    // Whirlpool alone, measured as a simulation would: the limit signed holds it
    expect(await limitOf(WHIRLPOOL_PROGRAMDATA + JUPITER_PROGRAMDATA + FADE_PROGRAMDATA)).toBe(loadedAccountsDataLimit(WHIRLPOOL_PROGRAMDATA + JUPITER_PROGRAMDATA + FADE_PROGRAMDATA));
    expect(await limitOf(60 * 1024 * 1024)).toBe(LOADED_ACCOUNTS_DATA_LIMIT);
    expect(await limitOf(null)).toBe(LOADED_ACCOUNTS_DATA_LIMIT);
  });

  it('the verifier keeps the limit within the runtime’s bounds', () => {
    const k = { computeUnitLimit: 200_000, priorityFeeLamports: 0n };
    expect(verifyBudget({ version: 1, config: { ...k, loadedAccountsDataSizeLimit: LOADED_ACCOUNTS_DATA_LIMIT } })).toEqual({ ok: true });
    expect(verifyBudget({ version: 1, config: { ...k, loadedAccountsDataSizeLimit: LOADED_ACCOUNTS_DATA_LIMIT + 1 } })).toMatchObject({ ok: false });
    expect(verifyBudget({ version: 1, config: { ...k, loadedAccountsDataSizeLimit: 0 } })).toMatchObject({ ok: false });
  });
});

describe('B2: an account the route opens and closes in the same transaction', () => {
  it('the simulation answers it with no lamports, owned by System, no data: it reads as absent', () => {
    const f = fork('sim-sol-usdc-clmm');
    const i = f.addresses.indexOf(address('3Cew4Gg8kFy96VmRZTVTbFe2XC8Btdz3DH7HmvcpqEUx'));
    expect(f.before[i]).toBeNull();
    expect(f.simulation.accounts[i]).toMatchObject({ lamports: 0, owner: SYSTEM_PROGRAM, space: 0 });
    expect(statesOf([f.simulation.accounts[i]])[0].exists).toBe(false);
  });

  it('SOL to USDC through Raydium CLMM (T’s wSOL opened and closed by Jupiter) passes the preflight', async () => {
    const f = fork('sim-sol-usdc-clmm');
    const pf = await preflight(forkRpc(f), await inputOf(f));
    expect(pf.ok ? null : pf.reason).toBeNull();
  });

  it('only that exact shape: lamports left, or an owner program and data, is still an account nobody can close', async () => {
    const f = fork('sim-sol-usdc-clmm');
    const i = f.addresses.indexOf(address('3Cew4Gg8kFy96VmRZTVTbFe2XC8Btdz3DH7HmvcpqEUx'));
    const input = await inputOf(f);
    const withLamports = await preflight(forkRpc(f, (a) => void (a[i] = { ...a[i]!, lamports: 1 })), input);
    expect(withLamports).toMatchObject({ ok: false, reason: 'the route opens an account that nobody can close' });
    const ownedEmpty = await preflight(forkRpc(f, (a) => void (a[i] = { ...a[i]!, owner: 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK', data: [btoa('\u0001'.repeat(8)), 'base64'], space: 8 })), input);
    expect(ownedEmpty).toMatchObject({ ok: false, reason: 'the route opens an account that nobody can close' });
    expect(statesOf([{ data: ['', 'base64'], owner: 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK', lamports: 0 }])[0].exists).toBe(true);
    expect(statesOf([{ data: ['AA==', 'base64'], owner: SYSTEM_PROGRAM, lamports: 0 }])[0].exists).toBe(true);
  });

  it('the buyer’s wallet the probe leaves at exactly 0 lamports is still his wallet, not an account closed', async () => {
    for (const name of ['sim-sol-usdc-clmm', 'sim-usdc-sol-dlmm']) {
      const f = fork(name);
      const input = await inputOf(f);
      const i = f.addresses.indexOf(input.buyer);
      expect(f.simulation.accounts[i]).toMatchObject({ owner: SYSTEM_PROGRAM, space: 0 });
      // the same swap from a wallet holding exactly what it spends: the same change, ending at 0
      const atZero = forkRpc(f, (a, b) => {
        b[i] = { ...b[i]!, lamports: b[i]!.lamports - a[i]!.lamports };
        a[i] = { ...a[i]!, lamports: 0 };
      });
      const pf = await preflight(atZero, input);
      if (f.simulation.accounts[i]!.lamports > f.before[i]!.lamports) {
        // SOL out: the swap brings the wallet more SOL than it takes, so "exactly what it spends" is
        // a balance below 0; the SOL it pays before the output comes back is refused up front
        expect(pf).toMatchObject({ ok: false, solNeeded: expect.any(BigInt) });
        continue;
      }
      expect(pf.ok ? null : pf.reason).toBeNull();
    }
  });
});

describe('B3: Meteora DLMM’s own id in a writable slot (its absent optional account)', () => {
  it('the recorded USDC to SOL probe names DLMM writable, and it passes the preflight as it landed', async () => {
    const f = fork('sim-usdc-sol-dlmm');
    const i = f.addresses.indexOf(DLMM);
    expect(f.before[i]).toMatchObject({ executable: true });
    const pf = await preflight(forkRpc(f), await inputOf(f));
    expect(pf.ok ? null : pf.reason).toBeNull();
    // what the landed swap did: the measured units and T's exact rest swept back
    expect(pf).toMatchObject({ ok: true, unitsConsumed: BigInt(f.landed!.unitsConsumed), sweepLamports: BigInt(f.landed!.sweepLamports), loadedAccountsDataSize: 5_888_662 });
  });

  it('a program the lists do not know stays refused in a writable slot', async () => {
    const f = fork('sim-usdc-sol-dlmm');
    // a writable account of the route turned into a program nobody listed
    const i = f.addresses.findIndex((_a, j) => j > 0 && f.before[j] && !f.before[j]!.executable && f.before[j]!.owner === DLMM);
    expect(i).toBeGreaterThan(0);
    const pf = await preflight(
      forkRpc(f, (_a, b) => void (b[i] = { ...b[i]!, executable: true })),
      await inputOf(f),
    );
    expect(pf).toMatchObject({ ok: false, reason: expect.stringMatching(/does not know as a writable account/) });
  });
});

describe('B4 and F5: the minimum out compared with the one shown, rounded as Jupiter rounds it', () => {
  type Recorded = { quote: { outAmount: string; otherAmountThreshold: string; slippageBps: number }; build: { outAmount: string; otherAmountThreshold: string; swapInstructionData: string } };
  const r = fork<Recorded>('jupiter-usdc-jup-raydium');
  const data = () => Uint8Array.from(atob(r.build.swapInstructionData), (c) => c.charCodeAt(0));

  it('swap #4: quote and build identical, so the build guarantees exactly the minimum shown', () => {
    const jup = readJupiterSwap(data())!;
    expect(jup.quotedOut).toBe(BigInt(r.quote.outAmount));
    expect(jup.minOut).toBe(BigInt(r.quote.otherAmountThreshold));
    expect(jup.minOut).toBe(699_080_166n);
    expect(belowShownMinimum(jup, BigInt(r.quote.otherAmountThreshold))).toBe(false);
  });

  it('at the boundary: one unit less quoted guarantees one unit less, and is refused', () => {
    const d = data();
    const at = d[0] === 0xd1 ? 9 : 8;
    new DataView(d.buffer).setBigUint64(at + 8, BigInt(r.quote.outAmount) - 1n, true);
    const jup = readJupiterSwap(d)!;
    expect(jup.minOut).toBe(699_080_165n);
    expect(belowShownMinimum(jup, BigInt(r.quote.otherAmountThreshold))).toBe(true);
  });

  it('decided on the minimum guaranteed, never on the quoted amount alone', () => {
    // a build quoting less than the quote shown, at a tighter slippage, still guarantees the minimum shown
    expect(belowShownMinimum({ minOut: minOutOf(700_000_000n, 10) }, 699_080_166n)).toBe(false);
    // the fork's drift cases (5 of 15 live builds): the build's own minimum below the one shown
    expect(belowShownMinimum({ minOut: minOutOf(787_211_840n, 50) }, 783_912_266n)).toBe(true);
  });
});
