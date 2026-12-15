// The live engine and Token-2022 (docs/architecture.md §5 "Token-2022"): a token Jupiter lists under
// Token-2022 (or under no program) has its mint read on chain at the quote, refused there by the
// policy with its reason, its UI multiplier applied to the amounts shown; the swap reads it again,
// whatever the quote read, and builds under the program the chain gives. A legacy pair reads nothing more.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { address, generateKeyPairSigner, getAddressEncoder, type Address } from '@solana/kit';
import { SwapRefused } from '../fade/results';
import { SWAPS_UNAVAILABLE, SWAP_PAUSED, TOKEN_FEE_CHANGED, tokenFeeTakesAll, tokenFeeTooHigh } from '../states';
import { findAta } from '../fade/state';
import { TOKEN_2022_PROGRAM, TOKEN_PROGRAM, grossFor, netOf, parseMint, scheduledFeeKey, transferFeeFixed, type TokenPrograms } from '../token2022';
import type { Quote, Token } from '../types';
import { createJupiterEngine, feeKey, heldRawOf } from './engine';
import { liveNetwork } from './network';
import { PROGRAM, RECORDED_CLOCK_DATA, RECORDED_EPOCH, RECORDED_MINT_DATA, RECORDED_MINTS, USDC } from './testing';

const CLOCK = 'SysvarC1ock11111111111111111111111111111111';
const clockAccount = { owner: 'Sysvar1111111111111111111111111111111111111', data: RECORDED_CLOCK_DATA };

const PAST_MINT_READ = 'past the mint read';
const seen: { tokenPrograms?: TokenPrograms; outputMint?: Address }[] = [];

vi.mock('../fade/state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../fade/state')>()),
  readQuoteState: async (_rpc: unknown, _program: unknown, owner: string | null) => ({ at: Date.now(), owner, limits: {}, closed: false, extra: [null] }),
}));
vi.mock('./jupiterCheck', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./jupiterCheck')>()),
  authoritySide: async (_build: unknown, o: { tokenPrograms?: TokenPrograms; outputMint: Address }) => {
    seen.push({ tokenPrograms: o.tokenPrograms, outputMint: o.outputMint });
    throw new Error(PAST_MINT_READ);
  },
}));

const API = 'https://swap-api.example.invalid';
const net = liveNetwork({
  VITE_MAINNET_FADE_PROGRAM: PROGRAM,
  VITE_MAINNET_USDC_MINT: USDC,
  VITE_MAINNET_SHARE_ACCOUNT: 'A4pPqkjBTD65xVqhWjPUvuYswBTo7PD24rf6HhcagUe4',
  VITE_MAINNET_SWAP_API_URL: API,
  VITE_MAINNET_FADE_API_URL: 'https://api.example.invalid',
  VITE_MAINNET_RPC_URL: `${API}/rpc`,
})!;

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const token = (mint: string, symbol: string, decimals: number, tokenProgram?: string | null): Token => ({
  mint,
  symbol,
  name: symbol,
  decimals,
  displayDecimals: 2,
  logo: null,
  usdPrice: 1,
  liquidityUsd: null,
  verified: true,
  eligible: true,
  ...(tokenProgram !== undefined ? { tokenProgram } : {}),
});
const usdc = token(USDC, 'USDC', 6);

/** The recorded mint account of `symbol`, changed by `edit`: what the fake RPC answers for it. */
const mintAccount = (symbol: string, edit: (d: Uint8Array) => void = () => {}) => {
  const [m, a] = Object.entries(RECORDED_MINT_DATA).find(([, x]) => x.symbol === symbol)!;
  const data = Uint8Array.from(a.data);
  edit(data);
  return { mint: m, owner: a.owner, data };
};
/** The offset of `type`'s value in a recorded Token-2022 mint. */
const valueAt = (data: Uint8Array, type: number) => {
  const v = new DataView(data.buffer);
  for (let at = 166; at + 4 <= data.length; ) {
    const t = v.getUint16(at, true);
    const l = v.getUint16(at + 2, true);
    if (t === type) return at + 4;
    at += 4 + l;
  }
  throw new Error('no such extension');
};

