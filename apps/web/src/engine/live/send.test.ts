// The swap's first send (live/send.ts): the bytes the wallet signed first and T after, sent with the
// RPC's preflight on, as Phantom's v1 recipe sends what the wallet returns; a preflight refusal
// forwarded nothing, so it reads as "nothing was sent", in the pre-sign simulation's words. Driven
// through @solana/kit's own RPC client over a transport answering as the RPC answers (JSON-RPC
// errors -32002 and -32003 with their `data`), so kit's own reading of those errors is what is tested.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSolanaRpcFromTransport, generateKeyPairSigner, type Instruction, type RpcTransport } from '@solana/kit';
import { FADE_ERROR__PAUSED, isOpenEntry, parseOpenEntry } from '@swapback/fade';
import { compose } from '../compose';
import { SwapRefused } from '../fade/results';
import { AUTHORITY_FAILED, NONCE_MOVED, NOT_ENOUGH_SOL, NOT_ENOUGH_SOL_TO_SWAP, NOT_ENOUGH_USDC, OFFLINE, PRICE_MOVED_WHILE_APPROVING, SEND_EXPIRED, WOULD_FAIL, fadeRefusal } from '../states';
import { LIGHTHOUSE_PROGRAM } from '../verify';
import { BLOCKHASH_RETRIES, BLOCKHASH_RETRY_MS, INVALID_RETRIES, LOG_TAIL_LINES, UNHEALTHY_RETRIES, logTail, priceMoved, sanitized, sendFirst, sendRefusal } from './send';
import { JUPITER_PROGRAM } from './jupiterCheck';
import { PROGRAM, authorityScenario } from './testing';

type Answer = { result: unknown } | { error: { code: number; message: string; data?: unknown } };
/** A preflight failure as the RPC answers it: the simulation's result, its `err` the transaction's error. */
const preflight = (err: unknown, logs: string[] = []): Answer => ({
  error: { code: -32002, message: 'Transaction simulation failed', data: { accounts: null, err, innerInstructions: null, logs, replacementBlockhash: null, returnData: null, unitsConsumed: 0 } },
});
const SIGNATURE = '5'.repeat(88);
const sent: Answer = { result: SIGNATURE };

/** An RPC whose n-th call gets `answers[n]` (the last one again past the end); its calls kept in order. */
const rpcAnswering = (...answers: Answer[]) => {
  const calls: { method: string; params: unknown[] }[] = [];
  const transport = (async ({ payload }: { payload: { id: unknown; method: string; params: unknown[] } }) => {
    calls.push({ method: payload.method, params: payload.params });
    const a = answers[Math.min(calls.length - 1, answers.length - 1)]!;
    return 'error' in a ? { jsonrpc: '2.0', id: payload.id, error: a.error } : { jsonrpc: '2.0', id: payload.id, result: a.result };
  }) as unknown as RpcTransport;
  return { rpc: createSolanaRpcFromTransport(transport), calls };
};

const WIRE = new Uint8Array([1, 2, 3, 4]);
/** The message's instructions as the wallet returned them: Lighthouse first shifts every index by one. */
const INSTRUCTIONS = [{ programAddress: LIGHTHOUSE_PROGRAM }, { programAddress: 'ComputeBudget111111111111111111111111111111' }, { programAddress: PROGRAM }] as never[];
const waits: number[] = [];
const wait = async (ms: number) => void waits.push(ms);
const send = (rpc: ReturnType<typeof rpcAnswering>['rpc']) => {
  waits.length = 0;
  return sendFirst(rpc, WIRE, { instructions: INSTRUCTIONS, program: PROGRAM }, wait);
};

