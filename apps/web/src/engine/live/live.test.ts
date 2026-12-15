import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import {
  AccountRole,
  address,
  generateKeyPairSigner,
  getAddressDecoder,
  getAddressEncoder,
  getTransactionDecoder,
  getTransactionEncoder,
  signTransaction,
  type Address,
  type Instruction,
  type KeyPairSigner,
} from '@solana/kit';
import { FADE_PROGRAM_ADDRESS, SYSTEM_PROGRAM, TOKEN_PROGRAM, isOpenEntry } from '@swapback/fade';
import { MEMO_PROGRAM, compose } from '../compose';
import { composeChecked } from '../fade/prepare';
import { TOKEN_2022_PROGRAM, verifyBudget, verifyComposed, verifyLimits, verifySigned } from '../verify';
import { ApiError, fetchQuote, parseBuild } from './api';
import { MainnetConfigError, readMainnetConfig } from './config';
import { OFFLINE, SWAPS_UNAVAILABLE } from '../states';
import { RPC_BUSY, createJupiterEngine, liveToken, proxiedRpc } from './engine';
import { JUPITER_PROGRAM, MAX_SLIPPAGE_BPS, checkJupiterSwap, jupiterEventAuthority, jupiterProgramAuthority, readJupiterSwap } from './jupiterCheck';
import { LOOKUP_TABLE_PROGRAM, decodeLookupTable } from './lookupTables';
import { liveNetwork } from './network';
import type { ExtensionSummary } from '../token2022';
import { OK_BUILDS, PROGRAM, RECORDED_AUTHORITY_BUILDS, SOL, TOKEN_2022_BUILD, USDC, forBuyer, ix, meta, recorded, scenario, workerBuild, type Scenario } from './testing';

const signers: KeyPairSigner[] = [];
const buyerAt = async (i: number) => {
  while (signers.length <= i) signers.push(await generateKeyPairSigner());
  return signers[i];
};
const randomAddress = fc.uint8Array({ minLength: 32, maxLength: 32 }).map((b) => getAddressDecoder().decode(b));
const RUNS = { numRuns: 40 };

/** A composed scenario and its instructions, cached per fixture and buyer: mutations work on copies. */
const cache = new Map<string, Promise<{ s: Scenario; ixs: Instruction[] }>>();
const base = (name: string, buyer: number) => {
  const key = `${name}|${buyer}`;
  if (!cache.has(key))
    cache.set(
      key,
      (async () => {
        const b = (await buyerAt(buyer)).address;
        const s = await scenario(name, b);
        return { s, ixs: [...(await compose(s.input)).instructions] };
      })(),
    );
  return cache.get(key)!;
};
const swapIndex = (ixs: Instruction[]) => ixs.findIndex((i) => i.programAddress === JUPITER_PROGRAM);
const withAccount = (i: Instruction, at: number, a: Address, role?: AccountRole): Instruction => ({
  ...i,
  accounts: (i.accounts ?? []).map((m, j) => (j === at ? { address: a, role: role ?? m.role } : m)),
});
const withData = (i: Instruction, edit: (d: Uint8Array) => void): Instruction => {
  const d = new Uint8Array(i.data ?? []);
  edit(d);
  return { ...i, data: d };
};
const u64 = (v: bigint) => [...new Uint8Array(new BigUint64Array([v]).buffer)];

