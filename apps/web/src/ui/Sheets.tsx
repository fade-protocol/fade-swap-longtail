import type { Wallet } from '@wallet-standard/base';
import { setSimSettings, useSimSettings, type SimDelay, type SimOutcome } from '../engine/simSettings';
import { SHAPES, oddsFor, rewardFor } from '../engine/rewards';
import { usdc, type EntryPlan } from '../engine/entryPlan';
import { DEVNET } from '../engine/devnet/network';
import { claimDevnetUsdc } from '../devnet/faucet';
import { useState } from 'react';
import { money, moneyDown, oddsText } from '../format';
import { inShell } from '../shell/shell';
import { walletRows } from '../wallet/walletRows';
import { Sheet } from './Sheet';

interface WalletSheetProps {
  wallets: readonly Wallet[];
  connecting: boolean;
  error: string | null;
  onPick: (wallet: Wallet) => void;
  onClose: () => void;
}

export const WalletSheet = ({ wallets, connecting, error, onPick, onClose }: WalletSheetProps) => (
  <Sheet title="Connect a wallet" onClose={onClose}>
    {wallets.length === 0 && (
      <p className="sheet-note">
        No Solana wallet found here. On Android, open this page in Chrome with Phantom, Solflare or Seed Vault installed. On a
        computer, add the Phantom or Solflare extension.
      </p>
    )}
    {walletRows(wallets, inShell()).map(({ wallet: w, title, sub, detected }) => (
      <button key={w.name} className="row" disabled={connecting} onClick={() => onPick(w)}>
        <span className="row-icon">
          <img src={w.icon} alt="" />
        </span>
        <span className="row-text">
          <span className="row-title">{title}</span>
          <span className="row-sub">{sub}</span>
        </span>
        {detected && <span className="row-tag">Detected</span>}
      </button>
    ))}
    {connecting && <p className="sheet-note">Approve the connection in your wallet.</p>}
    {error && <p className="sheet-note warn">{error}</p>}
    <p className="sheet-terms">
      By connecting a wallet, you agree to the <a href="/terms">Terms of Use</a> and the <a href="/privacy">Privacy Policy</a>.
    </p>
  </Sheet>
);

const OUTCOMES: { id: SimOutcome; label: string }[] = [
  { id: 'comesBack', label: 'Rewarded' },
  { id: 'noReturn', label: 'No reward' },
  { id: 'realOdds', label: 'Real odds' },
];

const DELAYS: { id: SimDelay; label: string }[] = [
  { id: 'instant', label: 'Instant' },
  { id: 'seconds', label: 'A few seconds' },
];

interface SimSheetProps {
  onResetBalances: () => void;
  onClose: () => void;
}

export const SimSheet = ({ onResetBalances, onClose }: SimSheetProps) => {
  const sim = useSimSettings();
  return (
    <Sheet title="Simulation" onClose={onClose}>
      <p className="sheet-note">
        This build is simulated: prices come from Jupiter, balances, the swap and its result are simulated. Your wallet only
        signs a message: no transaction is sent.
      </p>
      <div className="field-label" id="sim-outcome">
        Next result
      </div>
      <div className="segmented" role="group" aria-labelledby="sim-outcome">
        {OUTCOMES.map((o) => (
          <button key={o.id} aria-pressed={sim.outcome === o.id} onClick={() => setSimSettings({ outcome: o.id })}>
            {o.label}
          </button>
        ))}
      </div>
      <div className="field-label" id="sim-delay">
        Result arrives
      </div>
      <div className="segmented" role="group" aria-labelledby="sim-delay">
        {DELAYS.map((d) => (
          <button key={d.id} aria-pressed={sim.delay === d.id} onClick={() => setSimSettings({ delay: d.id })}>
            {d.label}
          </button>
        ))}
      </div>
      <div className="field-label">Simulated balances</div>
      <button className="secondary-button" onClick={onResetBalances}>
        Reset balances
      </button>
    </Sheet>
  );
};

interface HowItWorksSheetProps {
  usd: number | null;
  plan: EntryPlan | null;
  proofUrl: string | null;
  onClose: () => void;
}

export const HowItWorksSheet = ({ usd, plan, proofUrl, onClose }: HowItWorksSheetProps) => {
  const base = usd ?? 100;
  return (
    <Sheet title="How rewards work" onClose={onClose}>
      <p className="sheet-note">
        Every swap carries a Fade reward entry that costs 1% of the swap's value. That cost is paid in USDC from your wallet in the
        same transaction, and it is shown on its own line before you sign. Fade Swap keeps none of it. Your swap can come back, sent to
        your wallet in USDC. You keep the tokens you receive either way, and there is nothing to claim.
      </p>
      <p className="sheet-note">Pick how it can come back. Every option has the same cost and the same average value.</p>
      <table className="odds-table">
        <thead>
          <tr>
            <th scope="col">Share</th>
            <th scope="col">On {money(base)} USD</th>
            <th scope="col">Odds</th>
          </tr>
        </thead>
        <tbody>
          {SHAPES.map((s) => {
            const offer = plan?.offers.find((o) => o.shape === s.id);
            return (
              <tr key={s.id}>
                <td>{s.longLabel}</td>
                <td>
                  {offer && !offer.fits
                    ? offer.open
                      ? `${money(rewardFor(usdc(offer.maxSwap), s))} USDC (swaps up to ${moneyDown(usdc(offer.maxSwap))} USD)`
                      : 'Not available right now'
                    : `${money(rewardFor(base, s))} USDC`}
                </td>
                <td>1 in {oddsText(offer?.odds ?? oddsFor(s))}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="sheet-note">
        Each share is available up to a swap size that follows the size of Fade&apos;s vault. Above it, the swap takes the largest share
        that fits. You can swap any token Fade Swap can move; when a token carries a risk (not verified on Jupiter, flagged,
        little liquidity, a high transfer fee), the app says so when you pick it.
        {proofUrl && (
          <>
            {' '}
            <a href={proofUrl} target="_blank" rel="noopener noreferrer">
              See the proof
            </a>
            .
          </>
        )}
      </p>
    </Sheet>
  );
};

interface DevnetSheetProps {
  owner: string | null;
  onClose: () => void;
}

/** Devnet builds only: what runs, the wallet check, and devnet USDC. */
export const DevnetSheet = ({ owner, onClose }: DevnetSheetProps) => {
  const [note, setNote] = useState<string | null>(null);
  return (
    <Sheet title="Devnet" onClose={onClose}>
      <p className="sheet-note">
        This build runs on Solana devnet. Each swap is one real devnet transaction: the swap, against Fade Swap&apos;s devnet pool of
        USDC and dSOL, and its Fade entry together. Devnet tokens have no value. Jupiter does not run on devnet.
      </p>
      <a className="secondary-button" href="/wallet-check">
        Wallet check
      </a>
      <button
        className="secondary-button"
        disabled={!owner}
        onClick={async () => {
          if (!owner) return;
          setNote('Asking…');
          setNote(await claimDevnetUsdc(owner));
        }}
      >
        Get devnet USDC
      </button>
      {!owner && <p className="sheet-note">Connect a wallet to get devnet USDC. It also needs a little devnet SOL.</p>}
      {note && <p className="sheet-note">{note}</p>}
      <p className="sheet-note">
        Program {DEVNET.program}. Results from Fade&apos;s devnet keeper.
      </p>
    </Sheet>
  );
};
