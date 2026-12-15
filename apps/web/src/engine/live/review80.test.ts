// Review of PR #80 (Token-2022 phase 1): a route through a Token-2022 intermediate verifies once
// its mint is read and allowed, and only then; the probe's reference stays at least as tight for a
// scaled token whichever unit Jupiter prices it in; the SOL needed at the quote counts Token-2022
// account sizes; the buyer's accounts under both programs are derived once per owner and mint.
import { describe, expect, it } from 'vitest';
import { address, generateKeyPairSigner, type Address, type Instruction } from '@solana/kit';
import { ASSOCIATED_TOKEN_PROGRAM, compose, createAtaIdempotent } from '../compose';
import { probeReference, probeWithinReference, referenceAmount } from '../conversion';
import { findAta } from '../fade/state';
import { TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from '../token2022';
import { verifyComposed, type Expected } from '../verify';
import { bothAtas, closeAccount, fundPerAccount, harvestWithheld, token2022OpenedFor } from './jupiterCheck';
import { rentExempt } from './effects';
import { solNeededAtQuote } from './preflight';
import { MAINNET_RENT, RECORDED_MINTS, RECORDED_TOKEN_PROGRAMS, authorityScenario } from './testing';

const PYUSD = RECORDED_MINTS.PYUSD.mint;
const OPENAI = RECORDED_MINTS.OPENAI.mint;
const JUPITER = address('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4');

/**
 * USDC to PUMP (recorded), with T's account of an intermediate opened under Token-2022 before the
 * swap and closed to the buyer after it, as Jupiter's setup and the engine's plan would place them.
 */
const throughIntermediate = async (mint: Address, o: { harvest?: boolean } = {}) => {
  const buyer = (await generateKeyPairSigner()).address;
  const T = (await generateKeyPairSigner()).address;
  const s = await authorityScenario('m4t22/usdc-pump-50-ma40', buyer, T, { sweep: 1n, tokenPrograms: RECORDED_TOKEN_PROGRAMS });
  const c = await compose(s.input);
  const tAccount = await findAta(T, mint, TOKEN_2022_PROGRAM);
  const ixs: Instruction[] = [...c.instructions];
  ixs.splice(
    ixs.findIndex((i) => i.programAddress === JUPITER),
    0,
    createAtaIdempotent(T, tAccount, T, mint, TOKEN_2022_PROGRAM),
  );
  const firstClose = ixs.findIndex((i) => (i.programAddress === TOKEN_PROGRAM || i.programAddress === TOKEN_2022_PROGRAM) && i.data?.[0] === 9 && i.accounts?.[2]?.address === T);
  ixs.splice(firstClose, 0, ...(o.harvest ? [harvestWithheld(mint, [tAccount])] : []), closeAccount(tAccount, buyer, T, TOKEN_2022_PROGRAM));
  const expected = (programs: Expected['tokenPrograms']): Expected => ({
    ...s.expected,
    ataMints: [...(s.expected.ataMints ?? []), mint],
    tokenPrograms: programs,
    authority: { ...s.expected.authority!, closes: [...s.expected.authority!.closes, tAccount] },
  });
  return { verify: (e: Expected) => verifyComposed(buyer, ixs, e), expected, s, T };
};

describe('a route through a Token-2022 intermediate', () => {
  it('verifies when the intermediate’s mint was read and allowed (added to the swap’s programs)', async () => {
    // PYUSD carries a transfer fee setting (at 0): T's account of it is harvested before its close
    const w = await throughIntermediate(PYUSD, { harvest: true });
    const programs = new Map([...w.s.expected.tokenPrograms!, [PYUSD, RECORDED_TOKEN_PROGRAMS.get(PYUSD)!]]);
    expect(await w.verify(w.expected(programs))).toEqual({ ok: true });
  });

  it('is refused when the intermediate was not read, or a fee mint’s account is closed unharvested', async () => {
    const w = await throughIntermediate(PYUSD, { harvest: true });
    expect(await w.verify(w.expected(w.s.expected.tokenPrograms))).toMatchObject({ ok: false, reason: expect.stringMatching(/token program other than SPL Token|transfer fee/) });
    const all = (x: Awaited<ReturnType<typeof throughIntermediate>>) => x.expected(new Map([...x.s.expected.tokenPrograms!, ...RECORDED_TOKEN_PROGRAMS]));
    // OPENAI, a 1 % fee mint, as an intermediate: its account harvested, then closed; never closed with a fee withheld
    const fee = await throughIntermediate(OPENAI, { harvest: true });
    expect(await fee.verify(all(fee))).toEqual({ ok: true });
    const unharvested = await throughIntermediate(OPENAI);
    expect(await unharvested.verify(all(unharvested))).toEqual({ ok: false, reason: 'an account of the swap authority closed with fees withheld' });
  });

  it('names the mints a build opens for T under Token-2022, and only those', async () => {
    const T = (await generateKeyPairSigner()).address;
    const other = (await generateKeyPairSigner()).address;
    const setup = [
      createAtaIdempotent(T, await findAta(T, PYUSD, TOKEN_2022_PROGRAM), T, PYUSD, TOKEN_2022_PROGRAM),
      createAtaIdempotent(T, await findAta(T, RECORDED_MINTS.USDC.mint), T, RECORDED_MINTS.USDC.mint),
      createAtaIdempotent(other, await findAta(other, OPENAI, TOKEN_2022_PROGRAM), other, OPENAI, TOKEN_2022_PROGRAM),
      createAtaIdempotent(T, await findAta(T, PYUSD, TOKEN_2022_PROGRAM), T, PYUSD, TOKEN_2022_PROGRAM),
    ];
    expect(setup[0].programAddress).toBe(ASSOCIATED_TOKEN_PROGRAM);
    expect(token2022OpenedFor([{ setup }, { setup: [] }], T)).toEqual([PYUSD]);
  });
});

describe('the probe’s reference for a scaled token (UI multiplier other than 1)', () => {
  it('applies the USD price to the smaller of the UI and unscaled amounts', () => {
    expect(referenceAmount(150, 1.5)).toBe(100);
    expect(referenceAmount(80, 0.8)).toBe(80);
    expect(referenceAmount(10, 1)).toBe(10);
    expect(referenceAmount(10, Number.NaN)).toBe(10);
  });

  it('a probe valued per UI unit of a 1.486 multiplier, when Jupiter prices per unscaled unit, is refused', () => {
    // 100 raw-unit tokens shown as 148.6, priced 1 USD per unscaled unit: worth 100 USD
    const k = 1.486;
    const shown = 100 * k;
    const inflated = 148_000_000n; // a probe valuing it at 148 USD
    expect(probeWithinReference(inflated, probeReference(shown, 1, 0, null))).toBe(true); // the looser bound the review found
    expect(probeWithinReference(inflated, probeReference(referenceAmount(shown, k), 1, 0, null))).toBe(false);
    // an honest 100 USD probe passes either way
    expect(probeWithinReference(100_000_000n, probeReference(referenceAmount(shown, k), 1, 0, null))).toBe(true);
  });
});

describe('the SOL needed at the quote', () => {
  it('counts a Token-2022 side’s accounts at their size, and 165 bytes without sizes', () => {
    const base = { rent: MAINNET_RENT, crankLamports: 10_000n, hasRecord: true, networkFeeLamports: 5_000n };
    const legacy = solNeededAtQuote(base);
    expect(solNeededAtQuote({ ...base, sizes: { output: 165, authorityIn: 165, authorityOut: 165 } })).toBe(legacy);
    const pyusd = RECORDED_TOKEN_PROGRAMS.get(PYUSD)!.accountSize;
    expect(pyusd).toBe(187);
    const t22 = solNeededAtQuote({ ...base, sizes: { output: pyusd, authorityIn: 165, authorityOut: pyusd } });
    expect(t22 - legacy).toBe(rentExempt(pyusd, MAINNET_RENT) - rentExempt(165, MAINNET_RENT) + fundPerAccount(MAINNET_RENT, pyusd) - fundPerAccount(MAINNET_RENT));
    expect(t22).toBeGreaterThan(legacy);
  });
});

describe('the buyer’s accounts under both programs', () => {
  it('are derived once per owner and mint, as findAta derives them', async () => {
    const owner = (await generateKeyPairSigner()).address;
    const first = bothAtas(owner, PYUSD);
    expect(bothAtas(owner, PYUSD)).toBe(first);
    expect(await first).toEqual([await findAta(owner, PYUSD, TOKEN_PROGRAM), await findAta(owner, PYUSD, TOKEN_2022_PROGRAM)]);
  });
});
