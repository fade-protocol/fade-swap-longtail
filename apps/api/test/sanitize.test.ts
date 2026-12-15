import { describe, expect, it } from 'vitest';
import { base58Decode } from '../src/encode';
import * as clean from '../src/sanitize';
import { SOL, TAKER, USDC, clone, fixtures } from './helpers';

const askedQuote = { inputMint: USDC, outputMint: SOL, amount: 100_000_000n, slippageBps: 50 };
const askedBuild = { ...askedQuote, taker: TAKER, transactionVersion: 1 as const };
const buildBody = () => clone(fixtures.buildUsdcSol.body) as Record<string, any>;

describe('recorded answers', () => {
  it('reshape tokens to the named fields', () => {
    const t = clean.tokens(fixtures.tokensSearch.body);
    expect(t.map((x) => x.symbol).sort()).toEqual(['SOL', 'USDC']);
    const usdc = t.find((x) => x.id === USDC)!;
    expect(usdc).toMatchObject({ decimals: 6, isVerified: true, tokenProgram: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', isSus: false });
    expect(Object.keys(usdc)).not.toContain('twitter');
  });

  it('pass Jupiter’s audit for display only: an authority flag Jupiter leaves out is false, a token with no audit unknown', () => {
    const t = clean.tokens(fixtures.tokensSearch.body);
    // Jupiter sets the two flags only when true: its USDC (both authorities kept by Circle) carries neither
    expect(t.find((x) => x.id === USDC)).toMatchObject({ mintAuthorityDisabled: false, freezeAuthorityDisabled: false, holderCount: expect.any(Number) });
    expect(t.find((x) => x.id === USDC)!.topHoldersPct).toBeCloseTo(24.1, 1);
    expect(t.find((x) => x.id === SOL)).toMatchObject({ mintAuthorityDisabled: true, freezeAuthorityDisabled: true });
    const [bare] = clean.tokens([{ id: USDC, symbol: 'X', decimals: 6, holderCount: -3, audit: { topHoldersPercentage: 140 } }]);
    expect(bare).toMatchObject({ mintAuthorityDisabled: false, freezeAuthorityDisabled: false, topHoldersPct: null, holderCount: null });
    // an audit that says nothing of holders or authorities leaves them unknown, not said to be kept
    const [susOnly] = clean.tokens([{ id: USDC, symbol: 'X', decimals: 6, audit: { isSus: true } }]);
    expect(susOnly).toMatchObject({ mintAuthorityDisabled: null, freezeAuthorityDisabled: null, isSus: true });
    const [oneFlag] = clean.tokens([{ id: USDC, symbol: 'X', decimals: 6, audit: { mintAuthorityDisabled: true } }]);
    expect(oneFlag).toMatchObject({ mintAuthorityDisabled: true, freezeAuthorityDisabled: false });
    const [none] = clean.tokens([{ id: USDC, symbol: 'X', decimals: 6 }]);
    expect(none).toMatchObject({ mintAuthorityDisabled: null, freezeAuthorityDisabled: null, topHoldersPct: null, holderCount: null, isSus: false });
  });

  it('keep only the prices asked for', () => {
    const p = clean.prices(fixtures.price.body, [USDC]);
    expect(Object.keys(p)).toEqual([USDC]);
    expect(p[USDC]!.usdPrice).toBeGreaterThan(0.9);
  });

  it('reshape a quote and drop what the app does not use', () => {
    const q = clean.quote(fixtures.quoteUsdcSol.body, askedQuote);
    expect(q).toMatchObject({ inAmount: '100000000', slippageBps: 50, routePlan: [{ label: 'Phoenix', bps: 10_000 }] });
    expect(Object.keys(q)).not.toContain('mostReliableAmmsQuoteReport');
  });

  it('pass both v1 builds, USDC in and USDC out (wSOL wrap through System)', () => {
    const a = clean.build(fixtures.buildUsdcSol.body, askedBuild);
    expect(a.swapInstruction.programId).toBe(clean.JUPITER_PROGRAM);
    expect(base58Decode(a.blockhash)!.length).toBe(32);
    expect(a.addressesByLookupTableAddress).toEqual({});
    const b = clean.build(fixtures.buildSolUsdc.body, { ...askedBuild, inputMint: SOL, outputMint: USDC, amount: 500_000_000n });
    expect(b.setupInstructions.map((i) => i.programId)).toContain('11111111111111111111111111111111');
  });
});

describe('a compromised or wrong Jupiter answer is refused', () => {
  const refused = (body: unknown, asked: Parameters<typeof clean.build>[1] = askedBuild) => expect(() => clean.build(body, asked)).toThrow(clean.UpstreamRefused);

  it('an instruction of a program outside the allowlist', () => {
    const b = buildBody();
    b.setupInstructions.push({ ...b.setupInstructions[0], programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr' });
    refused(b);
    const c = buildBody();
    c.otherInstructions = [{ programId: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin', accounts: [], data: '' }];
    refused(c);
  });

  it('a swap instruction that is not Jupiter’s', () => {
    const b = buildBody();
    b.swapInstruction.programId = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
    refused(b);
  });

  it('a signer other than the taker', () => {
    const b = buildBody();
    b.swapInstruction.accounts[1] = { pubkey: SOL, isSigner: true, isWritable: true };
    refused(b);
  });

  it('a tip, a platform fee, lookup tables in v1, another version', () => {
    const tip = buildBody();
    tip.tipInstruction = tip.cleanupInstruction;
    refused(tip);
    const fee = buildBody();
    fee.platformFee = { amount: '1', feeBps: 100 };
    refused(fee);
    const alt = buildBody();
    alt.addressesByLookupTableAddress = { [SOL]: [USDC] };
    refused(alt);
    refused(buildBody(), { ...askedBuild, transactionVersion: 0 });
  });

  it('an answer for another swap', () => {
    refused(buildBody(), { ...askedBuild, amount: 100_000_001n });
    refused(buildBody(), { ...askedBuild, slippageBps: 100 });
    refused(buildBody(), { ...askedBuild, inputMint: SOL, outputMint: USDC });
    const b = buildBody();
    b.otherAmountThreshold = (BigInt(b.outAmount) + 1n).toString();
    refused(b);
    const exactOut = buildBody();
    exactOut.swapMode = 'ExactOut';
    refused(exactOut);
  });

  it('an instruction listing more than 64 account entries is refused for its size, so the browser asks lower', () => {
    const b = buildBody();
    const extra = b.swapInstruction.accounts[0];
    b.swapInstruction.accounts = Array.from({ length: 65 }, () => ({ ...extra, isSigner: false }));
    expect(() => clean.build(b, askedBuild)).toThrow(clean.UpstreamTooLarge);
    // at 64 entries (repeats included) the cap still passes
    const at = buildBody();
    at.swapInstruction.accounts = Array.from({ length: 64 }, () => ({ ...extra, isSigner: false }));
    expect(() => clean.build(at, askedBuild)).not.toThrow();
    // a refusal for anything else is not a size refusal
    const other = buildBody();
    other.swapInstruction.programId = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
    expect(() => clean.build(other, askedBuild)).toThrow(clean.UpstreamRefused);
    expect(() => clean.build(other, askedBuild)).not.toThrow(clean.UpstreamTooLarge);
  });

  it('an answer over 64 account entries that is also wrong otherwise is refused as wrong, never as too large', () => {
    const extra = buildBody().swapInstruction.accounts[0];
    const over = () => Array.from({ length: 65 }, () => ({ ...extra, isSigner: false }));
    const notTooLarge = (b: Record<string, any>) => {
      expect(() => clean.build(b, askedBuild)).toThrow(clean.UpstreamRefused);
      expect(() => clean.build(b, askedBuild)).not.toThrow(clean.UpstreamTooLarge);
    };
    // no blockhash
    const noHash = buildBody();
    noHash.swapInstruction.accounts = over();
    delete noHash.blockhashWithMetadata;
    notTooLarge(noHash);
    // a swap instruction of another (allowed) program
    const notJup = buildBody();
    notJup.swapInstruction.accounts = over();
    notJup.swapInstruction.programId = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
    notTooLarge(notJup);
    // an instruction after the oversized one names a program outside the allowlist
    const later = buildBody();
    later.swapInstruction.accounts = over();
    later.cleanupInstruction = { programId: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin', accounts: [], data: '' };
    notTooLarge(later);
    // the oversized instruction itself asks a foreign signature further down its list
    const signer = buildBody();
    signer.swapInstruction.accounts = over();
    signer.swapInstruction.accounts[64] = { pubkey: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin', isSigner: true, isWritable: false };
    notTooLarge(signer);
  });

  it('malformed data, blockhash or accounts', () => {
    const data = buildBody();
    data.swapInstruction.data = 'not base64!';
    refused(data);
    const bh = buildBody();
    bh.blockhashWithMetadata.blockhash = bh.blockhashWithMetadata.blockhash.slice(1);
    refused(bh);
    const acc = buildBody();
    acc.swapInstruction.accounts[0].pubkey = 'nope';
    refused(acc);
    refused('[]');
  });
});
