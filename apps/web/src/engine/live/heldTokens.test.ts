// The token picker lists the tokens the wallet holds first (founder, 14 December 2026): the live
// engine finds them in one read of the wallet's SPL Token accounts (their mint and amount only),
// counts only its associated accounts (the ones a swap pays from), describes the tokens it never
// served in one Worker search of their mints, and leaves out what Jupiter flags or does not verify
// (priced or not: an airdrop's name and price are its minter's).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { address, getAddressEncoder, getBase64Decoder, type Address } from '@solana/kit';
import { findAta } from '../fade/state';
import { SOL_MINT } from '../jupiterTokens';
import { createJupiterEngine, heldShown } from './engine';
import { liveNetwork } from './network';
import { PROGRAM, USDC } from './testing';

const API = 'https://swap-api.example.invalid';
const net = liveNetwork({
  VITE_MAINNET_FADE_PROGRAM: PROGRAM,
  VITE_MAINNET_USDC_MINT: USDC,
  VITE_MAINNET_SHARE_ACCOUNT: 'A4pPqkjBTD65xVqhWjPUvuYswBTo7PD24rf6HhcagUe4',
  VITE_MAINNET_SWAP_API_URL: API,
  VITE_MAINNET_FADE_API_URL: 'https://api.example.invalid',
  VITE_MAINNET_RPC_URL: `${API}/rpc`,
})!;
const SPL_TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const BUYER = address('2Xa1Jjj35FvWuspDiJP2N4pomKfKMWeri9yxHciGq6nM');
const JUP = address('JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN');
const BONK = address('DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263');
const SPAM = address('Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB');
const AIRDROP = address('7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU');
const UNKNOWN = address('mSoLzYCxHdYgdzU16g5QSh3i5K3z3KxK7z9Hy7nG9xN');

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const apiToken = (id: string, symbol: string, o: Record<string, unknown> = {}) => ({ id, symbol, name: symbol, decimals: 6, usdPrice: 1, liquidity: 10_000_000, isVerified: true, isSus: false, tokenProgram: SPL_TOKEN, icon: `https://img.example.invalid/${symbol}.png`, tags: [], ...o });

/** A token account's first 72 bytes (its mint, its owner, its amount), as the 72-byte slice reads it. */
const slice = (mint: Address, amount: bigint) => {
  const b = new Uint8Array(72);
  b.set(getAddressEncoder().encode(mint), 0);
  b.set(getAddressEncoder().encode(BUYER), 32);
  new DataView(b.buffer).setBigUint64(64, amount, true);
  return getBase64Decoder().decode(b);
};

const stub = async (accounts: { mint: Address; amount: bigint; ata?: boolean }[], described: unknown[]) => {
  const rpc: unknown[] = [];
  const searches: string[] = [];
  const value = await Promise.all(
    accounts.map(async (a) => ({
      pubkey: a.ata === false ? 'BPFLoaderUpgradeab1e11111111111111111111111' : await findAta(BUYER, a.mint),
      account: { data: [slice(a.mint, a.amount), 'base64'], owner: SPL_TOKEN, lamports: 2_039_280, executable: false, rentEpoch: 0, space: 165 },
    })),
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      if (u.pathname === '/rpc') {
        const body = JSON.parse(String(init!.body)) as { id: string; method: string; params: unknown[] };
        rpc.push({ method: body.method, params: body.params });
        return json({ jsonrpc: '2.0', id: body.id, result: { context: { slot: 1 }, value } });
      }
      if (u.pathname === '/v1/tokens/search') {
        searches.push(u.searchParams.get('query')!);
        return json({ tokens: described });
      }
      throw new Error(`unexpected fetch ${u}`);
    }),
  );
  return { rpc, searches };
};

afterEach(() => vi.unstubAllGlobals());

describe('the tokens the wallet holds (live engine `heldTokens`)', () => {
  it('reads the SPL Token accounts once, mint and amount only, and describes the tokens never served in one search', async () => {
    const s = await stub(
      [
        { mint: JUP, amount: 12_500_000n },
        { mint: BONK, amount: 3_000_000n },
      ],
      [apiToken(JUP, 'JUP', { usdPrice: 0.5 }), apiToken(BONK, 'BONK')],
    );
    const e = createJupiterEngine(net);
    const h = await e.heldTokens!(BUYER);
    expect(s.rpc).toEqual([{ method: 'getTokenAccountsByOwner', params: [BUYER, { programId: SPL_TOKEN }, { encoding: 'base64', dataSlice: { offset: 0, length: 72 }, commitment: 'confirmed' }] }]);
    expect(s.searches).toEqual([[BONK, JUP].sort().join(',')]);
    expect(h.tokens.map((t) => t.symbol).sort()).toEqual(['BONK', 'JUP']);
    expect(h.balances).toEqual({ [JUP]: 12.5, [BONK]: 3 });
  });

  it('leaves out a zero balance, an account that is not the associated one, wrapped SOL, a flagged token, an unverified one, priced or not, and one Jupiter does not know', async () => {
    const s = await stub(
      [
        { mint: JUP, amount: 0n },
        { mint: BONK, amount: 5n, ata: false },
        { mint: address(SOL_MINT), amount: 1_000_000n },
        { mint: SPAM, amount: 1_000_000n },
        { mint: AIRDROP, amount: 1_000_000n },
        { mint: UNKNOWN, amount: 1_000_000n },
      ],
      [apiToken(SPAM, 'SCAM', { isSus: true }), apiToken(AIRDROP, 'FREE', { isVerified: false, usdPrice: null })],
    );
    const h = await createJupiterEngine(net).heldTokens!(BUYER);
    expect(s.searches).toEqual([[SPAM, AIRDROP, UNKNOWN].sort().join(',')]);
    expect(h.tokens).toEqual([]);
    expect(h.balances).toEqual({});
  });

  it('never lists an unverified token, even one priced high under a borrowed name (an airdrop’s lure)', async () => {
    await stub([{ mint: AIRDROP, amount: 2_000_000n }], [apiToken(AIRDROP, 'USDC', { name: 'Claim at usdc-drop.example', isVerified: false, usdPrice: 250 })]);
    const h = await createJupiterEngine(net).heldTokens!(BUYER);
    expect(h.tokens).toEqual([]);
    expect(h.balances).toEqual({});
  });

  it('asks the Worker nothing for a token it served already, and its failure leaves the tokens it knows', async () => {
    const s = await stub([{ mint: address(USDC), amount: 7_000_000n }], []);
    const h = await createJupiterEngine(net).heldTokens!(BUYER);
    expect(s.searches).toEqual([]);
    expect(h.balances).toEqual({ [USDC]: 7 });
  });

  it('shows a held token only when it is verified and not flagged', () => {
    const base = { mint: JUP, symbol: 'X', name: 'X', decimals: 6, displayDecimals: 2, logo: 'x.png', usdPrice: 1, liquidityUsd: null, verified: true, eligible: true };
    expect(heldShown(base)).toBe(base);
    expect(heldShown({ ...base, unsupported: 'flagged' })).toBeNull();
    expect(heldShown({ ...base, verified: false, usdPrice: null })).toBeNull();
    expect(heldShown({ ...base, verified: false })).toBeNull();
  });
});
