// Token-2022 mints (engine/token2022.ts): the TLV read of real mainnet mints (fixtures/token2022,
// read-only on 14 December 2026), the policy on each, and every refusal on a mint changed byte by byte.
import { describe, expect, it } from 'vitest';
import { address, getAddressEncoder, type Address } from '@solana/kit';
import {
  EXTENSION,
  MAX_ROUTE_TRANSFER_FEE_BPS,
  TOKEN_2022_PROGRAM,
  TOKEN_PROGRAM,
  extensionSummary,
  mintPolicy,
  parseMint,
  programOf,
  summaryOf,
  tokenAccountSize,
  tokenProgramsOf,
  uiMultiplier,
  type MintInfo,
} from './token2022';
import { RECORDED_EPOCH, RECORDED_MINTS, RECORDED_MINT_DATA, RECORDED_TOKEN_PROGRAMS } from './live/testing';

/** The epoch the mints were read at (1114): OPENAI's and ANTHROPIC's 1 % in force since 1050. */
const E = RECORDED_EPOCH;

const NOW = 1_797_000_000; // 2026-12-10
const mintOf = (symbol: string) => Object.entries(RECORDED_MINT_DATA).find(([, a]) => a.symbol === symbol)!;
const raw = (symbol: string) => {
  const [m, a] = mintOf(symbol);
  return { mint: address(m), owner: a.owner, data: Uint8Array.from(a.data) };
};

/** A Token-2022 mint built from TLV entries: base (82, initialized, `decimals`), padding to 165, type byte 1, the entries. */
const build = (entries: [number, Uint8Array][], decimals = 6): Uint8Array => {
  const body = entries.reduce((n, [, v]) => n + 4 + v.length, 0);
  const d = new Uint8Array(166 + body);
  d[44] = decimals;
  d[45] = 1;
  d[165] = 1;
  let at = 166;
  for (const [t, v] of entries) {
    new DataView(d.buffer).setUint16(at, t, true);
    new DataView(d.buffer).setUint16(at + 2, v.length, true);
    d.set(v, at + 4);
    at += 4 + v.length;
  }
  return d;
};
const MINT = address('pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn');
const parsed = (entries: [number, Uint8Array][]) => parseMint(MINT, TOKEN_2022_PROGRAM, build(entries))!;
const hook = (program: Address | null) => {
  const v = new Uint8Array(64);
  if (program) v.set(getAddressEncoder().encode(program), 32);
  return v;
};
const fee = (older: number, newer: number) => {
  const v = new Uint8Array(108);
  new DataView(v.buffer).setUint16(88, older, true);
  new DataView(v.buffer).setUint16(106, newer, true);
  return v;
};
const pausable = (paused: boolean) => {
  const v = new Uint8Array(33);
  v[32] = paused ? 1 : 0;
  return v;
};
const scaled = (current: number, at: number, next: number) => {
  const v = new Uint8Array(56);
  const d = new DataView(v.buffer);
  d.setFloat64(32, current, true);
  d.setBigInt64(40, BigInt(at), true);
  d.setFloat64(48, next, true);
  return v;
};

