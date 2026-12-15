// Test support: Jupiter build answers recorded read-only from Jupiter's keyless API (taker a fresh
// random address that holds nothing), turned into the Worker's `/v1/build` answer for any buyer,
// and composed with a Fade entry as the live engine does. Used by tests only.
import { readFileSync } from 'node:fs';
import { AccountRole, address, type Address, type Blockhash, type Instruction } from '@solana/kit';
import { compose, createAtaIdempotent, type ComposeInput, type LookupTables } from '../compose';
import { oddsOf, tableFor } from '../entryPlan';
import { expectationsOf } from '../fade/prepare';
import { findAta } from '../fade/state';
import { shapeById, type ShapeId } from '../rewards';
import type { Expected } from '../verify';
import { parseBuild, type ApiBuild } from './api';
import { decodeRent, type AccountState, type Rent } from './effects';
import { authoritySide, jupiterSide, readJupiterSwap } from './jupiterCheck';
import { TOKEN_2022_PROGRAM, TOKEN_PROGRAM, epochOfClock, parseMint, programOf, tokenProgramsOf, type MintInfo, type TokenPrograms } from '../token2022';

/** Mints read read-only on mainnet on 14 December 2026 (fixtures/token2022/mints.json): Token-2022 ones and USDC. */
const mintFixture = JSON.parse(readFileSync(new URL('./fixtures/token2022/mints.json', import.meta.url), 'utf8')) as { accounts: Record<string, { symbol: string; owner: string; data: string }>; clock: { owner: string; data: string } };
/** The Clock sysvar read with the mints (epoch 1114): which transfer fee is in force. */
export const RECORDED_CLOCK_DATA = Uint8Array.from(atob(mintFixture.clock.data), (c) => c.charCodeAt(0));
export const RECORDED_EPOCH = epochOfClock(RECORDED_CLOCK_DATA)!;
export const RECORDED_MINT_DATA: Readonly<Record<string, { symbol: string; owner: string; data: Uint8Array }>> = Object.fromEntries(
  Object.entries(mintFixture.accounts).map(([m, a]) => [m, { symbol: a.symbol, owner: a.owner, data: Uint8Array.from(atob(a.data), (c) => c.charCodeAt(0)) }]),
);
/** The recorded mints, parsed, by symbol. */
export const RECORDED_MINTS: Readonly<Record<string, MintInfo>> = Object.fromEntries(
  Object.entries(RECORDED_MINT_DATA).map(([m, a]) => [a.symbol, parseMint(address(m), a.owner, a.data)!]),
);
/** The recorded Token-2022 mints' programs, as the live engine gives them once read on chain. */
export const RECORDED_TOKEN_PROGRAMS: TokenPrograms = tokenProgramsOf(Object.values(RECORDED_MINTS), RECORDED_EPOCH);