describe('the first send: preflight on, a refusal forwarded nothing', () => {
  it('sends the bytes once, base64, with the preflight on at `confirmed`', async () => {
    const { rpc, calls } = rpcAnswering(sent);
    expect(await send(rpc)).toEqual({ sent: true });
    expect(calls).toEqual([{ method: 'sendTransaction', params: [Buffer.from(WIRE).toString('base64'), { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed' }] }]);
    expect(waits).toEqual([]);
  });

  it('reads AlreadyProcessed as sent: the same bytes landed', async () => {
    const { rpc, calls } = rpcAnswering(preflight('AlreadyProcessed'));
    expect(await send(rpc)).toEqual({ sent: true });
    expect(calls).toHaveLength(1);
  });

  it('asks again once, a second later, about a blockhash the RPC does not know yet (the wallet’s, refreshed), then sends', async () => {
    const { rpc, calls } = rpcAnswering(preflight('BlockhashNotFound'), sent);
    expect(await send(rpc)).toEqual({ sent: true });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
    expect(waits).toEqual([BLOCKHASH_RETRY_MS]);
  });

  it('a blockhash still unknown the second time: not sent, send-blockhash-not-found, no third ask', async () => {
    const { rpc, calls } = rpcAnswering(preflight('BlockhashNotFound'));
    expect(await send(rpc)).toEqual({ sent: false, code: 'send-blockhash-not-found', fadeError: null, solShort: false });
    expect(calls).toHaveLength(1 + BLOCKHASH_RETRIES);
    expect(waits).toEqual([BLOCKHASH_RETRY_MS]);
  });

  it('Fade’s refusal at its instruction, counted in the message returned (Lighthouse first): Fade’s own code', async () => {
    const { rpc } = rpcAnswering(preflight({ InstructionError: [2, { Custom: FADE_ERROR__PAUSED }] }));
    expect(await send(rpc)).toEqual({ sent: false, code: 'send-would-fail', fadeError: FADE_ERROR__PAUSED, solShort: false, failure: { at: 'fade', index: 2, custom: FADE_ERROR__PAUSED, error: String(FADE_ERROR__PAUSED) }, low: null, moved: false });
    // the same code at another program's instruction is not Fade's
    const other = rpcAnswering(preflight({ InstructionError: [0, { Custom: FADE_ERROR__PAUSED }] }));
    expect(await send(other.rpc)).toEqual({ sent: false, code: 'send-would-fail', fadeError: null, solShort: false, failure: { at: 'lighthouse', index: 0, custom: FADE_ERROR__PAUSED, error: String(FADE_ERROR__PAUSED) }, low: null, moved: false });
  });

  it('the wallet short of SOL: its fee, its rent, the System program’s own failure', async () => {
    for (const [err, logs] of [
      ['InsufficientFundsForFee', []],
      [{ InsufficientFundsForRent: { account_index: 0 } }, []],
      [{ InstructionError: [1, { Custom: 1 }] }, ['Program 11111111111111111111111111111111 failed: custom program error: 0x1']],
    ] as const) {
      const { rpc } = rpcAnswering(preflight(err, [...logs]));
      expect(await send(rpc)).toMatchObject({ sent: false, code: 'send-would-fail', solShort: true });
    }
  });

  it('a signature that does not verify: not sent, send-signature-invalid', async () => {
    const { rpc } = rpcAnswering({ error: { code: -32003, message: 'Transaction signature verification failure' } });
    expect(await send(rpc)).toEqual({ sent: false, code: 'send-signature-invalid', fadeError: null, solShort: false });
  });

  it('a signature the preflight’s simulation finds failing (Agave 3.1 and later, -32002 SignatureFailure): not sent, send-signature-invalid', async () => {
    const { rpc, calls } = rpcAnswering(preflight('SignatureFailure'));
    expect(await send(rpc)).toEqual({ sent: false, code: 'send-signature-invalid', fadeError: null, solShort: false });
    expect(calls).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it('bytes the RPC does not take as a transaction (-32602, answered before anything is forwarded): sent once more a second later, then not sent, send-invalid-transaction', async () => {
    const { rpc, calls } = rpcAnswering({ error: { code: -32602, message: 'invalid transaction: encoded solana_transaction::versioned::VersionedTransaction too large: 4200 bytes (max: encoded/raw 5464/4096)' } });
    expect(await send(rpc)).toEqual({
      sent: false,
      code: 'send-invalid-transaction',
      fadeError: null,
      solShort: false,
      note: 'invalid transaction: encoded solana_transaction::versioned::VersionedTransaction too large: 4200 bytes (max: encoded/raw 5464/4096)',
    });
    expect(calls).toHaveLength(1 + INVALID_RETRIES);
    expect(calls[1]).toEqual(calls[0]);
    expect(waits).toEqual([BLOCKHASH_RETRY_MS]);
  });

  it('a -32602 the second send does not repeat: sent', async () => {
    const { rpc, calls } = rpcAnswering({ error: { code: -32602, message: 'invalid transaction: failed to deserialize' } }, sent);
    expect(await send(rpc)).toEqual({ sent: true });
    expect(calls).toHaveLength(2);
    expect(waits).toEqual([BLOCKHASH_RETRY_MS]);
  });

  it('throws any other failure as it came: the send may have reached the network', async () => {
    const transport = (async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as RpcTransport;
    await expect(send(createSolanaRpcFromTransport(transport))).rejects.toThrow();
    const { rpc } = rpcAnswering({ error: { code: -32000, message: 'something else' } });
    await expect(send(rpc)).rejects.toThrow();
  });

  it('asks an unhealthy node (-32005, the preflight’s health check: nothing forwarded) once more a second later, then refuses as not sent', async () => {
    const unhealthy = { error: { code: -32005, message: 'Node is unhealthy', data: { numSlotsBehind: 42 } } };
    const twice = rpcAnswering(unhealthy, unhealthy);
    expect(await send(twice.rpc)).toEqual({ sent: false, code: 'send-node-unhealthy', fadeError: null, solShort: false });
    expect(twice.calls).toHaveLength(1 + UNHEALTHY_RETRIES);
    expect(waits).toEqual([BLOCKHASH_RETRY_MS]);
    const then = rpcAnswering(unhealthy, sent);
    expect(await send(then.rpc)).toEqual({ sent: true });
    expect(then.calls).toHaveLength(2);
  });

  it('an unhealthy node, then a blockhash it does not know yet: each refusal keeps its own second ask, then sends', async () => {
    const unhealthy = { error: { code: -32005, message: 'Node is unhealthy', data: { numSlotsBehind: 42 } } };
    const { rpc, calls } = rpcAnswering(unhealthy, preflight('BlockhashNotFound'), sent);
    expect(await send(rpc)).toEqual({ sent: true });
    expect(calls).toHaveLength(1 + UNHEALTHY_RETRIES + BLOCKHASH_RETRIES);
    expect(waits).toEqual([BLOCKHASH_RETRY_MS, BLOCKHASH_RETRY_MS]);
    // and never more than one second ask for each
    const always = rpcAnswering(unhealthy, preflight('BlockhashNotFound'), unhealthy);
    expect(await send(always.rpc)).toEqual({ sent: false, code: 'send-node-unhealthy', fadeError: null, solShort: false });
    expect(always.calls).toHaveLength(3);
  });
});

const ADDRESS = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const SIG = '5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW';
const LOGS = [
  `Program ${LIGHTHOUSE_PROGRAM} invoke [1]`,
  `Program ${LIGHTHOUSE_PROGRAM} success`,
  `Program ${JUPITER_PROGRAM} invoke [1]`,
  `Program log: account ${ADDRESS} out ${SIG} at https://rpc.example.invalid/?api-key=secret`,
  'Program log: Error: SlippageToleranceExceeded',
  `Program ${JUPITER_PROGRAM} failed: custom program error: 0x1771`,
];

describe('a preflight refusal, placed: the program of the failing instruction and its error, never an address', () => {
  afterEach(() => vi.restoreAllMocks());

  it('names the program by its kind and the error by its code or the runtime’s name, its index read in the message returned', async () => {
    const message = [
      { programAddress: LIGHTHOUSE_PROGRAM },
      { programAddress: 'ComputeBudget111111111111111111111111111111' },
      { programAddress: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' },
      { programAddress: '11111111111111111111111111111111' },
      { programAddress: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL' },
      { programAddress: JUPITER_PROGRAM },
      { programAddress: PROGRAM },
      { programAddress: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr' },
      { programAddress: ADDRESS },
    ] as never[];
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const at = async (err: unknown) => {
      const { rpc } = rpcAnswering(preflight(err));
      const r = await sendFirst(rpc, WIRE, { instructions: message, program: PROGRAM }, wait);
      if (r.sent) throw new Error('sent');
      return sendRefusal(r, false).detail;
    };
    expect(await at({ InstructionError: [5, { Custom: 6001 }] })).toBe('send-would-fail (jupiter 6001)');
    expect(await at({ InstructionError: [0, { Custom: 6400 }] })).toBe('send-would-fail (lighthouse 6400)');
    expect(await at({ InstructionError: [1, 'InvalidInstructionData'] })).toBe('send-would-fail (compute-budget InvalidInstructionData)');
    expect(await at({ InstructionError: [2, { Custom: 1 }] })).toBe('send-would-fail (token 1)');
    expect(await at({ InstructionError: [3, { Custom: 0 }] })).toBe('send-would-fail (system 0)');
    expect(await at({ InstructionError: [4, 'IllegalOwner'] })).toBe('send-would-fail (ata IllegalOwner)');
    expect(await at({ InstructionError: [5, 'ComputationalBudgetExceeded'] })).toBe('send-would-fail (jupiter ComputationalBudgetExceeded)');
    expect(await at({ InstructionError: [6, { Custom: 6003 }] })).toBe('send-would-fail (fade 6003)');
    expect(await at({ InstructionError: [7, 'InvalidInstructionData'] })).toBe('send-would-fail (memo InvalidInstructionData)');
    expect(await at({ InstructionError: [8, 'GenericError'] })).toBe('send-would-fail (other GenericError)');
    expect(await at({ InstructionError: [42, 'GenericError'] })).toBe('send-would-fail (other GenericError)');
    expect(await at('MaxLoadedAccountsDataSizeExceeded')).toBe('send-would-fail (tx-level MaxLoadedAccountsDataSizeExceeded)');
    expect(await at('AccountInUse')).toBe('send-would-fail (tx-level AccountInUse)');
    expect(await at({ InsufficientFundsForRent: { account_index: 0 } })).toBe('send-would-fail (tx-level InsufficientFundsForRent)');
  });

  it('writes the preflight’s last log lines to the console, programs by kind, no address, signature or URL', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const many = [...Array.from({ length: 20 }, (_, i) => `Program log: line ${i}`), ...LOGS];
    const { rpc } = rpcAnswering(preflight({ InstructionError: [2, { Custom: 6001 }] }, many));
    await sendFirst(rpc, WIRE, { instructions: [{ programAddress: LIGHTHOUSE_PROGRAM }, { programAddress: LIGHTHOUSE_PROGRAM }, { programAddress: JUPITER_PROGRAM }] as never[], program: PROGRAM }, wait);
    expect(warn).toHaveBeenCalledTimes(1);
    const text = String(warn.mock.calls[0]![0]);
    expect(text).toContain('(jupiter 6001)');
    expect(text).toContain('Program jupiter failed: custom program error: 0x1771');
    expect(text).toContain('Program lighthouse invoke [1]');
    expect(text).toContain('account <address> out <address> at <url>');
    expect(text).not.toContain(ADDRESS);
    expect(text).not.toContain(SIG);
    expect(text).not.toMatch(/https?:|secret|[1-9A-HJ-NP-Za-km-z]{32,}/);
    // the last lines only
    expect(text.split('\n').slice(1)).toHaveLength(LOG_TAIL_LINES);
    expect(text).not.toContain('line 13');
  });

  it('a `Program data:` or `Program return:` line keeps its prefix only: its base64 payload can encode an address', () => {
    const payload = Buffer.from(new Uint8Array(40).map((_, i) => i * 7 + 1)).toString('base64');
    const tail = logTail([`Program data: ${payload}`, `Program return: ${JUPITER_PROGRAM} ${payload}`, 'Program data: x y', `Program ${JUPITER_PROGRAM} consumed 1 of 2 compute units`], PROGRAM);
    expect(tail).toEqual(['Program data: <data>', 'Program return: <data>', 'Program data: <data>', 'Program jupiter consumed 1 of 2 compute units']);
    expect(tail.join('\n')).not.toContain(payload);
  });

  it('a -32602’s server message, cleaned: no URL, no address, no signature, kept short', async () => {
    expect(sanitized(`invalid transaction: account ${ADDRESS} in ${SIG} via https://rpc.example.invalid/x?key=1`)).toBe('invalid transaction: account <address> in <address> via <url>');
    expect(sanitized('x'.repeat(500)).length).toBeLessThanOrEqual(160);
    const { rpc } = rpcAnswering({ error: { code: -32602, message: `invalid transaction: ${ADDRESS} https://h.invalid` } });
    const r = await send(rpc);
    if (r.sent) throw new Error('sent');
    expect(sendRefusal(r, false).detail).toBe('send-invalid-transaction (invalid transaction: <address> <url>)');
  });
});

describe('a first send that forwarded nothing, as the screen shows it', () => {
  it('says nothing was sent, why, and keeps the code for "Details"', () => {
    const refusal = (r: Parameters<typeof sendRefusal>[0], solIn = false) => sendRefusal(r, solIn);
    expect(refusal({ sent: false, code: 'send-signature-invalid', fadeError: null, solShort: false })).toMatchObject({ userMessage: AUTHORITY_FAILED, kind: 'refused', detail: 'send-signature-invalid' });
    expect(refusal({ sent: false, code: 'send-would-fail', fadeError: null, solShort: true })).toMatchObject({ userMessage: NOT_ENOUGH_SOL, detail: 'send-would-fail' });
    expect(refusal({ sent: false, code: 'send-would-fail', fadeError: null, solShort: true }, true)).toMatchObject({ userMessage: NOT_ENOUGH_SOL_TO_SWAP });
    expect(refusal({ sent: false, code: 'send-would-fail', fadeError: FADE_ERROR__PAUSED, solShort: false })).toMatchObject({ userMessage: fadeRefusal(FADE_ERROR__PAUSED) });
    expect(refusal({ sent: false, code: 'send-blockhash-not-found', fadeError: null, solShort: false })).toMatchObject({ userMessage: SEND_EXPIRED, detail: 'send-blockhash-not-found' });
    expect(refusal({ sent: false, code: 'send-node-unhealthy', fadeError: null, solShort: false })).toMatchObject({ userMessage: OFFLINE, kind: 'refused', detail: 'send-node-unhealthy' });
    expect(refusal({ sent: false, code: 'send-signature-invalid', fadeError: null, solShort: false })).toMatchObject({ userMessage: AUTHORITY_FAILED, kind: 'refused', detail: 'send-signature-invalid' });
    expect(refusal({ sent: false, code: 'send-invalid-transaction', fadeError: null, solShort: false })).toMatchObject({ userMessage: WOULD_FAIL, kind: 'refused', detail: 'send-invalid-transaction' });
    for (const m of [AUTHORITY_FAILED, NOT_ENOUGH_SOL, NOT_ENOUGH_SOL_TO_SWAP, WOULD_FAIL, SEND_EXPIRED]) expect(m).toMatch(/nothing was sent/);
    expect(OFFLINE).toMatch(/Nothing has been sent/);
    // Fade's wording keeps "expire" to the builders' docs: the app says what it means
    for (const m of [AUTHORITY_FAILED, NOT_ENOUGH_SOL, NOT_ENOUGH_SOL_TO_SWAP, WOULD_FAIL, SEND_EXPIRED, OFFLINE]) expect(m).not.toMatch(/expir/i);
    expect(refusal({ sent: false, code: 'send-would-fail', fadeError: null, solShort: false })).toBeInstanceOf(SwapRefused);
  });

  it('Fade’s refusal and the wallet short of SOL keep their words whatever the failure’s place', () => {
    const at = (failure: NonNullable<Extract<Parameters<typeof sendRefusal>[0], { sent: false }>['failure']>, more: { fadeError?: number; solShort?: boolean } = {}) =>
      sendRefusal({ sent: false, code: 'send-would-fail', fadeError: more.fadeError ?? null, solShort: more.solShort ?? false, failure, moved: true }, false);
    expect(at({ at: 'lighthouse', index: 0, custom: 1, error: '1' }, { solShort: true })).toMatchObject({ userMessage: NOT_ENOUGH_SOL });
    expect(at({ at: 'fade', index: 4, custom: FADE_ERROR__PAUSED, error: String(FADE_ERROR__PAUSED) }, { fadeError: FADE_ERROR__PAUSED })).toMatchObject({ userMessage: fadeRefusal(FADE_ERROR__PAUSED) });
    expect(PRICE_MOVED_WHILE_APPROVING).toMatch(/nothing was sent/);
    expect(PRICE_MOVED_WHILE_APPROVING).toMatch(/swap again/);
  });
});

describe('the price moved while the wallet held the swap: Jupiter’s slippage check or a Lighthouse assertion, raised by that program itself', () => {
  afterEach(() => vi.restoreAllMocks());
  const WHIRLPOOL = 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc';
  /** Lighthouse first and at 3, as Phantom adds them, Jupiter at 2. */
  const message = [{ programAddress: LIGHTHOUSE_PROGRAM }, { programAddress: 'ComputeBudget111111111111111111111111111111' }, { programAddress: JUPITER_PROGRAM }, { programAddress: LIGHTHOUSE_PROGRAM }, { programAddress: PROGRAM }] as never[];
  const refusalOf = async (err: unknown, logs: string[]) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { rpc } = rpcAnswering(preflight(err, logs));
    const r = await sendFirst(rpc, WIRE, { instructions: message, program: PROGRAM }, wait);
    if (r.sent) throw new Error('sent');
    return sendRefusal(r, false);
  };
  const jupiterOwn = [`Program ${JUPITER_PROGRAM} invoke [1]`, 'Program log: AnchorError occurred. Error Code: SlippageToleranceExceeded. Error Number: 6001. Error Message: Slippage tolerance exceeded.', `Program ${JUPITER_PROGRAM} failed: custom program error: 0x1771`];
  const lighthouseOwn = [`Program ${LIGHTHOUSE_PROGRAM} invoke [1]`, 'Program log: Result: Failed', `Program ${LIGHTHOUSE_PROGRAM} failed: custom program error: 0x1771`];

  it('Jupiter’s own 6001, its own failure first in the logs: the price moved, the code behind "Details"', async () => {
    expect(await refusalOf({ InstructionError: [2, { Custom: 6001 }] }, jupiterOwn)).toMatchObject({ userMessage: PRICE_MOVED_WHILE_APPROVING, detail: 'send-would-fail (jupiter 6001)' });
  });

  it('a 6001 an AMM inside Jupiter’s route raised (its failure first, Jupiter’s after): the swap would fail, not the price', async () => {
    const inner = [
      `Program ${JUPITER_PROGRAM} invoke [1]`,
      `Program ${WHIRLPOOL} invoke [2]`,
      'Program log: AnchorError occurred. Error Code: InvalidTickArraySequence. Error Number: 6001. Error Message: Invalid tick array sequence provided.',
      `Program ${WHIRLPOOL} failed: custom program error: 0x1771`,
      `Program ${JUPITER_PROGRAM} failed: custom program error: 0x1771`,
    ];
    expect(await refusalOf({ InstructionError: [2, { Custom: 6001 }] }, inner)).toMatchObject({ userMessage: WOULD_FAIL, detail: 'send-would-fail (jupiter 6001)' });
    // no failure line at all (logs cut short or not given): not read as the price
    expect((await refusalOf({ InstructionError: [2, { Custom: 6001 }] }, [])).userMessage).toBe(WOULD_FAIL);
    // Jupiter's other codes, its budget, another program's 6001: not the price
    expect((await refusalOf({ InstructionError: [2, { Custom: 6002 }] }, [`Program ${JUPITER_PROGRAM} failed: custom program error: 0x1772`])).userMessage).toBe(WOULD_FAIL);
    expect((await refusalOf({ InstructionError: [2, 'ComputationalBudgetExceeded'] }, jupiterOwn)).userMessage).toBe(WOULD_FAIL);
    expect((await refusalOf({ InstructionError: [4, { Custom: 6001 }] }, [`Program ${PROGRAM} failed: custom program error: 0x1771`])).userMessage).not.toBe(PRICE_MOVED_WHILE_APPROVING);
  });

  it('Lighthouse’s own AssertionFailed (6001) at any of its instructions: the price moved', async () => {
    for (const index of [0, 3]) expect(await refusalOf({ InstructionError: [index, { Custom: 6001 }] }, lighthouseOwn)).toMatchObject({ userMessage: PRICE_MOVED_WHILE_APPROVING, detail: 'send-would-fail (lighthouse 6001)' });
  });

  it('any other failure at a Lighthouse instruction (compute exhausted, bad data, its other codes): the swap would fail, the code behind "Details" as it is', async () => {
    expect(await refusalOf({ InstructionError: [3, 'ComputationalBudgetExceeded'] }, [`Program ${LIGHTHOUSE_PROGRAM} invoke [1]`, `Program ${LIGHTHOUSE_PROGRAM} failed: exceeded CUs meter at BPF instruction`])).toMatchObject({
      userMessage: WOULD_FAIL,
      detail: 'send-would-fail (lighthouse ComputationalBudgetExceeded)',
    });
    expect((await refusalOf({ InstructionError: [3, 'ProgramFailedToComplete'] }, [])).userMessage).toBe(WOULD_FAIL);
    expect((await refusalOf({ InstructionError: [3, 'InvalidInstructionData'] }, [])).userMessage).toBe(WOULD_FAIL);
    expect((await refusalOf({ InstructionError: [3, 'InvalidAccountData'] }, [])).userMessage).toBe(WOULD_FAIL);
    // Lighthouse's InvalidInstructionData (6000), not an assertion
    expect((await refusalOf({ InstructionError: [3, { Custom: 6000 }] }, [`Program ${LIGHTHOUSE_PROGRAM} failed: custom program error: 0x1770`])).userMessage).toBe(WOULD_FAIL);
    // 6001 with no Lighthouse failure line first: not read as its assertion
    expect((await refusalOf({ InstructionError: [3, { Custom: 6001 }] }, [])).userMessage).toBe(WOULD_FAIL);
  });

  it('priceMoved, alone: the code, its program and the first failure line', () => {
    expect(priceMoved({ at: 'lighthouse', index: 0, custom: 6001, error: '6001' }, lighthouseOwn)).toBe(true);
    expect(priceMoved({ at: 'lighthouse', index: 0, custom: null, error: 'ComputationalBudgetExceeded' }, lighthouseOwn)).toBe(false);
    expect(priceMoved({ at: 'jupiter', index: 2, custom: 6001, error: '6001' }, lighthouseOwn)).toBe(false);
    expect(priceMoved({ at: 'other', index: 2, custom: 6001, error: '6001' }, jupiterOwn)).toBe(false);
    expect(priceMoved({ at: 'tx-level', index: null, custom: null, error: 'MaxLoadedAccountsDataSizeExceeded' }, [])).toBe(false);
  });
});

describe('codes below Fade’s own that have their words: the entry account already in use, USDC or the input short', () => {
  afterEach(() => vi.restoreAllMocks());
  const SYSTEM = '11111111111111111111111111111111';
  const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

  /** A swap under T as the live engine composes it, with Lighthouse first as Phantom adds it: its instructions, Fade's index and its entry account. */
  const message = async () => {
    const buyer = await generateKeyPairSigner();
    const T = await generateKeyPairSigner();
    const s = await authorityScenario('build-usdc-sol-authority-v1', buyer.address, T.address);
    const c = await compose(s.input);
    const instructions = [{ programAddress: LIGHTHOUSE_PROGRAM, accounts: [], data: new Uint8Array([11]) } as Instruction, ...c.instructions];
    const fade = instructions.findIndex((i) => isOpenEntry(i, PROGRAM));
    const token = instructions.findIndex((i) => i.programAddress === TOKEN);
    return { instructions, fade, token, entry: parseOpenEntry(instructions[fade]!).declared.entry, other: (await generateKeyPairSigner()).address };
  };
  const refused = async (m: Awaited<ReturnType<typeof message>>, err: unknown, logs: string[], solIn = false, usdcIn = false) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { rpc } = rpcAnswering(preflight(err, logs));
    const r = await sendFirst(rpc, WIRE, { instructions: m.instructions, program: PROGRAM }, wait);
    if (r.sent) throw new Error('sent');
    return { r, refusal: sendRefusal(r, solIn, usdcIn) };
  };

  it('the System program’s 0 creating Fade’s entry account inside Fade’s instruction: another swap took the nonce first', async () => {
    const m = await message();
    expect(m.fade).toBeGreaterThan(0);
    const inUse = [`Program ${PROGRAM} invoke [1]`, `Program ${SYSTEM} invoke [2]`, `Create Account: account Address { address: ${m.entry}, base: None } already in use`, `Program ${SYSTEM} failed: custom program error: 0x0`, `Program ${PROGRAM} failed: custom program error: 0x0`];
    const { r, refusal } = await refused(m, { InstructionError: [m.fade, { Custom: 0 }] }, inUse);
    expect(r).toMatchObject({ low: 'entry-in-use', fadeError: null, solShort: false });
    expect(refusal).toMatchObject({ userMessage: NONCE_MOVED, detail: 'send-would-fail (fade 0)' });
    // another account in use, the same code elsewhere, or no System log: not the nonce
    const otherAccount = inUse.map((l) => l.replace(m.entry, m.other));
    expect((await refused(m, { InstructionError: [m.fade, { Custom: 0 }] }, otherAccount)).refusal.userMessage).toBe(WOULD_FAIL);
    expect((await refused(m, { InstructionError: [m.fade, { Custom: 0 }] }, [])).refusal.userMessage).toBe(WOULD_FAIL);
    expect((await refused(m, { InstructionError: [m.token, { Custom: 0 }] }, inUse)).refusal.userMessage).toBe(WOULD_FAIL);
  });

  it('the token program’s 1 inside Fade’s instruction: the buyer’s USDC does not cover the entry', async () => {
    const m = await message();
    const short = [`Program ${PROGRAM} invoke [1]`, `Program ${TOKEN} invoke [2]`, 'Program log: Error: insufficient funds', `Program ${TOKEN} failed: custom program error: 0x1`, `Program ${PROGRAM} failed: custom program error: 0x1`];
    const { r, refusal } = await refused(m, { InstructionError: [m.fade, { Custom: 1 }] }, short);
    expect(r).toMatchObject({ low: 'usdc-short-at-fade', solShort: false });
    expect(refusal).toMatchObject({ userMessage: NOT_ENOUGH_USDC, detail: 'send-would-fail (fade 1)' });
    // the System program's 1 there is the wallet's SOL, as before
    const sol = [`Program ${SYSTEM} failed: custom program error: 0x1`];
    expect((await refused(m, { InstructionError: [m.fade, { Custom: 1 }] }, sol)).refusal.userMessage).toBe(NOT_ENOUGH_SOL);
  });

  it('the token program’s 1 at a token instruction of the message: the input short, in USDC’s or SOL’s words when it is one, else the swap would fail', async () => {
    const m = await message();
    expect(m.token).toBeGreaterThan(0);
    const short = [`Program ${TOKEN} invoke [1]`, 'Program log: Error: insufficient funds', `Program ${TOKEN} failed: custom program error: 0x1`];
    const err = { InstructionError: [m.token, { Custom: 1 }] };
    expect((await refused(m, err, short, false, true)).refusal).toMatchObject({ userMessage: NOT_ENOUGH_USDC, detail: 'send-would-fail (token 1)' });
    expect((await refused(m, err, short, true, false)).refusal).toMatchObject({ userMessage: NOT_ENOUGH_SOL_TO_SWAP });
    expect((await refused(m, err, short)).refusal).toMatchObject({ userMessage: WOULD_FAIL, detail: 'send-would-fail (token 1)' });
    // without the token program's own failure in the logs: not read as short
    expect((await refused(m, err, [], false, true)).refusal.userMessage).toBe(WOULD_FAIL);
  });
});