describe('parseMint: real mainnet mints', () => {
  it('reads every recorded mint, its program from its owner and its extensions in order', () => {
    expect(RECORDED_MINTS.USDC).toMatchObject({ program: TOKEN_PROGRAM, decimals: 6, extensions: [] });
    expect(RECORDED_MINTS.PUMP.program).toBe(TOKEN_2022_PROGRAM);
    expect(RECORDED_MINTS.PUMP.extensions.map((e) => e.name)).toEqual(['transferHook', 'metadataPointer', 'tokenMetadata']);
    expect(RECORDED_MINTS.PYUSD.extensions.map((e) => e.name)).toEqual([
      'mintCloseAuthority',
      'permanentDelegate',
      'transferFeeConfig',
      'confidentialTransferMint',
      'confidentialTransferFeeConfig',
      'transferHook',
      'metadataPointer',
      'tokenMetadata',
    ]);
    expect(RECORDED_MINTS.SPCX.extensions.map((e) => e.name)).toEqual([
      'metadataPointer',
      'permanentDelegate',
      'defaultAccountState',
      'pausableConfig',
      'confidentialTransferMint',
      'transferHook',
      'scaledUiAmountConfig',
      'tokenMetadata',
    ]);
    expect(RECORDED_MINTS.TSLAx.decimals).toBe(8);
    expect(RECORDED_MINTS.OPENAI.decimals).toBe(9);
  });

  it('allows the liquid verified Token-2022 tokens of the study, those with a transfer fee of 5 % at most included', () => {
    const verdict = Object.fromEntries(Object.entries(RECORDED_MINTS).map(([s, m]) => [s, mintPolicy(m, E)]));
    expect(verdict).toEqual({
      PUMP: null,
      PYUSD: null, // a transfer fee of 0 in both settings
      USDG: null,
      CASH: null,
      SPCX: null,
      TSLAx: null,
      OPENAI: null, // 5 % from epoch 1048, 1 % in force since 1050
      MASK: null, // 3 %
      mihao: null,
      USDC: null,
      SI: null, // 1 %
      ANTHROPIC: null, // 5 %, then 1 %, as OPENAI
      NVDAx: null,
    });
  });

  it('sizes the associated accounts as Token-2022 does: ImmutableOwner, and the account extensions the mint requires', () => {
    expect(tokenAccountSize(RECORDED_MINTS.USDC)).toBe(165);
    expect(tokenAccountSize(RECORDED_MINTS.mihao)).toBe(170);
    expect(tokenAccountSize(RECORDED_MINTS.PUMP)).toBe(175); // TransferHookAccount
    expect(tokenAccountSize(RECORDED_MINTS.PYUSD)).toBe(187); // TransferFeeAmount, TransferHookAccount
    expect(tokenAccountSize(RECORDED_MINTS.SPCX)).toBe(179); // TransferHookAccount, PausableAccount
    expect(tokenAccountSize(RECORDED_MINTS.OPENAI)).toBe(191);
  });

  it('gives the swap’s Token-2022 mints only, with decimals and account size', () => {
    expect(RECORDED_TOKEN_PROGRAMS.get(address('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'))).toBeUndefined();
    expect(RECORDED_TOKEN_PROGRAMS.get(MINT)).toEqual({ program: TOKEN_2022_PROGRAM, decimals: 6, accountSize: 175 });
    expect(programOf(RECORDED_TOKEN_PROGRAMS, MINT)).toBe(TOKEN_2022_PROGRAM);
    expect(programOf(RECORDED_TOKEN_PROGRAMS, address('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'))).toBe(TOKEN_PROGRAM);
    expect(programOf(undefined, MINT)).toBe(TOKEN_PROGRAM);
    expect(tokenProgramsOf([RECORDED_MINTS.USDC], E).size).toBe(0);
  });

  it('leaves a mint the policy refuses out of the swap’s token programs: the verifier then refuses its accounts (review of PR #80)', () => {
    // OPENAI with its setting in force raised to 6 %: allowed as a side (warned on screen, 15
    // December 2026), over the cap a route's intermediate is held to
    const { mint, owner, data } = raw('OPENAI');
    const m = parseMint(mint, owner, data)!;
    const e = m.extensions.find((x) => x.name === 'transferFeeConfig')!;
    new DataView(e.value.buffer, e.value.byteOffset).setUint16(106, 600, true);
    expect(mintPolicy(m, E)).toBeNull();
    expect(tokenProgramsOf([m], E).get(m.mint)?.transferFee).toEqual({ bps: 600, max: 2n ** 64n - 1n });
    expect(mintPolicy(m, E, MAX_ROUTE_TRANSFER_FEE_BPS)).toBe('transferFee');
    expect(tokenProgramsOf([m], E, MAX_ROUTE_TRANSFER_FEE_BPS).size).toBe(0);
    expect(tokenProgramsOf([m, RECORDED_MINTS.PUMP], E, MAX_ROUTE_TRANSFER_FEE_BPS).has(RECORDED_MINTS.PUMP.mint)).toBe(true);
  });

  it('carries the fee in force of a mint with a transfer fee, read at the epoch; none for a mint without the extension, bps 0 for one at 0', () => {
    expect(RECORDED_TOKEN_PROGRAMS.get(RECORDED_MINTS.OPENAI.mint)).toEqual({ program: TOKEN_2022_PROGRAM, decimals: 9, accountSize: 191, transferFee: { bps: 100, max: 2n ** 64n - 1n } });
    expect(RECORDED_TOKEN_PROGRAMS.get(RECORDED_MINTS.MASK.mint)?.transferFee).toEqual({ bps: 300, max: 10n ** 15n });
    expect(RECORDED_TOKEN_PROGRAMS.get(RECORDED_MINTS.SI.mint)?.transferFee).toEqual({ bps: 100, max: 10n ** 15n });
    expect(RECORDED_TOKEN_PROGRAMS.get(RECORDED_MINTS.PYUSD.mint)?.transferFee).toEqual({ bps: 0, max: 0n });
    expect(RECORDED_TOKEN_PROGRAMS.get(RECORDED_MINTS.NVDAx.mint)).not.toHaveProperty('transferFee');
    // the epoch unknown: no fee can be told in force, a mint with a fee setting is refused
    expect(tokenProgramsOf([RECORDED_MINTS.OPENAI, RECORDED_MINTS.PYUSD], null).size).toBe(1);
    expect(mintPolicy(RECORDED_MINTS.OPENAI, null)).toBe('transferFee');
  });

  it('reads a scaled UI amount’s multiplier, the new one once in force', () => {
    expect(uiMultiplier(RECORDED_MINTS.SPCX, NOW)).toBe(1);
    // OPENAI's new multiplier took effect on 17 July 2026
    expect(uiMultiplier(RECORDED_MINTS.OPENAI, NOW)).toBeCloseTo(1.486135, 6);
    expect(uiMultiplier(RECORDED_MINTS.OPENAI, 1_784_305_799)).toBe(1);
    expect(uiMultiplier(RECORDED_MINTS.PUMP, NOW)).toBe(1);
  });
});

