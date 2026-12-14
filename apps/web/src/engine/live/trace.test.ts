// The instruction trace a swap reaches once Phantom adds its Lighthouse assertions (live/trace.ts),
// held to Fade Swap swaps that landed on mainnet (read on 13 December 2026), and what the engine
// does with it: a route that would fill the trace is built again at the next lower maxAccounts
// before the wallet is asked, or refused; a send the runtime refused for it reads in its own words.
import { describe, expect, it } from 'vitest';
import { SOLANA_ERROR__INSTRUCTION_ERROR__MAX_INSTRUCTION_TRACE_LENGTH_EXCEEDED, generateKeyPairSigner, createSolanaRpcFromTransport, type RpcTransport } from '@solana/kit';
import { compose } from '../compose';
import { SwapRefused } from '../fade/results';
import { TOO_MANY_STEPS, WALLET_STEPS_FULL, WALLET_STEPS_FULL_AT_SIMPLEST, WOULD_FAIL } from '../states';
import { LIGHTHOUSE_PROGRAM } from '../verify';
import { MAX_ACCOUNTS_TRIES, fitTrace, traceOverMessage, traceRefusal } from './engine';
import { writableAccounts } from './preflight';
import { INSTRUCTION_ERROR_BASE, INSTRUCTION_ERROR_NAMES } from './rpcErrorNames';
import { sendFirst, sendRefusal, traceFull } from './send';
import { PROGRAM, authorityScenario } from './testing';
import { INSTRUCTION_TRACE_LIMIT, TRACE_MARGIN, innerCountOf, lighthouseFor, overTrace, predictedTrace, signedTrace, walletAdded, walletAdds, walletSeenOf, writableCountOf } from './trace';

/**
 * Fade Swap swaps Phantom signed in its full mode, as the chain holds them: the Lighthouse
 * instructions it added, all top-level instructions (Lighthouse's among them), the CPIs (inner
 * instructions; none under Lighthouse), the message's writable accounts and the trace the runtime
 * counted. The first filled the trace to exactly 64; one more CPI or one more writable account and
 * it would have failed as the USDC to SOL swap of 13 December did.
 */
const ON_CHAIN = [
  { sig: '4UHneQuY', lighthouse: 27, topLevel: 39, cpis: 25, writable: 26, trace: 64 },
  { sig: 't4XJ4syD', lighthouse: 27, topLevel: 38, cpis: 21, writable: 26, trace: 59 },
  { sig: '2yqr4ZCg', lighthouse: 22, topLevel: 33, cpis: 22, writable: 21, trace: 55 },
  { sig: '5k1HULbn', lighthouse: 18, topLevel: 30, cpis: 21, writable: 17, trace: 51 },
  { sig: '5NrzsDsK', lighthouse: 18, topLevel: 30, cpis: 21, writable: 17, trace: 51 },
  { sig: '583qdMPf', lighthouse: 18, topLevel: 30, cpis: 21, writable: 17, trace: 51 },
  { sig: '3ScZMqEk', lighthouse: 17, topLevel: 29, cpis: 21, writable: 16, trace: 50 },
  { sig: 'gjciXfRX', lighthouse: 17, topLevel: 29, cpis: 21, writable: 16, trace: 50 },
] as const;

