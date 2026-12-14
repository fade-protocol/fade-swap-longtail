/// <reference path="./env.d.ts" />
// Fade Swap's Fade client: the tree Codama generates from Fade's published IDL (src/generated, never
// edited by hand), and the few rules the IDL does not state, written here from Fade's published
// documentation as a partner would (gap G1 in docs/architecture.md §12):
//
// - `open_entry`'s optional tail is read through its `present` mask: bit i set when tail account i
//   follows the declared accounts, an absent account left out. Codama's generated parser reads the
//   tail positionally, so `parseOpenEntry` below reads it through the mask instead.
// - The program refuses an instruction that names one account twice. A role held by an account
//   already in the instruction is left out of the tail: the integrator's authority and the funder
//   when they are the payer; the share account and the recipient when they are `funder_usdc`,
//   named by `roles` (bits 0-1 and 2-3, value 1 = `funder_usdc`).
// - The event authority is Anchor's `["__event_authority"]` PDA, which the IDL does not list.
// - `Config.pause_flags`' bits, which the IDL does not list either.
// - The protocol share tiers in `Config._reserved` (the generated `reserved`), and the rate an open
//   pays from them (`protocolShareFor`).
import {
  address,
  createNoopSigner,
  getProgramDerivedAddress,
  getU64Encoder,
  type AccountMeta,
  type Address,
  type Instruction,
  type ReadonlyUint8Array,
} from '@solana/kit';
import {
  FADE_PROGRAM_ADDRESS,
  OPEN_ENTRY_DISCRIMINATOR,
  ROUTE_COMMIT_REVEAL,
  findConfigPda,
  findEntryPda,
  findVaultPda,
  findVaultUsdcPda,
  findIntegratorPda,
  getOpenEntryInstruction,
  getOpenEntryInstructionDataDecoder,
  type OpenEntryInstructionData,
  type RewardLevelArgs,
} from './generated';

export * from './generated';

/**
 * `Config.pause_flags` bits. Not in the IDL (gap G7): taken from Fade's program documentation
 * (`Config::PAUSE_*`).
 */
export const PAUSE_ENTRIES = 1 << 0;
export const PAUSE_DEPOSITS = 1 << 1;
export const PAUSE_NEW_INTEGRATORS = 1 << 2;
export const PAUSE_COMMIT_REVEAL = 1 << 3;

/**
 * The protocol share tiers (gap G10: their layout is not in the IDL), from Fade's published
 * documentation (docs.fade.finance/build/fees, "Protocol share tiers" and "Read your own rate"):
 * the first 41 bytes of `Config._reserved` hold a count, then four tiers of a `u64` cumulative
 * volume (USDC base units) and a `u16` rate, little-endian. Tiers the program does not find valid
 * (more than four, a threshold of 0 or not strictly rising, a rate above 10,000 bps or not strictly
 * falling, a stray byte in an unused slot) read as no tier.
 */
export interface ShareTier {
  minVolume: bigint;
  bps: bigint;
}

export const decodeShareTiers = (reserved: ReadonlyUint8Array): { count: number; tiers: ShareTier[] } => {
  if (reserved.length < 41) throw new Error(`Config.reserved: ${reserved.length} bytes, the tiers take 41`);
  const view = new DataView(reserved.buffer, reserved.byteOffset, reserved.byteLength);
  const tiers = [0, 1, 2, 3].map((i) => ({ minVolume: view.getBigUint64(1 + 10 * i, true), bps: BigInt(view.getUint16(9 + 10 * i, true)) }));
  return { count: reserved[0], tiers };
};

const tiersValid = ({ count, tiers }: { count: number; tiers: ShareTier[] }): boolean => {
  if (count > 4) return false;
  if (tiers.slice(count).some((t) => t.minVolume !== 0n || t.bps !== 0n)) return false;
  const used = tiers.slice(0, count);
  if (used.some((t) => t.minVolume === 0n || t.bps > 10_000n)) return false;
  return used.every((t, i) => i === 0 || (used[i - 1].minVolume < t.minVolume && used[i - 1].bps > t.bps));
};

/**
 * The protocol share, in bps, an open pays when its integrator's record holds `volumeBefore` of
 * cumulative volume (`Integrator.volume_total`, 0 before the record exists): the rate of the highest
 * tier reached, never more than the base `Config.params.protocol_share_bps`; the base when the
 * tiers are off or not valid. Resolved once per open: the same rate makes the margin floor, the
 * split and the per-entry cap.
 */
export const protocolShareFor = (config: { params: { protocolShareBps: bigint }; reserved: ReadonlyUint8Array }, volumeBefore: bigint): bigint => {
  const base = config.params.protocolShareBps;
  const t = decodeShareTiers(config.reserved);
  if (!tiersValid(t)) return base;
  let rate = base;
  for (const tier of t.tiers.slice(0, t.count)) {
    if (tier.minVolume > volumeBefore) break;
    rate = tier.bps;
  }
  return rate < base ? rate : base;
};