describe('parseMint: what is not a mint', () => {
  it('refuses another owner, a short or uninitialized base, a legacy mint with extra bytes, and a broken list', () => {
    const { mint, owner, data } = raw('PUMP');
    expect(parseMint(mint, 'Stake11111111111111111111111111111111111111', data)).toBeNull();
    expect(parseMint(mint, owner, data.subarray(0, 81))).toBeNull();
    const uninit = Uint8Array.from(data);
    uninit[45] = 0;
    expect(parseMint(mint, owner, uninit)).toBeNull();
    // the same bytes under the legacy program: no legacy mint has extensions
    expect(parseMint(mint, TOKEN_PROGRAM, data)).toBeNull();
    // an account-type byte other than a mint's (2, an account)
    const asAccount = Uint8Array.from(data);
    asAccount[165] = 2;
    expect(parseMint(mint, owner, asAccount)).toBeNull();
    // a length that runs past the end
    const long = Uint8Array.from(data);
    new DataView(long.buffer).setUint16(168, 0xffff, true);
    expect(parseMint(mint, owner, long)).toBeNull();
    // padding between the base and the type byte that is not zero
    const padded = Uint8Array.from(data);
    padded[100] = 1;
    expect(parseMint(mint, owner, padded)).toBeNull();
    // the same type twice
    expect(parseMint(MINT, TOKEN_2022_PROGRAM, build([[EXTENSION.transferHook, hook(null)], [EXTENSION.transferHook, hook(null)]]))).toBeNull();
    // bytes after a zero type
    const tail = build([[EXTENSION.transferHook, hook(null)]]);
    const withTail = new Uint8Array(tail.length + 8);
    withTail.set(tail);
    withTail[tail.length + 6] = 9;
    expect(parseMint(MINT, TOKEN_2022_PROGRAM, withTail)).toBeNull();
  });

  it('reads a list ended by zeroed space, and a Token-2022 mint with no extension', () => {
    const d = build([[EXTENSION.metadataPointer, new Uint8Array(64)]]);
    const padded = new Uint8Array(d.length + 10);
    padded.set(d);
    expect(parseMint(MINT, TOKEN_2022_PROGRAM, padded)?.extensions.map((e) => e.name)).toEqual(['metadataPointer']);
    const bare = new Uint8Array(82);
    bare[45] = 1;
    expect(parseMint(MINT, TOKEN_2022_PROGRAM, bare)).toMatchObject({ program: TOKEN_2022_PROGRAM, extensions: [] });
    expect(mintPolicy(parseMint(MINT, TOKEN_2022_PROGRAM, bare)!, E)).toBeNull();
  });
});