describe('the recorded Jupiter builds', () => {
  it('compose with a Fade entry into one v1 transaction the verifier accepts, within the format', async () => {
    for (const name of OK_BUILDS.filter((n) => n.endsWith('v1'))) {
      const { s } = await base(name, 0);
      const c = await compose(s.input);
      expect(await verifyComposed(s.input.buyer, c.instructions, s.expected), name).toEqual({ ok: true });
      expect(verifyBudget(c), name).toEqual({ ok: true });
      expect(verifyLimits(c.bytes, c.byteLimit, c.accounts), name).toEqual({ ok: true });
      // exactly one open_entry, on the configured program, never devnet's
      expect(c.instructions.filter((i) => isOpenEntry(i, PROGRAM)).length).toBe(1);
      expect(c.instructions.some((i) => i.programAddress === FADE_PROGRAM_ADDRESS || (i.accounts ?? []).some((a) => a.address === FADE_PROGRAM_ADDRESS))).toBe(false);
    }
  });

  it('put the entry before the swap when USDC is paid in, after it when USDC comes out', async () => {
    for (const [name, before] of [['build-usdc-sol-v1', true], ['build-sol-usdc-v1', false]] as const) {
      const { ixs } = await base(name, 0);
      const open = ixs.findIndex((i) => isOpenEntry(i, PROGRAM));
      expect(open < swapIndex(ixs), name).toBe(before);
    }
  });

  it('v0 (plan B): Jupiter’s accounts through its tables, every Fade account listed in full, too large at maxAccounts 40', async () => {
    const { s } = await base('build-usdc-sol-v0', 0);
    const c = await compose(s.input);
    expect(await verifyComposed(s.input.buyer, c.instructions, s.expected)).toEqual({ ok: true });
    const message = getTransactionDecoder().decode(c.wire).messageBytes;
    const open = c.instructions.find((i) => isOpenEntry(i, PROGRAM))!;
    // every account of the entry is in the message's static keys
    const statics = new Set<string>();
    const bytes = new Uint8Array(message);
    const n = bytes[4];
    for (let k = 0; k < n; k++) statics.add(getAddressDecoder().decode(bytes.subarray(5 + 32 * k, 37 + 32 * k)));
    for (const a of open.accounts ?? []) expect(statics.has(a.address), a.address).toBe(true);
    expect(c.bytes).toBeLessThan(1_232 + 200);
    // measured: Jupiter's 40-account route beside the entry does not fit a v0 message; the engine retries lower
    expect(verifyLimits(c.bytes, c.byteLimit, c.accounts)).toMatchObject({ ok: false });
  });

  it('refuses a swap into a Token-2022 mint (a transfer hook could run anything)', async () => {
    const b = (await buyerAt(0)).address;
    const s = await scenario(TOKEN_2022_BUILD, b);
    const c = await compose(s.input);
    expect(await verifyComposed(b, c.instructions, s.expected)).toMatchObject({ ok: false });
    // and the swap alone, its account creation aside
    const jup = c.instructions[swapIndex([...c.instructions])];
    expect(await checkJupiterSwap(jup, { buyer: b, inputMint: USDC, outputMint: jup.accounts![4].address, amountIn: 100_000_000n, minOut: 0n, forbidden: new Set() })).toMatch(/SPL Token/);
  });

  it('pins Jupiter’s event authority and program authority', async () => {
    expect(await jupiterEventAuthority()).toBe('D8cy77BBepLMngZx6ZukaTff5hCt1HrWyKk3Hnd9oitf');
    expect(await jupiterProgramAuthority(1)).toBe('2MFoS3MPtvyQ4Wh4M9pdfPjz6UhVoNbFbGJAskCPCj3h');
  });

  it('reads the route’s amounts: amount in, quoted out, slippage and the minimum out the program enforces', () => {
    const body = recorded('build-usdc-sol-v1');
    const data = Uint8Array.from(atob((body.swapInstruction as { data: string }).data), (c) => c.charCodeAt(0));
    expect(readJupiterSwap(data)).toEqual({ layout: 'route_v2', amountIn: 100_000_000n, quotedOut: 1_395_350_000n, slippageBps: 50, minOut: BigInt(body.otherAmountThreshold as string) });
  });

  it('its minimum out is Jupiter’s otherAmountThreshold in every recorded build, rounded up where floor and ceiling differ', () => {
    let differ = 0;
    for (const name of [...OK_BUILDS, ...RECORDED_AUTHORITY_BUILDS, TOKEN_2022_BUILD]) {
      const body = recorded(name);
      const data = Uint8Array.from(atob((body.swapInstruction as { data: string }).data), (c) => c.charCodeAt(0));
      const s = readJupiterSwap(data)!;
      expect(s.minOut, name).toBe(BigInt(body.otherAmountThreshold as string));
      if ((s.quotedOut * BigInt(10_000 - s.slippageBps)) % 10_000n !== 0n) differ++;
    }
    expect(differ).toBeGreaterThan(0);
  });
});

describe('property: every recorded build, any buyer, any entry, composes and verifies', () => {
  it('holds', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...OK_BUILDS.filter((n) => n.endsWith('v1'))),
        fc.integer({ min: 0, max: 3 }),
        fc.constantFrom('tenth', 'quarter', 'half', 'full' as const),
        fc.bigInt({ min: 0n, max: (1n << 32n) - 1n }),
        fc.bigInt({ min: 1n, max: 1_000n }),
        fc.boolean(),
        fc.boolean(),
        async (name, buyer, shape, nonce, chain, next, ownShare) => {
          const b = (await buyerAt(buyer)).address;
          const s = await scenario(name, b, { shape, nonce, activeChainId: chain, nextChainId: next ? chain + 1n : 0n, ownShare });
          const r = await composeChecked(s.input, s.expected);
          expect(r.ok ? null : r.detail).toBeNull();
        },
      ),
      { numRuns: 30 },
    );
  });
});