export const SLOT_HASHES_SYSVAR = address('SysvarS1otHashes111111111111111111111111111');
export const TOKEN_PROGRAM = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
export const SYSTEM_PROGRAM = address('11111111111111111111111111111111');

/** `open_entry`'s declared accounts, before the optional tail. */
export const OPEN_ENTRY_DECLARED = 13;
/** The tail, in bit order. */
export const OPEN_ENTRY_TAIL = [
  'integratorAuthority',
  'funder',
  'shareAccount',
  'recipient',
  'vrfPayer',
  'oraoNetworkState',
  'revealerState',
  'chain',
  'nextChain',
  'slotHashes',
] as const;
export type TailRole = (typeof OPEN_ENTRY_TAIL)[number];
const bit = (role: TailRole) => 1 << OPEN_ENTRY_TAIL.indexOf(role);

/** `roles` when the share account and the recipient are both `funder_usdc`. */
export const SELF_INTEGRATED_ROLES = 1 | (1 << 2);
/** `roles` bits 2-3 with the recipient `funder_usdc`, the buyer's own USDC account. */
export const RECIPIENT_FUNDER_USDC = 1 << 2;

/**
 * Where the share account goes: collapsed into `funder_usdc` (`roles` bits 0-1 = 1) or the
 * treasury (2) when it is one of them, otherwise passed in the tail (bit 2).
 */
export const shareAccountRole = (shareAccount: Address, buyerUsdc: Address, treasury: Address): { roles: number; inTail: boolean } =>
  shareAccount === buyerUsdc ? { roles: 1, inTail: false } : shareAccount === treasury ? { roles: 2, inTail: false } : { roles: 0, inTail: true };

const u64 = getU64Encoder();

export const findEventAuthorityPda = (programAddress: Address = FADE_PROGRAM_ADDRESS) =>
  getProgramDerivedAddress({ programAddress, seeds: [new TextEncoder().encode('__event_authority')] });

/** `["revealer", [slot]]`: version 1 has slot 0 only. */
export const findRevealerStatePda = (slot = 0, programAddress: Address = FADE_PROGRAM_ADDRESS) =>
  getProgramDerivedAddress({ programAddress, seeds: [new TextEncoder().encode('revealer'), new Uint8Array([slot])] });

/** `["chain", [slot], chain_id_le]`. */
export const findHashChainPda = (chainId: bigint, slot = 0, programAddress: Address = FADE_PROGRAM_ADDRESS) =>
  getProgramDerivedAddress({
    programAddress,
    seeds: [new TextEncoder().encode('chain'), new Uint8Array([slot]), u64.encode(chainId)],
  });

/** The buyer's own integrator record and the entry its next nonce opens. */
export const selfIntegratedAddresses = async (buyer: Address, nonce: bigint, programAddress: Address = FADE_PROGRAM_ADDRESS) => {
  const [integrator] = await findIntegratorPda({ integratorAuthority: buyer }, { programAddress });
  const [entry] = await findEntryPda({ integrator, nonce }, { programAddress });
  return { integrator, entry };
};

export interface SelfIntegratedOpen {
  programAddress?: Address;
  /** The buyer: payer, integrator authority and funder in one signature. */
  buyer: Address;
  /** The buyer's USDC account: funder and recipient. */
  buyerUsdc: Address;
  /**
   * The integrator record's share account: the one stored when the record exists (the program
   * refuses another, `ShareAccountMismatch`), the app's own account at the buyer's first entry,
   * so that the index attributes his entries to the app. App share 0: it never receives anything.
   */
  shareAccount: Address;
  usdcMint: Address;
  protocolTreasury: Address;
  cost: bigint;
  rewardTable: RewardLevelArgs[];
  nonce: bigint;
  /** The revealer's active chain id (0 for none) and the queued one when the open must pass it (0 otherwise). */
  activeChainId: bigint;
  nextChainId: bigint;
  /**
   * The most the buyer agrees to prepay for the reveal (`max_crank_lamports`): the
   * `Config.params.cr_settle_lamports` read before signing, so that a raise between that read and
   * the landing refuses the open (`CrankFeeAboveMax`) instead of charging more than shown.
   */
  maxCrankLamports: bigint;
}

/**
 * The highest reveal fee Fade Swap ever lets a buyer agree to, lamports: Fade's bound on what
 * governance may raise its crank fees to (Fade's spec, `CRANK_FEE`: at most 1,000,000 lamports).
 */
export const MAX_REVEAL_FEE_LAMPORTS = 1_000_000n;

/**
 * `open_entry` on the commit-reveal route for a buyer acting as his own integrator, app share 0:
 * the 13 declared accounts, then the share account unless it collapses, the revealer's state, its
 * active chain, the queued chain when given, and SlotHashes. The authority and the funder collapse
 * into the payer, the recipient into `funder_usdc`.
 */