describe('mintPolicy: each extension, allowed or refused', () => {
  const HOOK = address('HooKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKK');
  it('a transfer hook: allowed with no program, refused with one', () => {
    expect(mintPolicy(parsed([[EXTENSION.transferHook, hook(null)]]), E)).toBeNull();
    expect(mintPolicy(parsed([[EXTENSION.transferHook, hook(HOOK)]]), E)).toBe('transferHook');
    // the real PUMP mint, its hook program set
    const { mint, owner, data } = raw('PUMP');
    const at = 166 + 4 + 32; // its first extension is the hook: authority, then program
    data.set(getAddressEncoder().encode(HOOK), at);
    expect(mintPolicy(parseMint(mint, owner, data)!, E)).toBe('transferHook');
    expect(mintPolicy(parsed([[EXTENSION.transferHook, new Uint8Array(63)]]), E)).toBe('unknownExtension');
  });

  it('a transfer fee: allowed at any rate (founders, 15 December 2026), held to a cap only when one is given (a route’s intermediate); an earlier setting whose epoch passed is ignored', () => {
    expect(mintPolicy(parsed([[EXTENSION.transferFeeConfig, fee(0, 0)]]), E)).toBeNull();
    // both settings from epoch 0: the newer in force
    expect(mintPolicy(parsed([[EXTENSION.transferFeeConfig, fee(9_000, 500)]]), E)).toBeNull();
    expect(mintPolicy(parsed([[EXTENSION.transferFeeConfig, fee(0, 501)]]), E)).toBeNull();
    expect(mintPolicy(parsed([[EXTENSION.transferFeeConfig, fee(0, 9_999)]]), E)).toBeNull();
    expect(mintPolicy(parsed([[EXTENSION.transferFeeConfig, fee(0, 10_000)]]), E)).toBeNull();
    expect(mintPolicy(parsed([[EXTENSION.transferFeeConfig, fee(0, 501)]]), E, MAX_ROUTE_TRANSFER_FEE_BPS)).toBe('transferFee');
    expect(mintPolicy(parsed([[EXTENSION.transferFeeConfig, fee(0, 500)]]), E, MAX_ROUTE_TRANSFER_FEE_BPS)).toBeNull();
    expect(mintPolicy(parsed([[EXTENSION.transferFeeConfig, fee(0, 300)]]), E, 200)).toBe('transferFee');
    // the epoch unknown: a non-zero setting still refuses, whatever its rate
    expect(mintPolicy(parsed([[EXTENSION.transferFeeConfig, fee(0, 100)]]), null)).toBe('transferFee');
    expect(mintPolicy(parsed([[EXTENSION.transferFeeConfig, new Uint8Array(100)]]), E)).toBe('unknownExtension');
    // PYUSD with its next fee raised to 6 %, from an epoch still ahead
    const { mint, owner, data } = raw('PYUSD');
    const m = parseMint(mint, owner, data)!;
    const e = m.extensions.find((x) => x.name === 'transferFeeConfig')!;
    const v = new DataView(e.value.buffer, e.value.byteOffset);
    v.setBigUint64(90, E + 2n, true);
    v.setUint16(106, 600, true);
    // a side: allowed (the screen warns of the fee ahead); a route's intermediate: refused before it takes effect
    expect(mintPolicy(m, E)).toBeNull();
    expect(mintPolicy(m, E, MAX_ROUTE_TRANSFER_FEE_BPS)).toBe('transferFee');
    v.setUint16(106, 500, true);
    expect(mintPolicy(m, E, MAX_ROUTE_TRANSFER_FEE_BPS)).toBeNull();
  });

  it('non-transferable, a default state frozen, paused: refused; initialized and not paused: allowed', () => {
    expect(mintPolicy(parsed([[EXTENSION.nonTransferable, new Uint8Array()]]), E)).toBe('nonTransferable');
    expect(mintPolicy(parsed([[EXTENSION.defaultAccountState, Uint8Array.of(1)]]), E)).toBeNull();
    expect(mintPolicy(parsed([[EXTENSION.defaultAccountState, Uint8Array.of(2)]]), E)).toBe('frozenByDefault');
    expect(mintPolicy(parsed([[EXTENSION.defaultAccountState, Uint8Array.of(0)]]), E)).toBe('frozenByDefault');
    expect(mintPolicy(parsed([[EXTENSION.pausableConfig, pausable(false)]]), E)).toBeNull();
    expect(mintPolicy(parsed([[EXTENSION.pausableConfig, pausable(true)]]), E)).toBe('paused');
    // SPCX paused
    const { mint, owner, data } = raw('SPCX');
    const m = parseMint(mint, owner, data)!;
    m.extensions.find((x) => x.name === 'pausableConfig')!.value[32] = 1;
    expect(mintPolicy(m, E)).toBe('paused');
  });

  it('the display and issuer extensions: allowed', () => {
    for (const t of [
      EXTENSION.mintCloseAuthority,
      EXTENSION.confidentialTransferMint,
      EXTENSION.interestBearingConfig,
      EXTENSION.permanentDelegate,
      EXTENSION.confidentialTransferFeeConfig,
      EXTENSION.metadataPointer,
      EXTENSION.tokenMetadata,
      EXTENSION.groupPointer,
      EXTENSION.tokenGroup,
      EXTENSION.groupMemberPointer,
      EXTENSION.tokenGroupMember,
      EXTENSION.scaledUiAmountConfig,
    ])
      expect(mintPolicy(parsed([[t, new Uint8Array(8)]]), E), String(t)).toBeNull();
  });

  it('every other type, known or not: refused (fail closed)', () => {
    for (const t of [
      EXTENSION.transferFeeAmount,
      EXTENSION.confidentialTransferAccount,
      EXTENSION.immutableOwner,
      EXTENSION.memoTransfer,
      EXTENSION.cpiGuard,
      EXTENSION.nonTransferableAccount,
      EXTENSION.transferHookAccount,
      EXTENSION.confidentialTransferFeeAmount,
      EXTENSION.confidentialMintBurn,
      EXTENSION.pausableAccount,
      28,
      999,
      0xffff,
    ])
      expect(mintPolicy(parsed([[t, new Uint8Array(4)]]), E), String(t)).toBe('unknownExtension');
  });

  it('a legacy mint: always allowed', () => {
    expect(mintPolicy(RECORDED_MINTS.USDC, E)).toBeNull();
  });
});