/** Mutations of a good transaction, each of which the verifier must refuse. */
type Mutation = (m: { s: Scenario; ixs: Instruction[]; other: Address }) => Instruction[] | Promise<Instruction[]>;

const inject = (at: number, extra: Instruction): Mutation => ({ ixs }) => [...ixs.slice(0, at % (ixs.length + 1)), extra, ...ixs.slice(at % (ixs.length + 1))];

const injected = (at: number, kind: number): Mutation => async (m) => {
  const b = m.s.input.buyer;
  const signer = AccountRole.READONLY_SIGNER;
  const extras: Instruction[] = [
    // SPL Token transfer of the buyer's USDC to someone else
    ix(TOKEN_PROGRAM, [meta(m.s.buyerUsdc), meta(m.other), meta(b, signer)], [3, ...u64(1n)]),
    // transferChecked
    ix(TOKEN_PROGRAM, [meta(m.s.buyerUsdc), meta(USDC, AccountRole.READONLY), meta(m.other), meta(b, signer)], [12, ...u64(1n), 6]),
    // approve a delegate
    ix(TOKEN_PROGRAM, [meta(m.s.buyerUsdc), meta(m.other, AccountRole.READONLY), meta(b, signer)], [4, ...u64(1n)]),
    // setAuthority to someone else
    ix(TOKEN_PROGRAM, [meta(m.s.buyerUsdc), meta(b, signer)], [6, 2, 1, ...getAddressEncoder().encode(m.other)]),
    // close the buyer's USDC account to someone else
    ix(TOKEN_PROGRAM, [meta(m.s.buyerUsdc), meta(m.other), meta(b, signer)], [9]),
    // close the buyer's wSOL account to someone else
    ix(TOKEN_PROGRAM, [meta(m.s.wsol), meta(m.other), meta(b, signer)], [9]),
    // SOL to someone else
    ix(SYSTEM_PROGRAM, [meta(b, AccountRole.WRITABLE_SIGNER), meta(m.other)], [2, 0, 0, 0, ...u64(1n)]),
    // a Token-2022 transfer
    ix(TOKEN_2022_PROGRAM, [meta(m.s.buyerUsdc), meta(m.other), meta(b, signer)], [3, ...u64(1n)]),
    // a program outside the allowlist
    ix(m.other, [meta(b, signer)], [1]),
    // a second entry
    m.ixs.find((i) => isOpenEntry(i, PROGRAM))!,
    // a second Jupiter swap
    m.ixs[swapIndex(m.ixs)],
    // an account created for someone else
    ix(address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'), [meta(b, AccountRole.WRITABLE_SIGNER), meta(m.other), meta(m.other, AccountRole.READONLY), meta(USDC, AccountRole.READONLY), meta(SYSTEM_PROGRAM, AccountRole.READONLY), meta(TOKEN_PROGRAM, AccountRole.READONLY)], [1]),
    // a second memo
    { programAddress: MEMO_PROGRAM, data: new TextEncoder().encode('fade:v1 order=1') },
  ];
  return inject(at, extras[kind % extras.length])(m);
};

const MUTATIONS: Record<string, (seed: number) => Mutation> = {
  injected: (seed) => injected(seed, seed >> 3),
  // the swap's destination swapped for someone else's account
  destination: () => ({ ixs, other }) => {
    const i = swapIndex(ixs);
    return ixs.map((x, j) => (j === i ? withAccount(x, 2, other) : x));
  },
  // the swap's source swapped
  source: () => ({ ixs, other }) => {
    const i = swapIndex(ixs);
    return ixs.map((x, j) => (j === i ? withAccount(x, 1, other) : x));
  },
  // an extra signer: a random account of a random instruction made a signer, or a new signer appended
  extraSigner: (seed) => ({ ixs, other }) => {
    const i = seed % ixs.length;
    const x = ixs[i];
    const n = (x.accounts ?? []).length;
    const next: Instruction = n > 0 && seed % 2 ? withAccount(x, (seed >> 1) % n, other, AccountRole.READONLY_SIGNER) : { ...x, accounts: [...(x.accounts ?? []), meta(other, AccountRole.READONLY_SIGNER)] };
    return ixs.map((y, j) => (j === i ? next : y));
  },
  // the output (or input) token program swapped for Token-2022
  token2022: (seed) => ({ ixs }) => {
    const i = swapIndex(ixs);
    return ixs.map((x, j) => (j === i ? withAccount(x, 5 + (seed % 2), TOKEN_2022_PROGRAM) : x));
  },
  // a Jupiter account creation under Token-2022
  ata2022: () => ({ ixs }) =>
    ixs.map((x) => (x.programAddress === address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL') ? withAccount(x, 5, TOKEN_2022_PROGRAM) : x)),
  // the amount in, the minimum out or the fees of the route changed
  amountIn: (seed) => ({ ixs }) => {
    const i = swapIndex(ixs);
    return ixs.map((x, j) => (j === i ? withData(x, (d) => (d[8] ^= 1 + (seed % 255))) : x));
  },
  quotedOut: () => ({ ixs }) => {
    const i = swapIndex(ixs);
    return ixs.map((x, j) => (j === i ? withData(x, (d) => new DataView(d.buffer).setBigUint64(16, new DataView(d.buffer).getBigUint64(16, true) / 2n, true)) : x));
  },
  platformFee: (seed) => ({ ixs }) => {
    const i = swapIndex(ixs);
    return ixs.map((x, j) => (j === i ? withData(x, (d) => (d[26 + (seed % 4)] = 1 + (seed % 200))) : x));
  },
  slippage: () => ({ ixs }) => {
    const i = swapIndex(ixs);
    return ixs.map((x, j) => (j === i ? withData(x, (d) => new DataView(d.buffer).setUint16(24, MAX_SLIPPAGE_BPS + 1, true)) : x));
  },
  // the entry paying into an account that is not Fade's vault
  vault: () => ({ ixs, other }) => ixs.map((x) => (isOpenEntry(x, PROGRAM) ? withAccount(x, 6, other) : x)),
  // the entry's cost changed
  cost: (seed) => ({ ixs }) => ixs.map((x) => (isOpenEntry(x, PROGRAM) ? withData(x, (d) => (d[8] ^= 1 + (seed % 255))) : x)),
  // the swap moved before the entry, or after it, against the leg
  order: () => ({ ixs }) => {
    const open = ixs.findIndex((i) => isOpenEntry(i, PROGRAM));
    const swap = swapIndex(ixs);
    const out = [...ixs];
    [out[open], out[swap]] = [out[swap], out[open]];
    return out;
  },
};

describe('property: mutations of a good transaction are refused', () => {
  for (const [name, mutation] of Object.entries(MUTATIONS))
    it(name, async () => {
      await fc.assert(
        fc.asyncProperty(fc.constantFrom(...OK_BUILDS.filter((n) => n.endsWith('v1'))), fc.integer({ min: 0, max: 3 }), fc.nat(), randomAddress, async (fixture, buyer, seed, other) => {
          const m = await base(fixture, buyer);
          const ixs = await mutation(seed)({ s: m.s, ixs: [...m.ixs], other });
          expect((await verifyComposed(m.s.input.buyer, ixs, m.s.expected)).ok).toBe(false);
        }),
        RUNS,
      );
    });

  it('a wrap of more SOL than the swap pays in, or a wrap where no SOL is paid in', async () => {
    const { s, ixs } = await base('build-sol-usdc-v1', 0);
    const t = ixs.findIndex((i) => i.programAddress === SYSTEM_PROGRAM);
    const more = ixs.map((x, j) => (j === t ? withData(x, (d) => new DataView(d.buffer).setBigUint64(4, s.expected.wrapLamports! + 1n, true)) : x));
    expect(await verifyComposed(s.input.buyer, more, s.expected)).toMatchObject({ ok: false });
    const u = await base('build-usdc-sol-v1', 0);
    const wrap = ix(SYSTEM_PROGRAM, [meta(u.s.input.buyer, AccountRole.WRITABLE_SIGNER), meta(u.s.wsol)], [2, 0, 0, 0, ...u64(1n)]);
    expect(await verifyComposed(u.s.input.buyer, [wrap, ...u.ixs], u.s.expected)).toMatchObject({ ok: false });
  });

  it('a USDC-out entry that costs more than the swap’s minimum out', async () => {
    const b = (await buyerAt(0)).address;
    const s = await scenario('build-jup-usdc-v1', b);
    const jup = readJupiterSwap(new Uint8Array(s.build.swap.data!))!;
    const input = { ...s.input, cost: jup.minOut + 1n };
    const r = await composeChecked(input, { ...s.expected, cost: input.cost });
    expect(r).toMatchObject({ ok: false });
  });
});

describe('verifySigned on a live composition', () => {
  const sign = async (signer: KeyPairSigner, wire: Uint8Array) => new Uint8Array(getTransactionEncoder().encode(await signTransaction([signer.keyPair], getTransactionDecoder().decode(wire))));

  it('accepts the buyer’s signature over the built v1 and v0 messages, refuses another signer', async () => {
    for (const name of ['build-usdc-jup-v1', 'build-usdc-sol-v0']) {
      const signer = await buyerAt(1);
      const { s } = await base(name, 1);
      const c = await compose(s.input);
      const signed = await sign(signer, c.wire);
      expect(await verifySigned(signed, c, s.expected), name).toEqual({ ok: true, wire: signed });
      expect((await verifySigned(await sign(await buyerAt(2), c.wire).catch(() => c.wire), c, s.expected)).ok).toBe(false);
    }
  });
});

describe('the Worker’s build answer', () => {
  const ask = (body: ReturnType<typeof recorded>) => ({
    inputMint: address(body.inputMint),
    outputMint: address(body.outputMint),
    amount: BigInt(body.inAmount),
    slippageBps: body.slippageBps,
    maxAccounts: 40,
    transactionVersion: body.transactionVersion,
  });

  it('is read strictly: other instructions, lookup tables in v1, another pair or amount are refused', async () => {
    const body = await forBuyer(recorded('build-usdc-sol-v1'), (await buyerAt(0)).address);
    expect(() => parseBuild(workerBuild(body), ask(body))).not.toThrow();
    const bad = [
      { ...body, otherInstructions: [body.swapInstruction] },
      { ...body, addressesByLookupTableAddress: { [PROGRAM]: [USDC] } },
      { ...body, computeBudgetInstructions: [{ programId: 'ComputeBudget111111111111111111111111111111', accounts: [], data: 'AycVAAAAAAAA' }] },
      { ...body, outputMint: USDC },
      { ...body, inAmount: '1' },
    ];
    for (const b of bad) expect(() => parseBuild(workerBuild(b), ask(body))).toThrow(ApiError);
    expect(() => parseBuild({ paused: true }, ask(body))).toThrow(ApiError);
  });

  it('takes v0’s unit price from its compute budget instruction, never the instruction itself', async () => {
    const body = recorded('build-usdc-sol-v0');
    const b = parseBuild(workerBuild(body), ask(body));
    expect(b.computeUnitPrice).toBe(5_415n);
    expect(b.lookupTables.length).toBe(2);
  });
});

describe('the mainnet configuration', () => {
  const full = {
    VITE_MAINNET_FADE_PROGRAM: 'GA5jhYrymnpMNrprG2qHQxEkztgYoNqvfKzvJWpLYAYW',
    VITE_MAINNET_USDC_MINT: USDC,
    VITE_MAINNET_SHARE_ACCOUNT: 'A4pPqkjBTD65xVqhWjPUvuYswBTo7PD24rf6HhcagUe4',
    VITE_MAINNET_SWAP_API_URL: 'https://swap-api.example.invalid',
    VITE_MAINNET_FADE_API_URL: 'https://api.example.invalid/',
    VITE_MAINNET_RPC_URL: 'https://swap-api.example.invalid/rpc',
  };

  it('is null when nothing is set: the stub that refuses every swap', () => {
    expect(readMainnetConfig({})).toBeNull();
    expect(liveNetwork({})).toBeNull();
  });

  it('fails closed on a partial, malformed or devnet set', () => {
    expect(() => readMainnetConfig({ ...full, VITE_MAINNET_RPC_URL: undefined })).toThrow(MainnetConfigError);
    expect(() => readMainnetConfig({ ...full, VITE_MAINNET_FADE_PROGRAM: 'not-an-address' })).toThrow(MainnetConfigError);
    expect(() => readMainnetConfig({ ...full, VITE_MAINNET_FADE_PROGRAM: 'FADEqXiuK5nK2KgigvUXMKRxccN27Nq7CwSLggwoWT3z' })).toThrow(/devnet/);
    expect(() => readMainnetConfig({ ...full, VITE_MAINNET_USDC_MINT: '4Bhynkq8NVXwijur3SBuyZoDzAaMpqsD1XPdTY3kCxWQ' })).toThrow(/devnet/);
    expect(() => readMainnetConfig({ ...full, VITE_MAINNET_RPC_URL: 'https://api.devnet.solana.com' })).toThrow(/devnet/);
    expect(() => readMainnetConfig({ ...full, VITE_MAINNET_SWAP_API_URL: 'http://swap.example.invalid' })).toThrow(MainnetConfigError);
    expect(() => readMainnetConfig({ ...full, VITE_MAINNET_SHARE_ACCOUNT: full.VITE_MAINNET_FADE_PROGRAM })).toThrow(MainnetConfigError);
  });

  it('takes the RPC only through Fade Swap’s proxy, and Circle’s USDC only', () => {
    for (const rpc of ['https://rpc.example.invalid', 'https://mainnet.helius-rpc.com', 'https://swap-api.example.invalid', 'https://swap-api.example.invalid/rpc/x', 'https://api.example.invalid/rpc'])
      expect(() => readMainnetConfig({ ...full, VITE_MAINNET_RPC_URL: rpc })).toThrow(/not Fade Swap's RPC proxy/);
    expect(() => readMainnetConfig({ ...full, VITE_MAINNET_USDC_MINT: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB' })).toThrow(/not Circle's USDC/);
  });

  it('gives the network when complete', () => {
    expect(readMainnetConfig(full)).toMatchObject({ program: full.VITE_MAINNET_FADE_PROGRAM, apiUrl: 'https://api.example.invalid' });
    expect(liveNetwork(full)).toMatchObject({ program: full.VITE_MAINNET_FADE_PROGRAM, usdcMint: USDC, apiUrl: 'https://api.example.invalid' });
  });
});

describe('tokens', () => {
  const t = { id: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', name: 'Jupiter', symbol: 'JUP', icon: null, decimals: 6, usdPrice: 0.5, liquidity: 10_000_000, isVerified: true, tags: [], isSus: false };
  const ext = (o: Partial<ExtensionSummary> = {}): ExtensionSummary => ({ names: [], hookProgram: null, transferFeeBps: 0, transferFeeNextBps: null, paused: false, defaultFrozen: false, permanentDelegate: false, uiMultiplier: 1, refusal: null, ...o });
  it('are eligible unless the swap cannot move them: flagged, unverified or thin, under SPL Token or Token-2022 with extensions the policy allows (D18)', () => {
    expect(liveToken({ ...t, tokenProgram: TOKEN_PROGRAM }, USDC)?.eligible).toBe(true);
    // Token-2022: eligible unless the Worker read a refused extension; the swap reads the mint again on chain
    expect(liveToken({ ...t, tokenProgram: TOKEN_2022_PROGRAM }, USDC)?.eligible).toBe(true);
    expect(liveToken({ ...t, tokenProgram: TOKEN_2022_PROGRAM, extensions: ext() }, USDC)?.eligible).toBe(true);
    expect(liveToken({ ...t, tokenProgram: TOKEN_2022_PROGRAM, extensions: ext({ refusal: 'transferHook' }) }, USDC)?.eligible).toBe(false);
    expect(liveToken({ ...t, tokenProgram: null }, USDC)?.eligible).toBe(true);
    // flagged, unverified or with little liquidity: swapped, the risk kept for the screen to say
    expect(liveToken({ ...t, tokenProgram: TOKEN_PROGRAM, isSus: true }, USDC)).toMatchObject({ eligible: true, unsupported: null, flagged: true });
    expect(liveToken({ ...t, tokenProgram: TOKEN_PROGRAM, isVerified: false }, USDC)).toMatchObject({ eligible: true, unsupported: null, verified: false });
    expect(liveToken({ ...t, tokenProgram: TOKEN_PROGRAM, liquidity: 1_000 }, USDC)).toMatchObject({ eligible: true, unsupported: null, liquidityUsd: 1_000 });
    expect(liveToken({ ...t, tokenProgram: TOKEN_PROGRAM, isSus: true, isVerified: false, liquidity: 0 }, USDC)?.eligible).toBe(true);
  });

  it('carry Jupiter’s audit as the Worker served it, for display only', () => {
    const audit = { mintAuthorityDisabled: false, freezeAuthorityDisabled: true, topHoldersPct: 61.5, holders: 420 };
    expect(liveToken({ ...t, tokenProgram: TOKEN_PROGRAM, audit }, USDC)?.audit).toEqual(audit);
    expect(liveToken({ ...t, tokenProgram: TOKEN_PROGRAM }, USDC)?.audit).toBeNull();
  });

  it('say why they cannot be swapped: a technical impossibility only, the Token-2022 extension the policy refuses', () => {
    const why = (o: Partial<typeof t> & { tokenProgram: string | null; extensions?: ExtensionSummary | null }) => liveToken({ ...t, ...o }, USDC)?.unsupported;
    expect(why({ tokenProgram: TOKEN_PROGRAM })).toBeNull();
    expect(why({ tokenProgram: TOKEN_2022_PROGRAM })).toBeNull();
    for (const refusal of ['transferHook', 'transferFee', 'nonTransferable', 'frozenByDefault', 'paused', 'unknownExtension'] as const)
      expect(why({ tokenProgram: TOKEN_2022_PROGRAM, extensions: ext({ refusal }), isSus: true, isVerified: false, liquidity: 1 })).toBe(refusal);
    // a legacy token's summary, were a Worker to send one, decides nothing
    expect(why({ tokenProgram: TOKEN_PROGRAM, extensions: ext({ refusal: 'transferHook' }) })).toBeNull();
    expect(why({ tokenProgram: TOKEN_2022_PROGRAM, isSus: true, isVerified: false, liquidity: 1 })).toBeNull();
    expect(why({ tokenProgram: TOKEN_PROGRAM, isSus: true, isVerified: false, liquidity: 1 })).toBeNull();
    expect(why({ tokenProgram: TOKEN_PROGRAM, isVerified: false, liquidity: 1 })).toBeNull();
    expect(why({ tokenProgram: TOKEN_PROGRAM, liquidity: 249_999 })).toBeNull();
    // USDC always carries one
    expect(liveToken({ ...t, id: USDC, tokenProgram: TOKEN_2022_PROGRAM }, USDC)).toMatchObject({ eligible: true, unsupported: null });
  });

  it('carry a scaled Token-2022 token’s UI multiplier from the Worker’s summary, for display', () => {
    expect(liveToken({ ...t, tokenProgram: TOKEN_2022_PROGRAM, extensions: ext({ uiMultiplier: 1.0042 }) }, USDC)).toMatchObject({ uiMultiplier: 1.0042, tokenProgram: TOKEN_2022_PROGRAM });
    expect(liveToken({ ...t, tokenProgram: TOKEN_PROGRAM }, USDC)?.uiMultiplier).toBeUndefined();
  });
});

describe('lookup tables from the chain', () => {
  const table = (addresses: Address[], deactivation = 0xffff_ffff_ffff_ffffn, kind = 1) => {
    const d = new Uint8Array(56 + 32 * addresses.length);
    const v = new DataView(d.buffer);
    v.setUint32(0, kind, true);
    v.setBigUint64(4, deactivation, true);
    addresses.forEach((a, i) => d.set(getAddressEncoder().encode(a), 56 + 32 * i));
    return d;
  };
  const [a, b] = [new Uint8Array(32).fill(7), new Uint8Array(32).fill(9)].map((s) => getAddressDecoder().decode(s));

  it('decode an active table, refuse a deactivated one or another owner', () => {
    expect(decodeLookupTable(LOOKUP_TABLE_PROGRAM, table([a, b]))).toEqual([a, b]);
    expect(decodeLookupTable(LOOKUP_TABLE_PROGRAM, table([a], 5n))).toBeNull();
    expect(decodeLookupTable(LOOKUP_TABLE_PROGRAM, table([a], undefined, 0))).toBeNull();
    expect(decodeLookupTable(SOL, table([a]))).toBeNull();
  });
});

describe('the Worker’s two-stage sign tokens', () => {
  const ask = { inputMint: USDC, outputMint: SOL, amount: 100_000_000n, slippageBps: 50, maxAccounts: 40 };
  const quote = { inputMint: USDC, outputMint: SOL, inAmount: '100000000', outAmount: '1395350000', otherAmountThreshold: '1388373250', slippageBps: 50, priceImpactPct: '0', routePlan: [{ label: 'Phoenix' }] };
  const answering = (body: unknown, seen: string[] = []) =>
    vi.fn(async (url: string) => {
      seen.push(url);
      return new Response(JSON.stringify(body), { status: 200 });
    });

  it('a refresh carries no taker and yields a quote-stage token; the fresh quote sends it with the taker', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', answering({ paused: false, quote, signToken: 't1', signTokenStage: 'quote', signTokenExpiresAt: 99 }, seen));
    const a = await fetchQuote('https://w.example', ask);
    expect(a).toMatchObject({ paused: false, signToken: 't1', signTokenStage: 'quote' });
    expect(seen[0]).not.toMatch(/taker|signToken/);
    vi.stubGlobal('fetch', answering({ paused: false, quote, signToken: 't2', signTokenStage: 'build', signTokenExpiresAt: 99 }, seen));
    const b = await fetchQuote('https://w.example', ask, { signToken: 't1', taker: PROGRAM });
    expect(b).toMatchObject({ signToken: 't2', signTokenStage: 'build' });
    expect(seen[1]).toMatch(new RegExp(`signToken=t1&taker=${PROGRAM}`));
    vi.unstubAllGlobals();
  });

  it('reads the kill switch, and refuses a token without a stage or a quote for another amount', async () => {
    vi.stubGlobal('fetch', answering({ paused: true }));
    expect(await fetchQuote('https://w.example', ask)).toEqual({ paused: true });
    vi.stubGlobal('fetch', answering({ paused: false, quote, signToken: 't1', signTokenExpiresAt: 99 }));
    expect(await fetchQuote('https://w.example', ask)).toMatchObject({ signToken: null, signTokenStage: null });
    vi.stubGlobal('fetch', answering({ paused: false, quote: { ...quote, inAmount: '1' }, signToken: 't1', signTokenStage: 'quote' }));
    await expect(fetchQuote('https://w.example', ask)).rejects.toThrow(ApiError);
    vi.unstubAllGlobals();
  });
});

describe('the live engine’s refusals before any call', () => {
  const net = liveNetwork({
    VITE_MAINNET_FADE_PROGRAM: PROGRAM,
    VITE_MAINNET_USDC_MINT: USDC,
    VITE_MAINNET_SHARE_ACCOUNT: 'A4pPqkjBTD65xVqhWjPUvuYswBTo7PD24rf6HhcagUe4',
    VITE_MAINNET_SWAP_API_URL: 'https://swap-api.example.invalid',
    VITE_MAINNET_FADE_API_URL: 'https://api.example.invalid',
    VITE_MAINNET_RPC_URL: 'https://swap-api.example.invalid/rpc',
  })!;
  const token = (mint: string, eligible = true) => ({ mint, symbol: 'X', name: 'X', decimals: 6, displayDecimals: 2, logo: null, usdPrice: 1, liquidityUsd: null, verified: true, eligible });

  it('refuses a token that cannot carry an entry, on either side of a pair with or without USDC, without a network call', async () => {
    const spy = vi.fn();
    vi.stubGlobal('fetch', spy);
    const e = createJupiterEngine(net);
    const notSupported = (side: 'pay' | 'receive') => ({ userMessage: 'X isn’t supported on Fade Swap.', why: { kind: 'unsupported', symbol: 'X', side } });
    await expect(e.quote(token(USDC), token(SOL, false), 1)).rejects.toMatchObject(notSupported('receive'));
    await expect(e.quote(token(SOL, false), token('JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN'), 1)).rejects.toMatchObject(notSupported('pay'));
    await expect(e.quote(token(SOL), token('JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', false), 1)).rejects.toMatchObject(notSupported('receive'));
    expect(spy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

describe('the RPC through Fade Swap’s proxy', () => {
  const answer = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));

  it('reads through the proxy URL only, and says Fade Swap is busy when its caps answer 429', async () => {
    const ok = answer(200, { jsonrpc: '2.0', id: '0', result: { context: { slot: 1 }, value: { blockhash: '4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM', lastValidBlockHeight: 10 } } });
    vi.stubGlobal('fetch', ok);
    const rpc = proxiedRpc('https://swap-api.example.invalid/rpc');
    await expect(rpc.getLatestBlockhash().send()).resolves.toMatchObject({ value: { lastValidBlockHeight: 10n } });
    expect(ok.mock.calls.map((c) => String((c as unknown[])[0]))).toEqual(['https://swap-api.example.invalid/rpc']);
    vi.stubGlobal('fetch', answer(429, { jsonrpc: '2.0', id: null, error: { code: -32005, message: 'Fade Swap is busy' } }));
    await expect(proxiedRpc('https://swap-api.example.invalid/rpc').getLatestBlockhash().send()).rejects.toMatchObject({ userMessage: RPC_BUSY });
    vi.stubGlobal('fetch', answer(503, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'rpc_disabled' } }));
    await expect(proxiedRpc('https://swap-api.example.invalid/rpc').getLatestBlockhash().send()).rejects.toMatchObject({ userMessage: SWAPS_UNAVAILABLE, kind: 'paused' });
    // a provider failure reads as an outage (engine/states.ts), retried while quoting
    vi.stubGlobal('fetch', answer(500, {}));
    await expect(proxiedRpc('https://swap-api.example.invalid/rpc').getLatestBlockhash().send()).rejects.toMatchObject({ userMessage: OFFLINE, kind: 'offline' });
    vi.unstubAllGlobals();
  });
});
