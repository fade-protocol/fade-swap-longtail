// The live reads of Fade's state (docs/architecture.md §8), on any network: right before signing,
// Config, the vault, the revealer's state, the buyer's integrator record and USDC account in one
// getMultipleAccounts, with the revealer's active chain as the quote read it (a second read only
// when the revealer moved to another chain since); while quoting, the same less the chain.
// Decoded with the generated client, every address derived from the network's program; nothing
// from an index feeds it.
import {
  fetchEncodedAccounts,
  getProgramDerivedAddress,
  getAddressEncoder,
  type Address,
  type Rpc,
  type SolanaRpcApi,
} from '@solana/kit';
import {
  ChainStatus,
  CR_RING,
  PAUSE_COMMIT_REVEAL,
  PAUSE_ENTRIES,
  PAUSE_NEW_INTEGRATORS,
  findConfigPda,
  findHashChainPda,
  findIntegratorPda,
  findRevealerStatePda,
  findVaultPda,
  getConfigDecoder,
  getHashChainDecoder,
  getIntegratorDecoder,
  getRevealerStateDecoder,
  getVaultDecoder,
  protocolShareFor,
  type Config,
  type HashChain,
  type Integrator,
  type RevealerState,
  type Vault,
} from '@swapback/fade';
import { SHAPES } from '../rewards';
import { admissionCostCap, floorBps, priceCap, tableFor, type EntryLimits } from '../entryPlan';

const ASSOCIATED_TOKEN_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL' as Address;
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' as Address;

/**
 * `owner`'s associated account of `mint` under `tokenProgram`: the legacy SPL Token program unless
 * the mint, read on chain, is Token-2022's (engine/token2022.ts). The program is one of the seeds, so
 * a mint's account under the other program is another address.
 */
export const findAta = async (owner: Address, mint: Address, tokenProgram: Address = TOKEN_PROGRAM) => {
  const e = getAddressEncoder();
  const [ata] = await getProgramDerivedAddress({
    programAddress: ASSOCIATED_TOKEN_PROGRAM,
    seeds: [e.encode(owner), e.encode(tokenProgram), e.encode(mint)],
  });
  return ata;
};

/** A token account's amount (offset 64, legacy SPL Token and Token-2022 alike), or null when it does not exist. */
export const tokenAmount = (data: Uint8Array | null): bigint | null =>
  data && data.length >= 72 ? new DataView(data.buffer, data.byteOffset).getBigUint64(64, true) : null;

export interface OpenState {
  config: Config;
  vault: Vault;
  revealer: RevealerState;
  activeChain: HashChain | null;
  integrator: Integrator | null;
  buyerUsdc: Address;
  buyerUsdcAmount: bigint | null;
  lamports: bigint;
}

const NO_REVEALER = '11111111111111111111111111111111';

/**
 * `chainHint`: the revealer's active chain as last read (the quote's `activeChainId`), read in the
 * same getMultipleAccounts as the revealer's state; used only when that state still names it,
 * otherwise the chain it names is read after it, as without a hint.
 */