/**
 * The Worker and the RPC proxy: quotes of `outAmount` raw units, builds (whose destination is
 * recorded), and getMultipleAccounts answering the mint accounts of `mints` (each read counted).
 */
const world = (o: { outAmount: string; mints: () => Record<string, { owner: string; data: Uint8Array }> }) => {
  const reads: string[][] = [];
  const builds: URL[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      if (u.pathname === '/rpc') {
        const body = JSON.parse(String(init?.body)) as { id: number; method: string; params: [string[]] };
        if (body.method !== 'getMultipleAccounts') throw new Error(`unexpected RPC ${body.method}`);
        reads.push(body.params[0]);
        const accounts: Record<string, { owner: string; data: Uint8Array }> = { [CLOCK]: clockAccount, ...o.mints() };
        return json({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            context: { slot: 1 },
            value: body.params[0].map((a) => {
              const m = accounts[a];
              return m ? { data: [btoa(String.fromCharCode(...m.data)), 'base64'], owner: m.owner, lamports: 1_461_600, executable: false, rentEpoch: 0, space: m.data.length } : null;
            }),
          },
        });
      }
      if (u.pathname === '/v1/quote') {
        const quote = {
          inputMint: u.searchParams.get('inputMint'),
          outputMint: u.searchParams.get('outputMint'),
          inAmount: u.searchParams.get('amount'),
          outAmount: o.outAmount,
          otherAmountThreshold: o.outAmount,
          slippageBps: 50,
          priceImpactPct: '0.0001',
          routePlan: [],
        };
        return json({ paused: false, quote, signToken: 't', signTokenStage: u.searchParams.has('taker') ? 'build' : 'quote', signTokenExpiresAt: 9_999_999_999 });
      }
      if (u.pathname === '/v1/build') {
        builds.push(u);
        throw new Error('no build in this test');
      }
      throw new Error(`unexpected fetch ${u}`);
    }),
  );
  return { reads, builds };
};

afterEach(() => {
  vi.unstubAllGlobals();
  seen.length = 0;
});

const quoteOf = async (receive: Token, accounts: Record<string, { owner: string; data: Uint8Array }>, outAmount = '1000000') => {
  const w = world({ outAmount, mints: () => accounts });
  const e = createJupiterEngine(net);
  const owner = (await generateKeyPairSigner()).address;
  const q = await e.quote(usdc, receive, 10, owner).catch((err: unknown) => err);
  return { w, e, owner, q };
};