export const buildSelfIntegratedOpen = async (o: SelfIntegratedOpen): Promise<Instruction> => {
  if (o.maxCrankLamports < 0n || o.maxCrankLamports > MAX_REVEAL_FEE_LAMPORTS) throw new Error(`open_entry: a reveal fee limit of ${o.maxCrankLamports} lamports is outside [0, ${MAX_REVEAL_FEE_LAMPORTS}]`);
  const programAddress = o.programAddress ?? FADE_PROGRAM_ADDRESS;
  const { integrator, entry } = await selfIntegratedAddresses(o.buyer, o.nonce, programAddress);
  const [eventAuthority] = await findEventAuthorityPda(programAddress);
  const [revealerState] = await findRevealerStatePda(0, programAddress);
  const [config] = await findConfigPda({ programAddress });
  const [vault] = await findVaultPda({ programAddress });
  const [vaultUsdc] = await findVaultUsdcPda({ programAddress });
  const chain = o.activeChainId === 0n ? undefined : (await findHashChainPda(o.activeChainId, 0, programAddress))[0];
  const nextChain = o.nextChainId === 0n ? undefined : (await findHashChainPda(o.nextChainId, 0, programAddress))[0];
  const share = shareAccountRole(o.shareAccount, o.buyerUsdc, o.protocolTreasury);
  const present =
    (share.inTail ? bit('shareAccount') : 0) |
    bit('revealerState') | (chain ? bit('chain') : 0) | (nextChain ? bit('nextChain') : 0) | bit('slotHashes');
  return getOpenEntryInstruction(
    {
      payer: createNoopSigner(o.buyer),
      funderUsdc: o.buyerUsdc,
      config,
      vault,
      integrator,
      protocolTreasury: o.protocolTreasury,
      vaultUsdc,
      entry,
      usdcMint: o.usdcMint,
      eventAuthority,
      program: programAddress,
      shareAccount: share.inTail ? o.shareAccount : undefined,
      revealerState,
      chain,
      nextChain,
      slotHashes: SLOT_HASHES_SYSVAR,
      cost: o.cost,
      rewardTable: o.rewardTable,
      appShareBps: 0,
      nonce: o.nonce,
      route: ROUTE_COMMIT_REVEAL,
      roles: share.roles | RECIPIENT_FUNDER_USDC,
      present,
      maxCrankLamports: o.maxCrankLamports,
    },
    { programAddress },
  );
};

export type ParsedOpenEntry = {
  data: OpenEntryInstructionData;
  declared: {
    payer: Address;
    funderUsdc: Address;
    config: Address;
    vault: Address;
    integrator: Address;
    protocolTreasury: Address;
    vaultUsdc: Address;
    entry: Address;
    usdcMint: Address;
    tokenProgram: Address;
    systemProgram: Address;
    eventAuthority: Address;
    program: Address;
  };
  tail: Partial<Record<TailRole, Address>>;
};

const DECLARED_NAMES = [
  'payer',
  'funderUsdc',
  'config',
  'vault',
  'integrator',
  'protocolTreasury',
  'vaultUsdc',
  'entry',
  'usdcMint',
  'tokenProgram',
  'systemProgram',
  'eventAuthority',
  'program',
] as const;

const startsWith = (data: ReadonlyUint8Array, prefix: ReadonlyUint8Array) =>
  data.length >= prefix.length && prefix.every((b, i) => data[i] === b);

export const isOpenEntry = (ix: { programAddress: Address; data?: ReadonlyUint8Array }, programAddress: Address = FADE_PROGRAM_ADDRESS) =>
  ix.programAddress === programAddress && !!ix.data && startsWith(ix.data, OPEN_ENTRY_DISCRIMINATOR);

/** `open_entry` read back through its `present` mask; throws on any other shape. */
export const parseOpenEntry = (ix: { programAddress: Address; accounts?: readonly AccountMeta[]; data?: ReadonlyUint8Array }): ParsedOpenEntry => {
  if (!ix.data || !startsWith(ix.data, OPEN_ENTRY_DISCRIMINATOR)) throw new Error('not an open_entry');
  const data = getOpenEntryInstructionDataDecoder().decode(ix.data);
  const accounts = ix.accounts ?? [];
  const tailRoles = OPEN_ENTRY_TAIL.filter((_, i) => data.present & (1 << i));
  if (data.present >> OPEN_ENTRY_TAIL.length) throw new Error('open_entry: unknown bits in present');
  if (accounts.length !== OPEN_ENTRY_DECLARED + tailRoles.length)
    throw new Error(`open_entry: ${accounts.length} accounts, the mask says ${OPEN_ENTRY_DECLARED + tailRoles.length}`);
  const declared = Object.fromEntries(DECLARED_NAMES.map((n, i) => [n, accounts[i].address])) as ParsedOpenEntry['declared'];
  const tail = Object.fromEntries(tailRoles.map((r, i) => [r, accounts[OPEN_ENTRY_DECLARED + i].address]));
  return { data, declared, tail };
};