export const readOpenState = async (rpc: Rpc<SolanaRpcApi>, buyer: Address, net: { program: Address; usdcMint: Address }, chainHint: bigint | null = null): Promise<OpenState> => {
  const programAddress = net.program;
  const [config] = await findConfigPda({ programAddress });
  const [vault] = await findVaultPda({ programAddress });
  const [revealer] = await findRevealerStatePda(0, programAddress);
  const [integrator] = await findIntegratorPda({ integratorAuthority: buyer }, { programAddress });
  const buyerUsdc = await findAta(buyer, net.usdcMint);
  const hinted = chainHint !== null && chainHint !== 0n ? [(await findHashChainPda(chainHint, 0, programAddress))[0]] : [];
  const accounts = await fetchEncodedAccounts(rpc, [config, vault, revealer, integrator, buyerUsdc, buyer, ...hinted]);
  const [c, v, r, i, u, b, h] = accounts;
  if (!c.exists || !v.exists || !r.exists) throw new Error('Fade is not readable on this network');
  const revealerState = getRevealerStateDecoder().decode(r.data);
  let activeChain: HashChain | null = null;
  if (revealerState.activeChainId !== 0n) {
    let a = revealerState.activeChainId === chainHint ? h : undefined;
    if (!a) {
      const [chain] = await findHashChainPda(revealerState.activeChainId, 0, programAddress);
      [a] = await fetchEncodedAccounts(rpc, [chain]);
    }
    if (a.exists) activeChain = getHashChainDecoder().decode(a.data);
  }
  return {
    config: getConfigDecoder().decode(c.data),
    vault: getVaultDecoder().decode(v.data),
    revealer: revealerState,
    activeChain,
    integrator: i.exists ? getIntegratorDecoder().decode(i.data) : null,
    buyerUsdc,
    buyerUsdcAmount: u.exists ? tokenAmount(u.data) : null,
    lamports: b.exists ? b.lamports : 0n,
  };
};

export type RouteRefusal = 'paused' | 'closed' | 'halted' | 'noChain' | 'newWallet';

/** Whether the commit-reveal route takes entries at all, from Config, the vault and the revealer. */
export const routeClosed = (config: Pick<Config, 'pauseFlags' | 'revealer'>, vault: Pick<Vault, 'crClosedSlot'>, revealer: Pick<RevealerState, 'haltSeq' | 'activeChainId' | 'queuedChainId'>): boolean =>
  !!(config.pauseFlags & (PAUSE_ENTRIES | PAUSE_COMMIT_REVEAL)) ||
  vault.crClosedSlot !== 0n ||
  config.revealer === NO_REVEALER ||
  revealer.haltSeq !== 0n ||
  (revealer.activeChainId === 0n && revealer.queuedChainId === 0n);

export interface QuoteState {
  at: number;
  /** The wallet whose record the limits were read with, null for the base tier. */
  owner: string | null;
  limits: EntryLimits;
  closed: boolean;
  /** The extra accounts asked for, in order (null when missing): the devnet pool's reserves. */
  extra: (Uint8Array | null)[];
  /** Whether the wallet has its Fade record (false before its first entry, and with no wallet). */
  hasRecord?: boolean;
  /** What each entry sets aside for its reveal (Config's `cr_settle_lamports`), lamports. */
  crankLamports?: bigint;
  /** The revealer's active chain (0 when none): the open's read asks for it with the revealer's state. */
  activeChainId?: bigint;
}

/**
 * What a quote needs from Fade in one getMultipleAccounts: Config, the vault, the revealer and,
 * once a wallet is connected, the buyer's integrator record (his own protocol share tier), plus
 * any `extra` accounts the network's swap leg prices from.
 */
export const readQuoteState = async (rpc: Rpc<SolanaRpcApi>, program: Address, owner: string | null, extra: readonly Address[] = []): Promise<QuoteState> => {
  const programAddress = program;
  const [config] = await findConfigPda({ programAddress });
  const [vault] = await findVaultPda({ programAddress });
  const [revealer] = await findRevealerStatePda(0, programAddress);
  const record = owner ? [(await findIntegratorPda({ integratorAuthority: owner as Address }, { programAddress }))[0]] : [];
  const accounts = await fetchEncodedAccounts(rpc, [config, vault, revealer, ...extra, ...record]);
  const [c, v, r] = accounts;
  if (!c.exists || !v.exists || !r.exists) throw new Error('Fade is not readable on this network');
  const more = accounts.slice(3, 3 + extra.length).map((a) => (a.exists ? new Uint8Array(a.data) : null));
  const i = owner ? accounts[3 + extra.length] : null;
  const cfg = getConfigDecoder().decode(c.data);
  const vlt = getVaultDecoder().decode(v.data);
  const rs = getRevealerStateDecoder().decode(r.data);
  const integrator = i?.exists ? getIntegratorDecoder().decode(i.data) : null;
  return {
    at: Date.now(),
    owner,
    limits: entryLimits(cfg, vlt, integrator, BigInt(Math.floor(Date.now() / 1000))),
    closed: routeClosed(cfg, vlt, rs),
    extra: more,
    hasRecord: integrator !== null,
    crankLamports: cfg.params.crSettleLamports,
    activeChainId: rs.activeChainId,
  };
};