describe('the quote reads a Token-2022 mint on chain', () => {
  it('a legacy pair reads no mint', async () => {
    const { w, q } = await quoteOf(token('JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', 'JUP', 6, TOKEN_PROGRAM), {});
    expect(q).toMatchObject({ outAmount: 1 });
    expect(w.reads).toEqual([]);
  });

  it('PUMP, its hook unset: quoted, after one read of its mint', async () => {
    const pump = mintAccount('PUMP');
    const { w, q } = await quoteOf(token(pump.mint, 'PUMP', 6, TOKEN_2022_PROGRAM), { [pump.mint]: pump });
    expect(q).toMatchObject({ outAmount: 1, minOut: expect.any(Number) });
    // with the Clock, in the same call: the epoch decides which transfer fee is in force
    expect(w.reads).toEqual([[pump.mint, CLOCK]]);
  });

  it('a token Jupiter lists under no program is read too, and quoted when its mint is a legacy one', async () => {
    const usdcAccount = mintAccount('USDC');
    const other = { ...usdcAccount, mint: 'So11111111111111111111111111111111111111112' };
    const { w, q } = await quoteOf(token(other.mint, 'X', 6, null), { [other.mint]: other });
    expect(q).toMatchObject({ outAmount: 1 });
    expect(w.reads).toEqual([[other.mint, CLOCK]]);
  });

  it('refuses with the policy’s reason, on the side it is on: a hook set, a pause, not a mint', async () => {
    const hooked = mintAccount('PUMP', (d) => d.set(getAddressEncoder().encode(address('HooKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKK')), valueAt(d, 14) + 32));
    const paused = mintAccount('SPCX', (d) => (d[valueAt(d, 26) + 32] = 1));
    const cases: [ReturnType<typeof mintAccount> | { mint: string; owner: string; data: Uint8Array }, string][] = [
      [hooked, 'transferHook'],
      [paused, 'paused'],
    ];
    for (const [m, reason] of cases) {
      const { q } = await quoteOf(token(m.mint, 'X', 6, TOKEN_2022_PROGRAM), { [m.mint]: m });
      expect(q).toBeInstanceOf(SwapRefused);
      expect((q as SwapRefused).why).toMatchObject({ kind: 'unsupported', side: 'receive', reason });
    }
    // an account that is no mint (or none at all)
    const { q } = await quoteOf(token(RECORDED_MINTS.PUMP.mint, 'X', 6, TOKEN_2022_PROGRAM), {});
    expect((q as SwapRefused).why).toMatchObject({ kind: 'unsupported', reason: 'unknownExtension' });
  });

  it('a fee above 5 % is quoted, not refused (founders, 15 December 2026): its rate, and the one its issuer scheduled', async () => {
    // OPENAI with its fee in force raised to 6 %
    const high = mintAccount('OPENAI', (d) => new DataView(d.buffer).setUint16(valueAt(d, 1) + 106, 600, true));
    const { q } = await quoteOf(token(high.mint, 'OPENAI', 9, TOKEN_2022_PROGRAM), { [high.mint]: high });
    expect(q).not.toBeInstanceOf(Error);
    expect((q as Quote).transferFee?.receive).toMatchObject({ bps: 600 });
    expect((q as Quote).transferFee?.receive).not.toHaveProperty('nextBps');
    // 1 % in force, 12 % scheduled two epochs ahead: quoted at 1 %, the 12 % said
    const ahead = mintAccount('OPENAI', (d) => {
      const v = new DataView(d.buffer);
      const at = valueAt(d, 1);
      v.setBigUint64(at + 72, 0n, true);
      v.setUint16(at + 88, 100, true);
      v.setBigUint64(at + 90, RECORDED_EPOCH + 2n, true);
      v.setUint16(at + 106, 1_200, true);
    });
    const later = await quoteOf(token(ahead.mint, 'OPENAI', 9, TOKEN_2022_PROGRAM), { [ahead.mint]: ahead });
    expect((later.q as Quote).transferFee?.receive).toMatchObject({ bps: 100, nextBps: 1_200 });
  });

  it('says a side whose issuer holds a permanent delegate (PYUSD), and none for a legacy pair', async () => {
    const pyusd = mintAccount('PYUSD');
    const { q } = await quoteOf(token(pyusd.mint, 'PYUSD', 6, TOKEN_2022_PROGRAM), { [pyusd.mint]: pyusd });
    expect((q as Quote).permanentDelegate).toEqual({ pay: false, receive: true });
    const pump = mintAccount('PUMP');
    const plain = await quoteOf(token(pump.mint, 'PUMP', 6, TOKEN_2022_PROGRAM), { [pump.mint]: pump });
    expect(plain.q).not.toHaveProperty('permanentDelegate');
  });

  it('refuses, with its reason, an amount whose move with a fee near 100 % passes what one instruction carries', async () => {
    const steep = mintAccount('OPENAI', (d) => new DataView(d.buffer).setUint16(valueAt(d, 1) + 106, 9_999, true));
    world({ outAmount: '1000000', mints: () => ({ [steep.mint]: steep }) });
    const e = createJupiterEngine(net);
    const t = token(steep.mint, 'OPENAI', 9, TOKEN_2022_PROGRAM);
    const big = await e.quote(t, usdc, 1e9, null).catch((err: unknown) => err);
    expect(big).toBeInstanceOf(SwapRefused);
    expect((big as SwapRefused).userMessage).toBe(tokenFeeTooHigh('OPENAI'));
    const small = await e.quote(t, usdc, 1, null).catch((err: unknown) => err);
    expect(small).not.toBeInstanceOf(Error);
    expect((small as Quote).transferFee?.pay).toMatchObject({ bps: 9_999 });
  });

  it('applies a scaled UI amount’s multiplier to the amounts shown, never to the raw amount asked', async () => {
    // SPCX with its multiplier set to 1.5 (now and after)
    const spcx = mintAccount('SPCX', (d) => {
      const at = valueAt(d, 25);
      new DataView(d.buffer).setFloat64(at + 32, 1.5, true);
      new DataView(d.buffer).setFloat64(at + 48, 1.5, true);
    });
    const decimals = RECORDED_MINTS.SPCX.decimals;
    const raw = 10n ** BigInt(decimals);
    const { q } = await quoteOf(token(spcx.mint, 'SPCX', decimals, TOKEN_2022_PROGRAM), { [spcx.mint]: spcx }, String(raw));
    expect(q).toMatchObject({ outAmount: 1.5 });
    expect((q as { minOut: number }).minOut).toBeCloseTo(1.5 * 0.999, 6);
  });

  it('keeps a mint read for quotes MINT_TTL_MS: a second quote reads nothing', async () => {
    const pump = mintAccount('PUMP');
    const w = world({ outAmount: '1000000', mints: () => ({ [pump.mint]: pump }) });
    const e = createJupiterEngine(net);
    const t = token(pump.mint, 'PUMP', 6, TOKEN_2022_PROGRAM);
    await e.quote(usdc, t, 10, null);
    await e.quote(usdc, t, 11, null);
    expect(w.reads.length).toBe(1);
  });
});