describe('the trace with Phantom’s assertions, predicted before the wallet is asked', () => {
  it.each(ON_CHAIN)('$sig: Lighthouse = writable + 1, and the prediction is the trace the runtime counted', (c) => {
    expect(lighthouseFor(c.writable)).toBe(c.lighthouse);
    // what the page built: the top-level instructions less the wallet's; the probe's CPIs
    const own = { topLevel: c.topLevel - c.lighthouse, inner: c.cpis, writable: c.writable };
    expect(predictedTrace(own) - TRACE_MARGIN).toBe(c.trace);
    // and after signing, counted from the bytes the wallet returned
    expect(signedTrace({ instructions: c.topLevel, inner: c.cpis })).toBe(c.trace);
  });

  it('the swap that filled the trace exactly is now built again lower: one more step would have failed it', () => {
    const full = ON_CHAIN[0];
    expect(full.trace).toBe(INSTRUCTION_TRACE_LIMIT);
    expect(overTrace(full.trace)).toBe(false);
    expect(overTrace(predictedTrace({ topLevel: full.topLevel - full.lighthouse, inner: full.cpis, writable: full.writable }))).toBe(true);
    expect(overTrace(signedTrace({ instructions: full.topLevel + 1, inner: full.cpis }))).toBe(true);
  });

  it('counts the RPC’s inner instructions at every depth, and says when it did not report them', () => {
    expect(innerCountOf([{ instructions: [1, 2, 3] }, { instructions: [] }, { instructions: [4] }])).toBe(4);
    expect(innerCountOf([])).toBe(0);
    expect(innerCountOf(null)).toBeNull();
    expect(innerCountOf(undefined)).toBeNull();
  });

  it('reads the writable accounts from the message the wallet sees, the buyer and the swap authority among them', async () => {
    const buyer = (await generateKeyPairSigner()).address;
    const T = (await generateKeyPairSigner()).address;
    const s = await authorityScenario('build-usdc-sol-authority-v1', buyer, T);
    const c = await compose(s.input);
    const programs = new Set(c.instructions.map((i) => i.programAddress));
    const fromInstructions = writableAccounts(buyer, c.instructions).filter((a) => !programs.has(a));
    expect(fromInstructions).toContain(T);
    expect(writableCountOf(c.messageBytes)).toBe(fromInstructions.length);
  });
});

/**
 * The route as the engine sees it at each maxAccounts: at 40 the multi-hop route of the swap that
 * filled the trace (12 top-level, 25 CPIs, 26 writable: 66 with the margin), at 30 the one-hop
 * route of the swaps that landed with room (12, 21, 16: 52).
 */
const ROUTE_AT: Record<number, { topLevel: number; inner: number; writable: number }> = {
  40: { topLevel: 12, inner: 25, writable: 26 },
  30: { topLevel: 12, inner: 21, writable: 16 },
};

describe('a route whose trace would not fit is built again lower before the wallet is asked', () => {
  it('built at 40 over the limit: built again at 30, which fits, two build calls in all', async () => {
    const built: number[] = [];
    const done = await fitTrace(MAX_ACCOUNTS_TRIES, async (from) => {
      const at = from[0];
      built.push(at);
      return { maxAccounts: at, done: { at, trace: predictedTrace(ROUTE_AT[at]) } };
    });
    expect(built).toEqual([40, 30]);
    expect(done).toEqual({ at: 30, trace: 52 });
    expect(overTrace(done.trace)).toBe(false);
  });

  it('a route that fits at 40 is not built again', async () => {
    const built: number[] = [];
    const done = await fitTrace(MAX_ACCOUNTS_TRIES, async (from) => {
      built.push(from[0]);
      return { maxAccounts: from[0], done: { trace: predictedTrace(ROUTE_AT[30]) } };
    });
    expect(built).toEqual([40]);
    expect(done.trace).toBe(52);
  });

  it('over the limit at the lowest maxAccounts (the size retry already used it): refused before signing, nothing built a third time', async () => {
    const runs: (readonly number[])[] = [];
    const err = await fitTrace(MAX_ACCOUNTS_TRIES, async (from) => {
      runs.push(from);
      // the size retry inside prepareWithinLimits went down to 30
      return { maxAccounts: 30, done: { trace: predictedTrace(ROUTE_AT[40]) } };
    }).catch((e: unknown) => e);
    expect(runs).toEqual([MAX_ACCOUNTS_TRIES]);
    expect(err).toBeInstanceOf(SwapRefused);
    expect((err as SwapRefused).userMessage).toBe(TOO_MANY_STEPS);
    expect((err as SwapRefused).detail).toBe('trace-over-limit (66 of 64)');
  });

  it('still over the limit at 30: refused in the same words', async () => {
    const err = await fitTrace(MAX_ACCOUNTS_TRIES, async (from) => ({ maxAccounts: from[0], done: { trace: 70 } })).catch((e: unknown) => e);
    expect((err as SwapRefused).userMessage).toBe(TOO_MANY_STEPS);
  });

  it('an RPC that does not report inner instructions leaves the trace unknown: not refused here, the checks after signing stand', async () => {
    const done = await fitTrace(MAX_ACCOUNTS_TRIES, async (from) => ({ maxAccounts: from[0], done: { trace: null } }));
    expect(done.trace).toBeNull();
  });

  it('the two-route trials (no USDC side) take the same path', async () => {
    const built: number[] = [];
    await fitTrace([30, 24], async (from) => {
      built.push(from[0]);
      return { maxAccounts: from[0], done: { trace: from[0] === 30 ? 65 : 60 } };
    });
    expect(built).toEqual([30, 24]);
  });

  it('the refusal’s detail names no address, only the counts', () => {
    expect(traceRefusal(65).detail).toBe('trace-over-limit (65 of 64)');
  });
});