describe('uiMultiplier', () => {
  it('scaled: the current multiplier before its change, the new one from it', () => {
    const m = parsed([[EXTENSION.scaledUiAmountConfig, scaled(1.002, 2_000, 1.005)]]);
    expect(uiMultiplier(m, 1_999)).toBe(1.002);
    expect(uiMultiplier(m, 2_000)).toBe(1.005);
    expect(uiMultiplier(parsed([[EXTENSION.scaledUiAmountConfig, scaled(Number.NaN, 0, 0)]]), 1)).toBe(1);
  });

  it('interest-bearing: compounded continuously, as Token-2022 computes it', () => {
    const v = new Uint8Array(52);
    const d = new DataView(v.buffer);
    d.setBigInt64(32, 0n, true); // initialized at 0
    d.setInt16(40, 500, true); // 5 % before the update
    d.setBigInt64(42, 31_556_736n, true); // updated after one year (365.24 days)
    d.setInt16(50, 1_000, true); // 10 % since
    const m = parsed([[EXTENSION.interestBearingConfig, v]]);
    expect(uiMultiplier(m, 31_556_736)).toBeCloseTo(Math.exp(0.05), 10);
    expect(uiMultiplier(m, 2 * 31_556_736)).toBeCloseTo(Math.exp(0.05) * Math.exp(0.1), 10);
  });
});