describe('the swap reads the mint again and builds under its program', () => {
  const swapWith = (e: ReturnType<typeof createJupiterEngine>, owner: string, q: unknown) =>
    e
      .swap({ owner, quote: q, shape: 'x26', defaultShape: 'x26', defaultSource: 'compiled', signMessage: async () => {}, signTransaction: async (w: Uint8Array) => w, versions: [1] } as never, () => {})
      .then(
        () => 'sent',
        (err: unknown) => err,
      );

  it('passes the chain’s program to the side and asks Jupiter for the buyer’s Token-2022 account', async () => {
    const pump = mintAccount('PUMP');
    let accounts: Record<string, { owner: string; data: Uint8Array }> = { [pump.mint]: pump };
    const w = world({ outAmount: '1000000', mints: () => accounts });
    const e = createJupiterEngine(net);
    const owner = (await generateKeyPairSigner()).address;
    const q = await e.quote(usdc, token(pump.mint, 'PUMP', 6, TOKEN_2022_PROGRAM), 10, owner);
    // the build fails in this test once asked: the request it carried is what is checked
    accounts = { [pump.mint]: pump };
    const out = await swapWith(e, owner, q);
    expect(w.reads.length).toBe(2);
    expect(String((out as Error).message ?? out)).not.toBe('sent');
    const dest = w.builds[0]?.searchParams.get('destinationTokenAccount');
    expect(dest).toBe(await findAta(address(owner), address(pump.mint), TOKEN_2022_PROGRAM));
  });

  it('refuses a mint paused since the quote, before any build', async () => {
    const pump = mintAccount('SPCX');
    let accounts: Record<string, { owner: string; data: Uint8Array }> = { [pump.mint]: pump };
    const w = world({ outAmount: '1000000', mints: () => accounts });
    const e = createJupiterEngine(net);
    const owner = (await generateKeyPairSigner()).address;
    const q = await e.quote(usdc, token(pump.mint, 'SPCX', RECORDED_MINTS.SPCX.decimals, TOKEN_2022_PROGRAM), 10, owner);
    accounts = { [pump.mint]: mintAccount('SPCX', (d) => (d[valueAt(d, 26) + 32] = 1)) };
    const out = await swapWith(e, owner, q);
    expect(out).toBeInstanceOf(SwapRefused);
    expect((out as SwapRefused).why).toMatchObject({ kind: 'unsupported', reason: 'paused' });
    expect(w.builds).toEqual([]);
  });
});