/** Fade's default reveal fee (`cr_settle_lamports`), lamports. */
export const REVEAL_FEE = 10_000n;
export const TAKER = '321eh8it77bybx3eE5usWnpao99dhNKbgkkFxSh638fo';
export const USDC = address('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
export const SOL = address('So11111111111111111111111111111111111111112');
/** A placeholder mainnet program (the real one is not decided, Q8): never devnet's. */
export const PROGRAM = address('GA5jhYrymnpMNrprG2qHQxEkztgYoNqvfKzvJWpLYAYW');
export const TREASURY = address('2Xa1Jjj35FvWuspDiJP2N4pomKfKMWeri9yxHciGq6nM');
export const SHARE = address('A4pPqkjBTD65xVqhWjPUvuYswBTo7PD24rf6HhcagUe4');
/** The mints the app knows the buyer may hold: the pinned tokens. */
export const KNOWN_MINTS = ['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'So11111111111111111111111111111111111111112', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'].map(address);

/** The recorded builds that a Fade Swap swap may carry, and the one it must refuse (Token-2022 out). */
export const OK_BUILDS = [
  'build-usdc-sol-v1',
  'build-sol-usdc-v1',
  'build-usdc-jup-v1',
  'build-jup-usdc-v1',
  'build-usdc-bonk-v1',
  'build-bonk-usdc-v1',
  'build-usdc-sol-v0',
  // PumpSwap and Raydium CLMM, forced through Jupiter's `dexes` (round 3 of the funds review)
  'build-usdc-wojak-pumpswap-v1',
  'build-wojak-usdc-pumpswap-v1',
  'build-usdc-sol-clmm-v1',
  // Meteora DAMM v1 and Raydium AMM v4, the same way (round 4)
  'build-usdc-sol-meteora-v1',
  'build-usdc-sol-raydium-v1',
] as const;
export const TOKEN_2022_BUILD = 'build-usdc-pyusd-v1';

type Body = Record<string, unknown> & { inputMint: string; outputMint: string; inAmount: string; slippageBps: number; transactionVersion: 0 | 1 };

/** Mainnet's Rent sysvar, read on 30 November 2026 (fixtures/rent-sysvar.json). */
const rentFixture = JSON.parse(readFileSync(new URL('./fixtures/rent-sysvar.json', import.meta.url), 'utf8')) as { data: string; minimumBalance: Record<string, number> };
export const RENT_DATA = Uint8Array.from(atob(rentFixture.data), (c) => c.charCodeAt(0));
export const MAINNET_RENT = decodeRent(RENT_DATA)!;
export const MAINNET_MINIMUM_BALANCE = rentFixture.minimumBalance;
/** The Rent sysvar as an account state, for fake RPCs. */
export const RENT_STATE: AccountState = { exists: true, owner: address('Sysvar1111111111111111111111111111111111111'), lamports: 1_009_200n, data: RENT_DATA };

export const recordedRequest = (name: string): string =>
  (JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8')) as { request: string }).request.replace(/^GET /, '');

export const recorded = (name: string): Body => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8')).body;

/** The recorded answer as if built for `buyer`: the taker and his associated accounts replaced by the buyer's. */
export const forBuyer = async (body: Body, buyer: Address): Promise<Body> => {
  let text = JSON.stringify(body);
  const setup = (body.setupInstructions as { programId: string; accounts: { pubkey: string }[] }[]) ?? [];
  const mints = new Set<string>([body.inputMint, body.outputMint, SOL, USDC, ...setup.filter((i) => i.programId.startsWith('AToken')).map((i) => i.accounts[3].pubkey)]);
  for (const m of mints) {
    const legacy = await findAta(address(TAKER), address(m));
    text = text.replaceAll(`"${legacy}"`, `"${await findAta(buyer, address(m))}"`);
  }
  return JSON.parse(text.replaceAll(`"${TAKER}"`, `"${buyer}"`));
};

/** The Worker's `/v1/build` answer around a Jupiter body (route steps reshaped as the Worker does). */
export const workerBuild = (body: Body) => ({
  paused: false,
  build: {
    ...body,
    routePlan: (body.routePlan as { swapInfo: { label: string; inputMint: string; outputMint: string } }[]).map((s) => ({
      label: s.swapInfo.label,
      inputMint: s.swapInfo.inputMint,
      outputMint: s.swapInfo.outputMint,
    })),
  },
});

export interface Scenario {
  input: ComposeInput;
  expected: Expected;
  build: ApiBuild;
  buyerUsdc: Address;
  wsol: Address;
}

export const scenario = async (
  name: string,
  buyer: Address,
  o: { shape?: ShapeId; nonce?: bigint; activeChainId?: bigint; nextChainId?: bigint; ownShare?: boolean } = {},
): Promise<Scenario> => {
  const body = await forBuyer(recorded(name), buyer);
  const inputMint = address(body.inputMint);
  const outputMint = address(body.outputMint);
  const amountIn = BigInt(body.inAmount);
  const ask = { inputMint, outputMint, amount: amountIn, slippageBps: body.slippageBps, maxAccounts: 40, transactionVersion: body.transactionVersion };
  const build = parseBuild(workerBuild(body), ask);
  const leg = inputMint === USDC ? 'usdcIn' : 'usdcOut';
  const jup = readJupiterSwap(new Uint8Array(build.swap.data ?? []))!;
  const value = leg === 'usdcIn' ? amountIn : jup.minOut;
  const table = tableFor(shapeById(o.shape ?? 'quarter'), 300n);
  const buyerUsdc = await findAta(buyer, USDC);
  const side = jupiterSide(build, { leg, inputMint, outputMint, amountIn, shownMinOut: jup.minOut, usdcMint: USDC, knownMints: KNOWN_MINTS });
  const { swap } = await side.build(buyer);
  const input: ComposeInput = {
    programAddress: PROGRAM,
    buyer,
    buyerUsdc,
    shareAccount: o.ownShare ? buyerUsdc : SHARE,
    usdcMint: USDC,
    protocolTreasury: TREASURY,
    cost: value / 100n,
    table,
    nonce: o.nonce ?? 0n,
    activeChainId: o.activeChainId ?? 1n,
    nextChainId: o.nextChainId ?? 0n,
    maxCrankLamports: REVEAL_FEE,
    value,
    leg,
    swap,
    // as prepareOpen: the buyer's USDC account only when the route does not create it
    createAccounts: leg === 'usdcOut' && !swap.setup.some((i) => i.accounts?.[1]?.address === buyerUsdc) ? [createAtaIdempotent(buyer, buyerUsdc, buyer, USDC)] : [],
    version: body.transactionVersion,
    blockhash: { blockhash: '4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM' as Blockhash, lastValidBlockHeight: 100n },
    computeUnits: 400_000,
    microLamports: 10_000n,
    lookupTables: body.transactionVersion === 0 ? (body.addressesByLookupTableAddress as LookupTables) : undefined,
  };
  return { input, expected: expectationsOf(input, { odds: oddsOf(table), side }), build, buyerUsdc, wsol: await findAta(buyer, SOL) };
};

export const composed = async (s: Scenario) => compose(s.input);

/** The recorded authority build's taker and the buyer whose JUP account it delivers to. */
export const RECORDED_AUTHORITY = 'HrKsUJTokn7Rpxrpt5xx9AB55jXoqh3qCRq5V2XJDbnX';
/** Builds recorded with a fresh taker and `destinationTokenAccount`: the real shapes under an authority. */
export const RECORDED_AUTHORITY_BUILDS = ['build-usdc-jup-authority-v1', 'build-usdc-sol-authority-v1', 'build-sol-usdc-authority-v1', 'build-usdc-bonk-authority-v1'] as const;
export const AUTHORITY_BUILDS = [...RECORDED_AUTHORITY_BUILDS, ...OK_BUILDS.filter((n) => n.endsWith('v1'))] as const;

/**
 * A recorded build as Jupiter would answer for an ephemeral authority `T` with the output sent to
 * `buyer`'s own account: the taker and its accounts become T's, and the destination slot (route_v2's
 * override, the shared route's destination) the buyer's account. The authority build was recorded
 * that way (taker a fresh address, `destinationTokenAccount` the fixtures' buyer's JUP account).
 */
export const forAuthority = async (name: string, T: Address, buyer: Address, tp?: TokenPrograms): Promise<Body> => {
  const raw = recorded(name);
  // recorded under an authority: the request named the destination (the authority builds, M4's)
  const underAuthority = new URL(recordedRequest(name)).searchParams.has('destinationTokenAccount');
  const recordedTaker = underAuthority ? (new URL(recordedRequest(name)).searchParams.get('taker') ?? RECORDED_AUTHORITY) : TAKER;
  let text = JSON.stringify(raw);
  const setup = (raw.setupInstructions as { programId: string; accounts: { pubkey: string }[] }[]) ?? [];
  const mints = new Set<string>([raw.inputMint, raw.outputMint, SOL, USDC, ...setup.filter((i) => i.programId.startsWith('AToken')).map((i) => i.accounts[3].pubkey)]);
  // the destination the recording asked for (an arbitrary address standing for a buyer's account)
  const recordedDest = new URL(recordedRequest(name)).searchParams.get('destinationTokenAccount') ?? '';
  const dest = await findAta(buyer, address(raw.outputMint), programOf(tp, address(raw.outputMint)));
  if (underAuthority) text = text.replaceAll(`"${recordedDest}"`, `"${dest}"`);
  // the taker's accounts under either program become T's under the same one
  for (const m of mints)
    for (const program of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM]) text = text.replaceAll(`"${await findAta(address(recordedTaker), address(m), program)}"`, `"${await findAta(T, address(m), program)}"`);
  const body = JSON.parse(text.replaceAll(`"${recordedTaker}"`, `"${T}"`)) as Body;
  if (!underAuthority) {
    // route_v2's destination override slot (7) or the shared route's destination (5): the buyer's
    const sw = body.swapInstruction as { data: string; accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[] };
    const shared = atob(sw.data).charCodeAt(0) === 0xd1;
    sw.accounts[shared ? 5 : 7] = { pubkey: dest, isSigner: false, isWritable: true };
  }
  return body;
};

export interface AuthorityScenario extends Scenario {
  T: Address;
  destination: Address;
  side: Awaited<ReturnType<typeof authoritySide>>;
}

export const authorityScenario = async (
  name: string,
  buyer: Address,
  T: Address,
  o: { shape?: ShapeId; sweep?: bigint; rent?: Rent | null; probe?: boolean; tokenPrograms?: TokenPrograms } = {},
): Promise<AuthorityScenario> => {
  const body = await forAuthority(name, T, buyer, o.tokenPrograms);
  const inputMint = address(body.inputMint);
  const outputMint = address(body.outputMint);
  const amountIn = BigInt(body.inAmount);
  const ask = { inputMint, outputMint, amount: amountIn, slippageBps: body.slippageBps, maxAccounts: 40, transactionVersion: body.transactionVersion };
  const build = parseBuild(workerBuild(body), ask);
  const leg = inputMint === USDC ? 'usdcIn' : 'usdcOut';
  const jup = readJupiterSwap(new Uint8Array(build.swap.data ?? []))!;
  const value = leg === 'usdcIn' ? amountIn : jup.minOut;
  const table = tableFor(shapeById(o.shape ?? 'quarter'), 300n);
  const buyerUsdc = await findAta(buyer, USDC);
  // the swap's Token-2022 mints only, as the engine reads them (its two sides)
  const tokenPrograms = o.tokenPrograms ? new Map([...o.tokenPrograms].filter(([m]) => m === inputMint || m === outputMint)) : undefined;
  const side = await authoritySide(build, {
    leg,
    buyer,
    authority: T,
    inputMint,
    outputMint,
    amountIn,
    shownMinOut: jup.minOut,
    usdcMint: USDC,
    knownMints: KNOWN_MINTS,
    sweepLamports: o.sweep,
    rent: o.rent === undefined ? MAINNET_RENT : o.rent,
    probe: o.probe,
    ...(tokenPrograms?.size ? { tokenPrograms } : {}),
  });
  const { swap, createAccounts } = await side.build(buyer);
  const input: ComposeInput = {
    programAddress: PROGRAM,
    buyer,
    buyerUsdc,
    shareAccount: SHARE,
    usdcMint: USDC,
    protocolTreasury: TREASURY,
    cost: value / 100n,
    table,
    nonce: 0n,
    activeChainId: 1n,
    nextChainId: 0n,
    maxCrankLamports: REVEAL_FEE,
    value,
    leg,
    swap,
    // as prepareOpen: the buyer's USDC account when missing (USDC out), then the side's own
    createAccounts: [...(leg === 'usdcOut' ? [createAtaIdempotent(buyer, buyerUsdc, buyer, USDC)] : []), ...createAccounts],
    version: body.transactionVersion,
    blockhash: { blockhash: '4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM' as Blockhash, lastValidBlockHeight: 100n },
    computeUnits: 400_000,
    microLamports: 10_000n,
    lookupTables: body.transactionVersion === 0 ? (body.addressesByLookupTableAddress as LookupTables) : undefined,
  };
  return { input, expected: expectationsOf(input, { odds: oddsOf(table), side }), build, buyerUsdc, wsol: await findAta(buyer, SOL), T, destination: await findAta(buyer, outputMint, programOf(tokenPrograms, outputMint)), side };
};

export const meta = (a: Address, role: AccountRole = AccountRole.WRITABLE) => ({ address: a, role });
export const ix = (programAddress: Address, accounts: ReturnType<typeof meta>[], data: number[]): Instruction => ({ programAddress, accounts, data: new Uint8Array(data) });

/**
 * A pair with no USDC side whose buyer holds no USDC (D-4): the main route and the conversion, two
 * recorded builds (fixtures, e.g. `m4/sol-bonk-50-ma30` and `m4/sol-usdc-0.5-ma16`) under the same
 * T, composed as the live engine composes them: the swap, then the conversion into the buyer's own
 * USDC account (created first), then the entry, sized on the value the conversion gives.
 */
export const noUsdcScenario = async (
  main: string,
  conversion: string,
  buyer: Address,
  T: Address,
  o: { probe?: boolean; sweep?: bigint; programAddress?: Address; nextChainId?: bigint } = {},
) => {
  const mainBody = await forAuthority(main, T, buyer);
  const convBody = await forAuthority(conversion, T, buyer);
  const inputMint = address(mainBody.inputMint);
  const outputMint = address(mainBody.outputMint);
  const amountIn = BigInt(mainBody.inAmount);
  const askOf = (b: Body) => ({ inputMint: address(b.inputMint), outputMint: address(b.outputMint), amount: BigInt(b.inAmount), slippageBps: b.slippageBps, maxAccounts: 30, transactionVersion: b.transactionVersion });
  const build = parseBuild(workerBuild(mainBody), askOf(mainBody));
  const convBuild = parseBuild(workerBuild(convBody), askOf(convBody));
  const jup = readJupiterSwap(new Uint8Array(build.swap.data ?? []))!;
  const cj = readJupiterSwap(new Uint8Array(convBuild.swap.data ?? []))!;
  const conversionIn = BigInt(convBody.inAmount);
  // the swap's value from the conversion's least USDC, scaled to the whole input: its 1 % is the cost
  const value = (cj.minOut * amountIn) / conversionIn;
  const cost = value / 100n;
  const table = tableFor(shapeById('quarter'), 300n);
  const buyerUsdc = await findAta(buyer, USDC);
  const options = {
    leg: 'none' as const,
    buyer,
    authority: T,
    inputMint,
    outputMint,
    amountIn,
    shownMinOut: jup.minOut,
    usdcMint: USDC,
    knownMints: KNOWN_MINTS,
    rent: MAINNET_RENT,
    conversion: { build: convBuild, amountIn: conversionIn, shownMinOut: 0n },
  };
  const side = await authoritySide(build, { ...options, sweepLamports: o.sweep, probe: o.probe });
  const { swap, createAccounts } = await side.build(buyer);
  const input: ComposeInput = {
    programAddress: o.programAddress ?? PROGRAM,
    buyer,
    buyerUsdc,
    shareAccount: SHARE,
    usdcMint: USDC,
    protocolTreasury: TREASURY,
    cost,
    table,
    nonce: 0n,
    activeChainId: 1n,
    nextChainId: o.nextChainId ?? 0n,
    maxCrankLamports: REVEAL_FEE,
    value,
    leg: 'none',
    swap,
    // as prepareOpen for a buyer with no USDC account: his USDC account first, then the side's own
    createAccounts: [createAtaIdempotent(buyer, buyerUsdc, buyer, USDC), ...createAccounts],
    version: 1,
    blockhash: { blockhash: '4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM' as Blockhash, lastValidBlockHeight: 100n },
    computeUnits: 400_000,
    microLamports: 10_000n,
  };
  return { input, expected: expectationsOf(input, { odds: oddsOf(table), side }), build, convBuild, options, side, buyerUsdc, conversionIn, conversionMinOut: cj.minOut, amountIn, cost, value };
};