describe('a send the runtime refused for its trace', () => {
  const rpcRefusing = (err: unknown) =>
    createSolanaRpcFromTransport((async ({ payload }: { payload: { id: unknown } }) => ({
      jsonrpc: '2.0',
      id: payload.id,
      error: { code: -32002, message: 'Transaction simulation failed', data: { accounts: null, err, innerInstructions: null, logs: [], replacementBlockhash: null, returnData: null, unitsConsumed: 0 } },
    })) as unknown as RpcTransport);
  // as the wallet returned it: 37 instructions of the page's, then Phantom's two last assertions
  const instructions = [...Array(37).fill({ programAddress: 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4' }), { programAddress: LIGHTHOUSE_PROGRAM }, { programAddress: LIGHTHOUSE_PROGRAM }] as never[];

  it('the runtime’s name is known to the error list, at kit’s own code', () => {
    expect(INSTRUCTION_ERROR_BASE + 1 + INSTRUCTION_ERROR_NAMES.indexOf('MaxInstructionTraceLengthExceeded')).toBe(SOLANA_ERROR__INSTRUCTION_ERROR__MAX_INSTRUCTION_TRACE_LENGTH_EXCEEDED);
  });

  it('reads in the words the engine picks, never "would fail", its code kept behind Details; by default the route’s own length, blaming no wallet', async () => {
    const r = await sendFirst(rpcRefusing({ InstructionError: [38, 'MaxInstructionTraceLengthExceeded'] }), new Uint8Array([1, 2, 3]), { instructions, program: PROGRAM }, async () => undefined);
    expect(r.sent).toBe(false);
    if (r.sent) return;
    expect(r.failure).toEqual({ at: 'lighthouse', index: 38, custom: null, error: 'MaxInstructionTraceLengthExceeded' });
    expect(traceFull(r)).toBe(true);
    expect(sendRefusal(r, false, true).userMessage).toBe(TOO_MANY_STEPS);
    const refused = sendRefusal(r, false, true, WALLET_STEPS_FULL);
    expect(refused.userMessage).toBe(WALLET_STEPS_FULL);
    expect(refused.userMessage).not.toBe(WOULD_FAIL);
    expect(refused.detail).toBe('send-would-fail (lighthouse MaxInstructionTraceLengthExceeded)');
  });

  it('another runtime error at the same place is still "would fail"', async () => {
    const r = await sendFirst(rpcRefusing({ InstructionError: [38, 'ComputationalBudgetExceeded'] }), new Uint8Array([1, 2, 3]), { instructions, program: PROGRAM }, async () => undefined);
    if (r.sent) throw new Error('sent');
    expect(traceFull(r)).toBe(false);
    expect(sendRefusal(r, false).userMessage).toBe(WOULD_FAIL);
    expect(sendRefusal(r, false, false, WALLET_STEPS_FULL).userMessage).toBe(WOULD_FAIL);
  });
});

describe('what the wallet added, learned from the bytes it returned (PR #73 review)', () => {
  const ix = (programAddress: string) => ({ programAddress });
  const built = Array(37).fill(ix('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'));

  it('Phantom’s full mode (writable + 1 assertions): nothing beyond the prediction', () => {
    const seen = walletSeenOf({ built: built.length, returned: [...built, ...Array(27).fill(ix(LIGHTHOUSE_PROGRAM))], writable: 26 });
    expect(seen).toEqual({ lighthouse: true, excess: 0 });
    expect(walletAdds(26, seen)).toBe(lighthouseFor(26));
    expect(walletAdded(seen)).toBe(true);
  });

  it('a wallet adding more than the prediction: the excess counts in the next prediction', () => {
    // the review’s example, built at 30: 12 top-level, 21 CPIs and 26 writable predict 62, which passes; the wallet added 31 assertions, 4 more than predicted
    const seen = walletSeenOf({ built: 12, returned: [...Array(12).fill(ix('X')), ...Array(31).fill(ix(LIGHTHOUSE_PROGRAM))], writable: 26 });
    expect(seen).toEqual({ lighthouse: true, excess: 4 });
    const before = predictedTrace({ topLevel: 12, inner: 21, writable: 26 });
    expect(overTrace(before)).toBe(false);
    expect(predictedTrace({ topLevel: 12, inner: 21, writable: 26, wallet: seen })).toBe(before + 4);
    expect(overTrace(predictedTrace({ topLevel: 12, inner: 21, writable: 26, wallet: seen }))).toBe(true);
  });

  it('a wallet seen adding no assertion (Solflare, the Seeker wallet): none predicted for its next swap', () => {
    const seen = walletSeenOf({ built: built.length, returned: built, writable: 26 });
    expect(seen).toEqual({ lighthouse: false, excess: 0 });
    expect(walletAdded(seen)).toBe(false);
    expect(walletAdds(22, seen)).toBe(0);
    // the review's example at 24: 65 with Phantom's assertions, 42 with the margin for this wallet
    expect(predictedTrace({ topLevel: 14, inner: 26, writable: 22 })).toBe(65);
    expect(predictedTrace({ topLevel: 14, inner: 26, writable: 22, wallet: seen })).toBe(14 + 26 + TRACE_MARGIN);
  });

  it('a wallet that added only its own budget instructions: counted, without assertions', () => {
    const seen = walletSeenOf({ built: built.length, returned: [...built, ix('ComputeBudget111111111111111111111111111111'), ix('ComputeBudget111111111111111111111111111111')], writable: 26 });
    expect(seen).toEqual({ lighthouse: false, excess: 2 });
    expect(walletAdds(26, seen)).toBe(2);
    expect(walletAdded(seen)).toBe(true);
  });

  it('a wallet never seen: Phantom’s full mode, as before', () => {
    expect(walletAdds(26)).toBe(27);
    expect(walletAdds(26, null)).toBe(27);
  });
});

describe('the words of a trace found full after signing (PR #73 review)', () => {
  const phantom = { lighthouse: true, excess: 0 };
  it('promises a simpler route only when the route was built above the lowest maxAccounts', () => {
    expect(traceOverMessage(phantom, true)).toBe(WALLET_STEPS_FULL);
    expect(traceOverMessage(phantom, false)).toBe(WALLET_STEPS_FULL_AT_SIMPLEST);
    expect(WALLET_STEPS_FULL_AT_SIMPLEST).not.toMatch(/simpler/);
  });
  it('blames the wallet only when it added something', () => {
    expect(traceOverMessage({ lighthouse: false, excess: 0 }, true)).toBe(TOO_MANY_STEPS);
    expect(traceOverMessage({ lighthouse: false, excess: 0 }, false)).toBe(TOO_MANY_STEPS);
    expect(traceOverMessage({ lighthouse: false, excess: 1 }, false)).toBe(WALLET_STEPS_FULL_AT_SIMPLEST);
  });
});

describe('the words', () => {
  it.each([TOO_MANY_STEPS, WALLET_STEPS_FULL, WALLET_STEPS_FULL_AT_SIMPLEST])('%s: says nothing was sent, what to do, and has no em dash', (m) => {
    expect(m).toMatch(/nothing was sent/);
    expect(m).not.toMatch(/—/);
    expect(m).not.toMatch(/Lighthouse|trace|CPI|instruction/i);
  });
});
