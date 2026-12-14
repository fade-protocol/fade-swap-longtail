// Founder's decision of 7 December 2026 (docs/m4-measurements.md): a Jupiter build refused for
// listing more than 64 account entries in one instruction is a size refusal, so the engine asks
// again at its next `maxAccounts` (40, then 30), as it does for too many accounts or bytes; the
// 64-entry cap itself is not raised. Held to the M4 recordings that hit it.
import { describe, expect, it } from 'vitest';
import { address } from '@solana/kit';
import type { Prepared } from '../fade/prepare';
import { TOO_LARGE, routeRefusal } from '../states';
import { ApiError, ROUTE_TOO_LARGE, isRouteTooLarge, parseBuild } from './api';
import { MAX_ACCOUNTS_TRIES, ROUTE_TOO_LARGE_DETAIL, apiRefusal, prepareWithinLimits } from './engine';
import { FIT_ACCOUNTS, measure } from './m4';
import { recorded, workerBuild } from './testing';

/**
 * The engine's attempt on a recorded pair: the Worker's answer read by the browser's own parser
 * (which refuses an instruction over 64 entries for its size), then, when it passes, the recording
 * composed with the worst Fade entry and sized as the engine does (m4.ts).
 */
const recordedAttempt = (pair: string, asked: number[]) => async (maxAccounts: number) => {
  asked.push(maxAccounts);
  const name = `${pair}-ma${maxAccounts}`;
  const body = recorded(`m4/${name}`);
  const ask = { inputMint: address(body.inputMint), outputMint: address(body.outputMint), amount: BigInt(body.inAmount), slippageBps: body.slippageBps, maxAccounts, transactionVersion: 1 as const };
  parseBuild(workerBuild(body), ask);
  const row = await measure(name);
  const prepared = (row.fits ? { ok: true, name, accounts: row.final!.accounts, plan: {} } : { ok: false, refusal: 'verifier', detail: row.reason! }) as unknown as Prepared;
  return { prepared };
};

describe('a build over 64 account entries is retried at the next maxAccounts', () => {
  it.each([
    ['usdc-usdt-10', 68, 40],
    ['jlp-usdc-500', 72, 54],
  ])('%s USD: refused at 40 (%i entries), composed at 30 in %i accounts', async (pair, entries, accounts) => {
    expect(MAX_ACCOUNTS_TRIES).toEqual([40, 30]);
    expect((recorded(`m4/${pair}-ma40`).swapInstruction as { accounts: unknown[] }).accounts).toHaveLength(entries);
    const asked: number[] = [];
    const p = await prepareWithinLimits(MAX_ACCOUNTS_TRIES, recordedAttempt(pair, asked));
    expect(asked).toEqual([40, 30]);
    expect(p).toMatchObject({ ok: true, name: `${pair}-ma30`, accounts });
    expect(accounts).toBeLessThanOrEqual(FIT_ACCOUNTS);
  });

  it('on the last try it is refused as too large, in the words of a composition too large', async () => {
    const asked: number[] = [];
    const p = await prepareWithinLimits([40], recordedAttempt('usdc-usdt-10', asked));
    expect(asked).toEqual([40]);
    expect(p).toEqual({ ok: false, refusal: 'verifier', detail: ROUTE_TOO_LARGE_DETAIL });
    expect(routeRefusal(ROUTE_TOO_LARGE_DETAIL)).toBe(TOO_LARGE);
  });

  it('the Worker’s route_too_large (502) is the retry loop’s to read, not an outage', async () => {
    const worker = new ApiError(502, ROUTE_TOO_LARGE);
    expect(isRouteTooLarge(worker)).toBe(true);
    expect(apiRefusal(worker)).toBeNull();
    const asked: number[] = [];
    const p = await prepareWithinLimits([40, 30], async (m) => {
      asked.push(m);
      if (m === 40) throw worker;
      return { prepared: { ok: true, tag: 'p30', plan: {} } as unknown as Prepared };
    });
    expect(asked).toEqual([40, 30]);
    expect(p).toMatchObject({ ok: true, tag: 'p30' });
  });

  it('the parser refuses for size only an answer it passes otherwise: an oversized answer wrong in another way stays a bad answer', () => {
    const body = recorded('m4/usdc-usdt-10-ma40');
    const ask = { inputMint: address(body.inputMint), outputMint: address(body.outputMint), amount: BigInt(body.inAmount), slippageBps: body.slippageBps, maxAccounts: 40, transactionVersion: 1 as const };
    const caught = (b: unknown) => { try { parseBuild(b, ask); } catch (e) { return e; } return null; };
    // as recorded: a size refusal
    expect(isRouteTooLarge(caught(workerBuild(body)))).toBe(true);
    const swap = body.swapInstruction as { accounts: unknown[] };
    // with other instructions (an oversized one among them)
    const other = workerBuild(body);
    (other.build as Record<string, unknown>).otherInstructions = [{ ...swap }];
    const e1 = caught(other);
    expect(e1).toBeInstanceOf(ApiError);
    expect(isRouteTooLarge(e1)).toBe(false);
    expect((e1 as ApiError).code).toMatch(/^bad_answer: /);
    // with a lookup table in a v1 build
    const alt = workerBuild(body);
    (alt.build as Record<string, unknown>).addressesByLookupTableAddress = { [body.inputMint]: [] };
    expect(isRouteTooLarge(caught(alt))).toBe(false);
    // with an account further down the oversized list malformed
    const malformed = workerBuild(body);
    (malformed.build as Record<string, unknown>).swapInstruction = { ...swap, accounts: [...swap.accounts.slice(0, -1), { pubkey: 'nope', isSigner: false, isWritable: false }] };
    expect(isRouteTooLarge(caught(malformed))).toBe(false);
  });

  it('any other Worker refusal is not retried: it stays what it was', async () => {
    const other = new ApiError(502, 'upstream_answer_refused');
    expect(isRouteTooLarge(other)).toBe(false);
    expect(apiRefusal(other)).toMatchObject({ kind: 'offline' });
    const asked: number[] = [];
    await expect(
      prepareWithinLimits([40, 30], async (m) => {
        asked.push(m);
        throw other;
      }),
    ).rejects.toBe(other);
    expect(asked).toEqual([40]);
    // a bad answer of another kind from the parser neither
    expect(isRouteTooLarge(new ApiError(200, 'bad_answer: swapInstruction is too large'))).toBe(false);
  });
});