describe('review of PR #80: the kill switch, balances and MAX with a Token-2022 side', () => {
  /** A scaled SPCX (multiplier 1.5 now and after), the Worker serving it with no summary. */
  const scaled = () =>
    mintAccount('SPCX', (d) => {
      const at = valueAt(d, 25);
      new DataView(d.buffer).setFloat64(at + 32, 1.5, true);
      new DataView(d.buffer).setFloat64(at + 48, 1.5, true);
    });

  it('a mint read that fails waits for the Worker: a paused swap shows paused, not the RPC error', async () => {
    const pump = mintAccount('PUMP');
    for (const paused of [true, false]) {
      const asked: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string | URL) => {
          const u = new URL(String(url));
          if (u.pathname === '/rpc') return new Response('down', { status: 503 });
          if (u.pathname === '/v1/quote') {
            asked.push(u.searchParams.get('amount')!);
            if (paused) return json({ paused: true });
            return new Response(JSON.stringify({ error: 'no_route' }), { status: 400, headers: { 'content-type': 'application/json' } });
          }
          throw new Error(`unexpected fetch ${u}`);
        }),
      );
      const e = createJupiterEngine(net);
      const q = await e.quote(usdc, token(pump.mint, 'PUMP', 6, TOKEN_2022_PROGRAM), 10, null).catch((err: unknown) => err);
      expect(asked).toEqual(['10000000']);
      // the Worker's kill switch, in its words; otherwise the RPC's own refusal (its proxy switched off)
      expect(q).toBeInstanceOf(SwapRefused);
      expect((q as SwapRefused).userMessage).toBe(paused ? SWAP_PAUSED : SWAPS_UNAVAILABLE);
      vi.unstubAllGlobals();
    }
  });

  it('a balance is scaled by the multiplier read on chain with it, not the Worker’s, and MAX asks the raw holding exactly', async () => {
    const spcx = scaled();
    const decimals = RECORDED_MINTS.SPCX.decimals;
    const raw = 3n * 10n ** BigInt(decimals) + 7n;
    const owner = (await generateKeyPairSigner()).address;
    const ata = await findAta(address(owner), address(spcx.mint), TOKEN_2022_PROGRAM);
    // his Token-2022 account: base, type byte 2, ImmutableOwner, the hook flag, the pause marker
    const held = new Uint8Array(165 + 1 + 4 + 5 + 4);
    held.set(getAddressEncoder().encode(address(spcx.mint)), 0);
    held.set(getAddressEncoder().encode(address(owner)), 32);
    new DataView(held.buffer).setBigUint64(64, raw, true);
    held[108] = 1;
    held[165] = 2;
    const reads: string[][] = [];
    const asked: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const u = new URL(String(url));
        if (u.pathname === '/rpc') {
          const body = JSON.parse(String(init?.body)) as { id: number; params: [string[]] };
          reads.push(body.params[0]);
          const accounts: Record<string, { owner: string; data: Uint8Array; lamports: number }> = {
            [owner]: { owner: '11111111111111111111111111111111', data: new Uint8Array(), lamports: 1_000_000_000 },
            [ata]: { owner: TOKEN_2022_PROGRAM, data: held, lamports: 2_500_000 },
            [spcx.mint]: { owner: spcx.owner, data: spcx.data, lamports: 1_461_600 },
            [CLOCK]: { ...clockAccount, lamports: 1_169_280 },
          };
          return json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              context: { slot: 1 },
              value: body.params[0].map((a) => {
                const m = accounts[a];
                return m ? { data: [btoa(String.fromCharCode(...m.data)), 'base64'], owner: m.owner, lamports: m.lamports, executable: false, rentEpoch: 0, space: m.data.length } : null;
              }),
            },
          });
        }
        if (u.pathname === '/v1/tokens/search')
          return json({ tokens: [{ id: spcx.mint, symbol: 'SPCX', name: 'SPCX', decimals, tokenProgram: TOKEN_2022_PROGRAM, usdPrice: 1, liquidity: 10_000_000, isVerified: true, tags: [] }] });
        if (u.pathname === '/v1/quote') {
          asked.push(u.searchParams.get('amount')!);
          const quote = { inputMint: u.searchParams.get('inputMint'), outputMint: u.searchParams.get('outputMint'), inAmount: u.searchParams.get('amount'), outAmount: '1000000', otherAmountThreshold: '1000000', slippageBps: 50, priceImpactPct: '0', routePlan: [] };
          return json({ paused: false, quote, signToken: 't', signTokenStage: 'quote', signTokenExpiresAt: 9_999_999_999 });
        }
        throw new Error(`unexpected fetch ${u}`);
      }),
    );
    const e = createJupiterEngine(net);
    const [t] = await e.searchTokens(spcx.mint);
    expect(t.uiMultiplier).toBeUndefined();
    const balances = await e.balances(owner, [spcx.mint]);
    // read with his account, in the same call (reads left over from an earlier test's engine aside)
    expect(reads.find((r) => r.includes(owner))).toContain(spcx.mint);
    expect(balances[spcx.mint]).toBeCloseTo((Number(raw) / 10 ** decimals) * 1.5, 9);
    await e.quote(t, usdc, balances[spcx.mint], owner);
    expect(asked).toEqual([String(raw)]);
    // the mint read with the balance answers the quote: nothing read again within MINT_TTL_MS
    expect(reads.filter((r) => r.includes(spcx.mint)).length).toBe(1);
  });
});