/** Why no commit-reveal entry can open now, or null; the chains the open names otherwise. */
export const routePlan = (s: OpenState): { refusal: RouteRefusal } | { refusal: null; activeChainId: bigint; nextChainId: bigint } => {
  const flags = s.config.pauseFlags;
  if (flags & (PAUSE_ENTRIES | PAUSE_COMMIT_REVEAL)) return { refusal: 'paused' };
  if (!s.integrator && flags & PAUSE_NEW_INTEGRATORS) return { refusal: 'newWallet' };
  if (s.vault.crClosedSlot !== 0n || s.config.revealer === NO_REVEALER) return { refusal: 'closed' };
  if (s.revealer.haltSeq !== 0n) return { refusal: 'halted' };
  const a = s.activeChain;
  const assigns = s.revealer.activeChainId !== 0n && a !== null && a.status === ChainStatus.Active && a.nextIndex <= a.length;
  if (!assigns && s.revealer.queuedChainId === 0n) return { refusal: 'noChain' };
  const needsNext = a === null || a.status !== ChainStatus.Active || a.length + 1n - a.nextIndex < BigInt(CR_RING);
  return {
    refusal: null,
    activeChainId: s.revealer.activeChainId,
    nextChainId: s.revealer.queuedChainId !== 0n && needsNext ? s.revealer.queuedChainId : 0n,
  };
};

/** Fade's drawdown aftermath: the per-entry cap is halved for 48 h after the breaker's last trip. */
const DRAWDOWN_AFTERMATH_SECONDS = 48n * 3_600n;

/**
 * The entry's bounds for one buyer, from the live Config and Vault and his record (null before his
 * first entry): his own protocol share and floor, and per shape the smallest of the program's
 * bounds (`max_cost`, below `vrf_min_cost`, the per-entry cap, his integrator ceiling) and Fade's
 * price rule. `nowSeconds` is the browser's clock, for the drawdown aftermath only.
 */
export const entryLimits = (
  config: Pick<Config, 'params' | 'reserved'>,
  vault: Vault,
  integrator: Pick<Integrator, 'volumeTotal' | 'reservedLiability'> | null,
  nowSeconds: bigint,
): EntryLimits => {
  const p = config.params;
  const protocolShareBps = protocolShareFor(config, integrator?.volumeTotal ?? 0n);
  const marginBps = floorBps(p, protocolShareBps);
  const ceiling = [p.maxCost, p.vrfMinCost - 1n].reduce((a, b) => (a < b ? a : b));
  const admission = {
    assets: vault.totalAssets,
    reserved: vault.totalReservedLiability,
    openCredits: vault.openVaultCredits,
    exposureFractionBps: p.exposureFractionBps,
    censorshipBps: p.censorshipBps,
    integratorCapBps: p.integratorCapBps,
    integratorReserved: integrator?.reservedLiability ?? 0n,
    protocolShareBps,
    halved: vault.drawdownTripTs !== 0n && nowSeconds < vault.drawdownTripTs + DRAWDOWN_AFTERMATH_SECONDS,
  };
  return {
    marginBps,
    protocolShareBps,
    minCost: p.minCost,
    maxCost: Object.fromEntries(
      SHAPES.map((sh) => {
        const rule = priceCap(vault.totalAssets, sh.id);
        return [sh.id, admissionCostCap(tableFor(sh, marginBps), admission, rule < ceiling ? rule : ceiling)];
      }),
    ) as EntryLimits['maxCost'],
  };
};

/** The bounds of the open about to be signed. */
export const limitsOf = (s: OpenState): EntryLimits => entryLimits(s.config, s.vault, s.integrator, BigInt(Math.floor(Date.now() / 1000)));
