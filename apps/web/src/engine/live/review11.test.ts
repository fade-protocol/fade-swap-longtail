// Round 11 of the funds review (30 November 2026): the final transaction's size decides the
// maxAccounts retry, and the preflight always gets T's funding and closes.
import { describe, expect, it } from 'vitest';
import { generateKeyPairSigner, type Address } from '@solana/kit';
import { compose } from '../compose';
import type { Prepared } from '../fade/prepare';
import { authorityPreflightInput, finalAuthorityComposition, prepareWithinLimits } from './engine';
import { readJupiterSwap } from './jupiterCheck';
import { preflight, type PreflightInput, type PreflightRpc } from './preflight';
import { KNOWN_MINTS, MAINNET_RENT, RECORDED_AUTHORITY_BUILDS, USDC, authorityScenario, recorded } from './testing';

const okPrepared = (tag: string) => ({ ok: true, tag, plan: {} }) as unknown as Prepared;

describe('0: the retry looks at the final transaction, not only the probe', () => {
  it('a probe that fits whose final does not moves to the lower maxAccounts', async () => {
    const asked: number[] = [];
    const p = await prepareWithinLimits([40, 30], async (m) => {
      asked.push(m);
      return {
        prepared: okPrepared(`p${m}`),
        final: async () => (m === 40 ? { ok: false as const, detail: 'the transaction is 1,250 bytes, over its 1232 bytes' } : { ok: true as const }),
      };
    });
    expect(asked).toEqual([40, 30]);
    expect((p as unknown as { tag: string }).tag).toBe('p30');
  });

  it('on the last try, a final over the limit is refused with its reason, before any simulation', async () => {
    const p = await prepareWithinLimits([40, 30], async () => ({ prepared: okPrepared('p'), final: async () => ({ ok: false as const, detail: 'the transaction names 63 accounts, over 60' }) }));
    expect(p).toMatchObject({ ok: false, refusal: 'verifier', detail: expect.stringMatching(/63 accounts/) });
  });

  it('a refusal other than size is not retried', async () => {
    const asked: number[] = [];
    const p = await prepareWithinLimits([40, 30], async (m) => {
      asked.push(m);
      return { prepared: { ok: false, refusal: 'paused', detail: 'paused' } as Prepared };
    });
    expect(asked).toEqual([40]);
    expect(p).toMatchObject({ ok: false, refusal: 'paused' });
  });

  it('on the recorded builds, the final shape the loop checks is the probe plus T’s cleanup, a few dozen bytes', async () => {
    for (const name of RECORDED_AUTHORITY_BUILDS) {
      const buyer = (await generateKeyPairSigner()).address;
      const T = (await generateKeyPairSigner()).address;
      const s = await authorityScenario(name, buyer, T, { probe: true });
      const probe = await compose(s.input);
      const body = recorded(name);
      const options = {
        leg: s.input.leg as 'usdcIn' | 'usdcOut',
        buyer,
        authority: T,
        inputMint: body.inputMint as Address,
        outputMint: body.outputMint as Address,
        amountIn: BigInt(body.inAmount),
        shownMinOut: readJupiterSwap(new Uint8Array(s.build.swap.data!))!.minOut,
        usdcMint: USDC,
        knownMints: KNOWN_MINTS,
        rent: MAINNET_RENT,
      };
      const p = { input: s.input, plan: { odds: s.expected.odds } } as unknown as Parameters<typeof finalAuthorityComposition>[2];
      const final = await finalAuthorityComposition(s.build, options, p, { unitsConsumed: 1_400_000n, sweepLamports: 0n });
      // the shared USDC to JUP build is over the account limit with its cleanup: the loop's lower retry
      if (!final.ok) {
        expect(final.detail, name).toMatch(/accounts|bytes/);
        continue;
      }
      const extra = final.composed.wire.length - probe.wire.length;
      expect(extra, name).toBeGreaterThan(0);
      expect(extra, name).toBeLessThan(80);
    }
  });
});

describe('1: the preflight always gets T’s funding and closes', () => {
  it('the engine’s preflight input carries them, from the prepared plan', async () => {
    const buyer = (await generateKeyPairSigner()).address;
    const T = (await generateKeyPairSigner()).address;
    const s = await authorityScenario('build-usdc-sol-authority-v1', buyer, T, { probe: true });
    const c = await compose(s.input);
    const p = { ok: true, expected: s.expected, state: { buyerUsdc: s.buyerUsdc }, composed: c, plan: { cost: s.input.cost } } as unknown as Extract<Prepared, { ok: true }>;
    const input = authorityPreflightInput(p, { program: s.input.programAddress!, usdcMint: USDC, leg: 'usdcIn', inputMint: USDC, outputMint: recorded('build-usdc-sol-authority-v1').outputMint as Address, intermediates: [], amountIn: 1n, minOut: 1n });
    expect(input.authority).toBe(T);
    expect(input.authorityFund).toBe(s.side.authority!.fundLamports);
    expect(input.authorityCloses).toEqual(s.side.authority!.closes);
  });

  it('without them, a preflight under an authority is a type error and refused at run time', async () => {
    const base = { buyer: USDC, program: USDC, usdcMint: USDC, buyerUsdc: USDC, leg: 'usdcIn', inputMint: USDC, outputMint: USDC, intermediates: [], amountIn: 0n, minOut: 0n, cost: 0n } as const;
    // @ts-expect-error: T's funding and closes are required with an authority
    const missing: PreflightInput = { ...base, composed: {} as PreflightInput['composed'], authority: USDC };
    void missing;
    const rpc = {
      getMultipleAccounts: () => ({ send: async () => ({ context: { slot: 1n }, value: [] }) }),
      simulateTransaction: () => ({ send: async () => ({ context: { slot: 1n }, value: { err: null, unitsConsumed: 1n, logs: [], accounts: [] } }) }),
    } as unknown as PreflightRpc;
    const s = await authorityScenario('build-usdc-sol-authority-v1', (await generateKeyPairSigner()).address, (await generateKeyPairSigner()).address, { probe: true });
    const c = await compose(s.input);
    const r = await preflight(rpc, { ...base, composed: c, authority: USDC } as unknown as PreflightInput);
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/funding or closes are not known/) });
  });
});