describe('a token with a transfer fee (phase 2): the quote shows it, the swap holds it', () => {
  const OPENAI_DECIMALS = RECORDED_MINTS.OPENAI.decimals;
  const openai = () => mintAccount('OPENAI');
  const swapWith = (e: ReturnType<typeof createJupiterEngine>, owner: string, q: unknown) =>
    e
      .swap({ owner, quote: q, shape: 'x26', defaultShape: 'x26', defaultSource: 'compiled', signMessage: async () => {}, signTransaction: async (w: Uint8Array) => w, versions: [1] } as never, () => {})
      .then(
        () => 'sent',
        (err: unknown) => err,
      );

  it('paying OPENAI (1 % in force): the amount typed is what the swap spends, the wallet debited that grossed up, the fee shown', async () => {
    const m = openai();
    const w = world({ outAmount: '1000000', mints: () => ({ [m.mint]: m }) });
    const e = createJupiterEngine(net);
    const q = (await e.quote(token(m.mint, 'OPENAI', OPENAI_DECIMALS, TOKEN_2022_PROGRAM), usdc, 10, null)) as unknown as {
      transferFee: { pay: { bps: number; amount: number } };
      debit: number;
    };
    // OPENAI is scaled too (its UI multiplier): the amounts shown, typed and debited are UI amounts
    expect(q.transferFee.pay.bps).toBe(100);
    expect(q.transferFee.pay.amount).toBeCloseTo(10 / 99, 6);
    expect(q.debit).toBeCloseTo(10 + 10 / 99, 6);
    expect(w.reads[0]).toContain(CLOCK);
  });

  it('receiving OPENAI: the amount out is Jupiter’s (already net of the fee), the fee shown beside it', async () => {
    const m = openai();
    const { q } = await quoteOf(token(m.mint, 'OPENAI', OPENAI_DECIMALS, TOKEN_2022_PROGRAM), { [m.mint]: m }, '990000000');
    const r = q as { outAmount: number; transferFee: { receive: { bps: number; amount: number } } };
    expect(r.transferFee.receive.bps).toBe(100);
    // 0.99 raw received (its UI multiplier applied), the 1 % withheld on the way beside it
    expect(r.transferFee.receive.amount / r.outAmount).toBeCloseTo(1 / 99, 6);
    expect((q as { debit?: number }).debit).toBeCloseTo(10, 9);
  });

  it('a legacy pair carries no transfer fee', async () => {
    const { q } = await quoteOf(token('JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', 'JUP', 6, TOKEN_PROGRAM), {});
    expect((q as { transferFee?: unknown }).transferFee).toBeUndefined();
  });

  it('a fee changed between the quote and the swap (still under the cap): refused before any build, to quote again', async () => {
    const m = openai();
    let accounts: Record<string, { owner: string; data: Uint8Array }> = { [m.mint]: m };
    const w = world({ outAmount: '1000000', mints: () => accounts });
    const e = createJupiterEngine(net);
    const owner = (await generateKeyPairSigner()).address;
    const q = await e.quote(usdc, token(m.mint, 'OPENAI', OPENAI_DECIMALS, TOKEN_2022_PROGRAM), 10, owner);
    accounts = { [m.mint]: mintAccount('OPENAI', (d) => new DataView(d.buffer).setUint16(valueAt(d, 1) + 106, 200, true)) };
    const out = await swapWith(e, owner, q);
    expect(out).toBeInstanceOf(SwapRefused);
    expect((out as SwapRefused).userMessage).toBe(TOKEN_FEE_CHANGED);
    expect(w.builds).toEqual([]);
  });

  it('a new setting at the same rate but another per-transfer cap is a change too: refused before any build', async () => {
    const m = openai();
    let accounts: Record<string, { owner: string; data: Uint8Array }> = { [m.mint]: m };
    const w = world({ outAmount: '1000000', mints: () => accounts });
    const e = createJupiterEngine(net);
    const owner = (await generateKeyPairSigner()).address;
    const q = await e.quote(usdc, token(m.mint, 'OPENAI', OPENAI_DECIMALS, TOKEN_2022_PROGRAM), 10, owner);
    // the newer setting's maximum fee (its bps, 100, unchanged)
    accounts = { [m.mint]: mintAccount('OPENAI', (d) => new DataView(d.buffer).setBigUint64(valueAt(d, 1) + 98, 1_000n, true)) };
    const out = await swapWith(e, owner, q);
    expect(out).toBeInstanceOf(SwapRefused);
    expect((out as SwapRefused).userMessage).toBe(TOKEN_FEE_CHANGED);
    expect(w.builds).toEqual([]);
  });

  /** OPENAI with its setting in force kept (now the older one) and `bps` scheduled from two epochs ahead. */
  const scheduledAt = (bps: number) =>
    mintAccount('OPENAI', (d) => {
      const v = new DataView(d.buffer);
      const at = valueAt(d, 1);
      v.setBigUint64(at + 72, 0n, true);
      v.setBigUint64(at + 80, v.getBigUint64(at + 98, true), true);
      v.setUint16(at + 88, v.getUint16(at + 106, true), true);
      v.setBigUint64(at + 90, RECORDED_EPOCH + 2n, true);
      v.setUint16(at + 106, bps, true);
    });

  it('a fee above 5 % scheduled since the quote shown (its warning never seen): refused before any build, to quote again (review of PR #82)', async () => {
    const m = openai();
    let accounts: Record<string, { owner: string; data: Uint8Array }> = { [m.mint]: m };
    const w = world({ outAmount: '1000000', mints: () => accounts });
    const e = createJupiterEngine(net);
    const owner = (await generateKeyPairSigner()).address;
    const q = await e.quote(usdc, token(m.mint, 'OPENAI', OPENAI_DECIMALS, TOKEN_2022_PROGRAM), 10, owner);
    accounts = { [m.mint]: scheduledAt(5_000) };
    const out = await swapWith(e, owner, q);
    expect(out).toBeInstanceOf(SwapRefused);
    expect((out as SwapRefused).userMessage).toBe(TOKEN_FEE_CHANGED);
    expect(w.builds).toEqual([]);
    // one scheduled at 5 % or under (no warning to show): not a change the screen must quote again for
    accounts = { [m.mint]: m };
    const e2 = createJupiterEngine(net);
    const q2 = await e2.quote(usdc, token(m.mint, 'OPENAI', OPENAI_DECIMALS, TOKEN_2022_PROGRAM), 10, owner);
    accounts = { [m.mint]: scheduledAt(300) };
    const low = await swapWith(e2, owner, q2);
    expect(low instanceof SwapRefused && low.userMessage === TOKEN_FEE_CHANGED).toBe(false);
  });

  it('the scheduled fee compared: its rate above 5 % only', () => {
    const at = (bps: number) => parseMint(address(scheduledAt(bps).mint), TOKEN_2022_PROGRAM, scheduledAt(bps).data)!;
    expect(scheduledFeeKey(at(1_200), RECORDED_EPOCH)).toBe('1200');
    expect(scheduledFeeKey(at(500), RECORDED_EPOCH)).toBe('none');
    // in force from its epoch on: nothing scheduled any more
    expect(scheduledFeeKey(at(1_200), RECORDED_EPOCH + 2n)).toBe('none');
    expect(scheduledFeeKey(null, RECORDED_EPOCH)).toBe('none');
    expect(scheduledFeeKey(at(1_200), null)).toBe('none');
  });

  it('a fee no one can change any more (no fee authority) is said so; one with an authority is not', async () => {
    const fixed = mintAccount('OPENAI', (d) => d.fill(0, valueAt(d, 1), valueAt(d, 1) + 32));
    const { q } = await quoteOf(token(fixed.mint, 'OPENAI', OPENAI_DECIMALS, TOKEN_2022_PROGRAM), { [fixed.mint]: fixed });
    expect((q as Quote).transferFee?.receive).toMatchObject({ fixed: true });
    const m = openai();
    expect(transferFeeFixed(parseMint(address(m.mint), TOKEN_2022_PROGRAM, m.data)!)).toBe(false);
  });

  it('a received token whose fee leaves nothing to receive: the quote is not offered (review of PR #82)', async () => {
    const all = mintAccount('OPENAI', (d) => new DataView(d.buffer).setUint16(valueAt(d, 1) + 106, 10_000, true));
    const { q } = await quoteOf(token(all.mint, 'OPENAI', OPENAI_DECIMALS, TOKEN_2022_PROGRAM), { [all.mint]: all }, '0');
    expect(q).toBeInstanceOf(SwapRefused);
    expect((q as SwapRefused).userMessage).toBe(tokenFeeTakesAll('OPENAI'));
  });

  it('the fee compared: rate and cap; a rate of 0, no fee and none readable alike', () => {
    expect(feeKey({ bps: 100, max: 5n })).not.toBe(feeKey({ bps: 100, max: 6n }));
    expect(feeKey({ bps: 100, max: 5n })).not.toBe(feeKey({ bps: 101, max: 5n }));
    expect(feeKey({ bps: 100, max: 5n })).toBe(feeKey({ bps: 100, max: 5n }));
    expect(feeKey({ bps: 0, max: 5n })).toBe(feeKey(null));
    expect(feeKey(undefined)).toBe(feeKey({ bps: 0, max: 0n }));
  });

  it('MAX of a fee token asks the most its holding pays for, never more than the wallet holds', () => {
    const fee = { bps: 100, max: 2n ** 64n - 1n };
    const held = 1_000_000_000n;
    // MAX shows the holding's net (maxAmount): one unit over it by float rounding asks the net, debiting at most the holding
    expect(heldRawOf(held, netOf(held, fee) + 1n, fee)).toBe(netOf(held, fee));
    expect(grossFor(netOf(held, fee), fee)).toBeLessThanOrEqual(held);
    // an amount well within the holding is asked as typed
    expect(heldRawOf(held, 500_000_000n, fee)).toBe(500_000_000n);
    // the most it pays for, typed as such, is asked as typed
    expect(heldRawOf(held, netOf(held, fee), fee)).toBe(netOf(held, fee));
    // past the holding by more than float rounding: asked as typed (the shortfall is the screen's)
    expect(heldRawOf(held, 2n * held, fee)).toBe(2n * held);
    // no fee: the holding itself
    expect(heldRawOf(held, held + 1n, null)).toBe(held);
  });
});