describe('the Worker’s summary', () => {
  it('summarises a mint for display, its policy verdict included: the fee in force at the epoch, never the higher setting (phase 1’s 5 %)', () => {
    expect(summaryOf(RECORDED_MINTS.OPENAI, NOW, E)).toMatchObject({ transferFeeBps: 100, transferFeeNextBps: null, hookProgram: null, paused: false, defaultFrozen: false, permanentDelegate: true, refusal: null });
    // at epoch 1049 the older 5 % is in force, and the 1 % is next
    expect(summaryOf(RECORDED_MINTS.OPENAI, NOW, 1049n)).toMatchObject({ transferFeeBps: 500, transferFeeNextBps: 100, refusal: null });
    expect(summaryOf(RECORDED_MINTS.MASK, NOW, E)).toMatchObject({ transferFeeBps: 300, transferFeeNextBps: null, refusal: null });
    // the epoch unknown: the higher setting, and the policy refuses
    expect(summaryOf(RECORDED_MINTS.OPENAI, NOW, null)).toMatchObject({ transferFeeBps: 500, refusal: 'transferFee' });
    expect(summaryOf(RECORDED_MINTS.PUMP, NOW, E)).toEqual({
      names: ['transferHook', 'metadataPointer', 'tokenMetadata'],
      hookProgram: null,
      transferFeeBps: 0,
      transferFeeNextBps: null,
      paused: false,
      defaultFrozen: false,
      permanentDelegate: false,
      uiMultiplier: 1,
      refusal: null,
    });
  });

  it('reads the summary back only in its shape', () => {
    const good = summaryOf(RECORDED_MINTS.SPCX, NOW, E);
    expect(extensionSummary(JSON.parse(JSON.stringify(good)))).toEqual(good);
    expect(extensionSummary(null)).toBeNull();
    expect(extensionSummary({ ...good, refusal: 'whatever' })).toBeNull();
    expect(extensionSummary({ ...good, uiMultiplier: -1 })).toBeNull();
    expect(extensionSummary({ ...good, transferFeeBps: 10_001 })).toBeNull();
    expect(extensionSummary({ ...good, transferFeeNextBps: 10_001 })).toBeNull();
    expect(extensionSummary({ ...good, transferFeeNextBps: 'x' })).toBeNull();
    // an older Worker's answer, without the next fee: none scheduled
    const { transferFeeNextBps: _, ...older } = good;
    expect(extensionSummary(older)?.transferFeeNextBps).toBeNull();
    expect(extensionSummary({ ...good, names: ['<script>'] })?.names).toEqual([]);
    expect(extensionSummary({ ...good, hookProgram: 'not an address' })?.hookProgram).toBeNull();
  });
});

// the mint shapes above must be the program's: a base of 82 bytes, and the type byte at 165
it('the recorded mints are laid out as parseMint expects', () => {
  for (const [, a] of Object.entries(RECORDED_MINT_DATA)) {
    if (a.owner === TOKEN_PROGRAM) expect(a.data.length).toBe(82);
    else expect(a.data[165]).toBe(1);
  }
  const m: MintInfo = RECORDED_MINTS.CASH;
  expect(m.extensions.find((e) => e.name === 'defaultAccountState')?.value[0]).toBe(1);
});
