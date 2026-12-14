// The wallet check (docs/architecture.md M1): on devnet, asks the connected wallet to sign a
// harmless memo and a real Fade entry, each in the v1 format (SIMD-0385) and in v0, sends what it
// signed, and records per wallet whether it signs, what it changed, and its error text. The
// "Two signers" cases build what every live swap now is (docs/architecture.md §5): a transaction
// that also requires a key the page holds (an ephemeral authority), simulated unsigned first, the
// wallet signing first with that key's slot empty and the page's key last, over the message the
// wallet returned once it passed the live swap's own check (`verifyWalletFirst`,
// docs/spikes/2026-11-30-wallet-second-signer.md). The founders run it with Phantom, Solflare,
// Backpack and the Seeker's wallet; "Copy the report" gives the lines for
// docs/spikes/<date>-wallet-v1.md.
import { useState } from 'react';
import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createSolanaRpc,
  createTransactionMessage,
  getBase58Decoder,
  getBase64Decoder,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  getTransactionEncoder,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  verifySignature,
  generateKeyPairSigner,
  AccountRole,
  type Address,
  type Base64EncodedWireTransaction,
  type Instruction,
  type KeyPairSigner,
  type Signature,
  type SignatureBytes,
  type TransactionMessage,
} from '@solana/kit';
import type { Wallet, WalletAccount } from '@wallet-standard/base';
import { computeUnitLimit, computeUnitPrice, memo, LOADED_ACCOUNTS_DATA_LIMIT } from '../engine/compose';
import { toBase, usdc } from '../engine/entryPlan';
import { DEVNET } from '../engine/devnet/network';
import { prepareEntry } from '../engine/devnet/prepare';
import { followEntry } from '../engine/fade/follow';
import { signAsAuthority } from '../engine/authority';
import { verifySigned, verifyWalletFirst, type BudgetFloors } from '../engine/verify';
import { capabilitiesOf, errorText, signAndSendWithWallet, signWithWallet } from '../wallet/transactions';
import { shortAddress } from '../format';
import { useWallet } from '../wallet/useWallet';
import { MWA_WALLET_NAME, walletRows } from '../wallet/walletRows';
import { inShell } from '../shell/shell';
import { claimDevnetUsdc } from './faucet';

export type TestId = 'memo-v0' | 'memo-v1' | 'entry-v0' | 'entry-v1' | 'signers2-v1' | 'signers2-v0';
/** "Sign and send" with a second signer: the page's key signs after the wallet, so the wallet cannot send. */
export const TWO_SIGNERS_SEND = 'not asked: the page’s key signs after the wallet, so the wallet cannot send this one';
export type Method = 'sign' | 'signAndSend';

export interface Run {
  test: TestId;
  method: Method;
  at: string;
  signed: boolean;
  /** What the wallet returned against what was built. */
  returned: 'same' | 'changed' | null;
  error: string | null;
  signature: string | null;
  status: string | null;
  bytes: number | null;
  note: string | null;
}

export interface CheckTest {
  id: TestId;
  label: string;
  version: 0 | 1;
  entry: boolean;
  second?: boolean;
}

export const TESTS: readonly CheckTest[] = [
  { id: 'memo-v1', label: 'Memo, v1', version: 1, entry: false },
  { id: 'memo-v0', label: 'Memo, v0', version: 0, entry: false },
  { id: 'entry-v1', label: 'Fade entry, v1', version: 1, entry: true },
  { id: 'entry-v0', label: 'Fade entry, v0', version: 0, entry: true },
  { id: 'signers2-v1', label: 'Two signers, v1', version: 1, entry: false, second: true },
  { id: 'signers2-v0', label: 'Two signers, v0', version: 0, entry: false, second: true },
];

/** The lamports the wallet's account lends the page's key and gets back in the same transaction. */
const SECOND_SIGNER_LOAN = 1_000_000n;
const transfer = (from: Address, to: Address, lamports: bigint): Instruction => {
  const data = new Uint8Array(12);
  const v = new DataView(data.buffer);
  v.setUint32(0, 2, true);
  v.setBigUint64(4, lamports, true);
  return {
    programAddress: address('11111111111111111111111111111111'),
    accounts: [
      { address: from, role: AccountRole.WRITABLE_SIGNER },
      { address: to, role: AccountRole.WRITABLE },
    ],
    data,
  };
};

const rpc = createSolanaRpc(DEVNET.rpcUrl);
const b64 = getBase64Decoder();
const bs58 = (bytes: Uint8Array) => getBase58Decoder().decode(bytes);

const memoTransaction = async (owner: Address, version: 0 | 1, second: Address | null = null) => {
  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
  const text = `Fade Swap wallet check, v${version}, ${new Date().toISOString()}`;
  // with a second signer: the wallet's account lends the page's key some SOL, which it sends back
  const loan = second ? [transfer(owner, second, SECOND_SIGNER_LOAN), transfer(second, owner, SECOND_SIGNER_LOAN)] : [];
  const ixs = version === 0 ? [computeUnitLimit(30_000), computeUnitPrice(10_000n), memo(text), ...loan] : [memo(text), ...loan];
  const base = pipe(
    createTransactionMessage({ version }) as TransactionMessage,
    (m) => setTransactionMessageFeePayer(owner, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  );
  const message =
    version === 1
      ? setTransactionMessageConfig(
          { computeUnitLimit: 30_000, loadedAccountsDataSizeLimit: LOADED_ACCOUNTS_DATA_LIMIT, priorityFeeLamports: 300n },
          base as typeof base & { version: 1 },
        )
      : base;
  const tx = compileTransaction(message);
  return { version, wire: new Uint8Array(getTransactionEncoder().encode(tx)), messageBytes: new Uint8Array(tx.messageBytes) };
};

/**
 * The unsigned simulation of the transaction built (`sigVerify: false`), before the wallet is
 * asked, as the live swap's: it must succeed, and what it used is the least budget the wallet may
 * set in place of the page's (`BudgetFloors`).
 */
const simulateUnsigned = async (built: { wire: Uint8Array }): Promise<BudgetFloors> => {
  const { value } = await rpc
    .simulateTransaction(b64.decode(built.wire) as Base64EncodedWireTransaction, { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: false, commitment: 'confirmed' })
    .send();
  if (value.err) throw new Error(`would fail on devnet, nothing asked: ${JSON.stringify(value.err, (_, x) => (typeof x === 'bigint' ? x.toString() : x))}`);
  return { computeUnits: Number(value.unitsConsumed ?? 0n), loadedAccountsData: value.loadedAccountsDataSize ?? 0 };
};

/** The returned bytes: the owner's signature over them, and whether they are the bytes built. */
const inspect = async (wire: Uint8Array, built: Uint8Array, owner: Address) => {
  const tx = getTransactionDecoder().decode(wire);
  const sig = tx.signatures[owner];
  if (!sig) return { ok: false, same: false, why: 'no signature from this account' };
  const ok = await verifySignature(await getPublicKeyFromAddress(owner), sig as SignatureBytes, tx.messageBytes);
  const m = new Uint8Array(tx.messageBytes);
  const same = m.length === built.length && m.every((b, i) => b === built[i]);
  return { ok, same, why: ok ? null : 'the signature does not verify' };
};

const statusOnce = async (sig: string) => {
  await new Promise((r) => setTimeout(r, 6_000));
  const { value } = await rpc.getSignatureStatuses([sig as Signature]).send();
  const s = value[0];
  if (!s) return 'not seen yet';
  return s.err ? `failed: ${JSON.stringify(s.err, (_, x) => (typeof x === 'bigint' ? x.toString() : x))}` : (s.confirmationStatus ?? 'processed');
};

const platform = () => {
  const ua = navigator.userAgent;
  if (/Android/i.test(ua)) return /wv\)/.test(ua) ? 'Android WebView' : 'Android';
  if (/iPhone|iPad/i.test(ua)) return 'iOS';
  return /Mac/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'other';
};

export const report = (wallet: Wallet, account: WalletAccount, runs: Run[]) => {
  const c = capabilitiesOf(wallet);
  const lines = [
    `Wallet: ${wallet.name === MWA_WALLET_NAME ? 'Mobile Wallet Adapter' : wallet.name} ${c.version}, ${platform()}, account ${shortAddress(account.address)}`,
    `Declared: signTransaction ${c.signTransaction ? c.signTransaction.join(', ') : 'no'}; signAndSendTransaction ${c.signAndSendTransaction ? c.signAndSendTransaction.join(', ') : 'no'}; chains ${c.chains.join(', ')}`,
    ...runs.map(
      (r) =>
        `${r.test} ${r.method}: ${r.signed ? 'signed' : 'not signed'}` +
        `${r.returned ? `, returned ${r.returned}` : ''}${r.bytes ? `, ${r.bytes} bytes` : ''}` +
        `${r.signature ? `, ${r.signature}` : ''}${r.status ? `, ${r.status}` : ''}${r.note ? `, ${r.note}` : ''}${r.error ? `, error: ${r.error}` : ''}`,
    ),
  ];
  return lines.join('\n');
};

/**
 * One test of the wallet check, from the transaction it builds to its status on devnet: never
 * throws, every failure is the record's error. Its only network is the devnet RPC and, for an entry,
 * Fade's keeper API.
 */
export const runCheck = async (wallet: Wallet, account: WalletAccount, test: CheckTest, method: Method): Promise<Run> => {
  const record: Run = { test: test.id, method, at: new Date().toISOString(), signed: false, returned: null, error: null, signature: null, status: null, bytes: null, note: null };
  try {
    // inside the try: an address @solana/kit refuses is the record's error too
    const owner = address(account.address);
    let built: { version: 0 | 1; wire: Uint8Array; messageBytes: Uint8Array };
    let entryCheck: ((signed: Uint8Array) => Promise<string | null>) | null = null;
    let entry: Address | null = null;
    let second: KeyPairSigner | null = null;
    if (test.entry) {
      const p = await prepareEntry(rpc, owner, { value: toBase(100), shape: 'tenth', version: test.version });
      if (!p.ok) throw new Error(p.refusal === 'belowMinimum' ? 'below the minimum cost' : `no entry can open now: ${p.detail}`);
      if ((p.state.buyerUsdcAmount ?? 0n) < p.plan.cost) throw new Error(`hold ${usdc(p.plan.cost)} devnet USDC first`);
      built = p.composed;
      entry = p.entry;
      record.bytes = p.composed.bytes;
      entryCheck = async (signed) => {
        const v = await verifySigned(signed, p.composed, p.expected);
        return v.ok ? null : `${v.code} (${v.reason})`;
      };
    } else {
      // a second signer signs after the wallet, which cannot send what it does not hold
      if (test.second && method === 'signAndSend') throw new Error(TWO_SIGNERS_SEND);
      second = test.second ? await generateKeyPairSigner() : null;
      built = await memoTransaction(owner, test.version, second?.address ?? null);
      record.bytes = built.messageBytes.length;
    }
    // a second signer: simulated unsigned before the wallet is asked, as every live swap
    const floors = second ? await simulateUnsigned(built) : null;
    if (method === 'signAndSend') {
      const sig = await signAndSendWithWallet(wallet, account, built.wire, DEVNET.chain);
      record.signed = true;
      record.signature = bs58(sig);
    } else {
      const signed = await signWithWallet(wallet, account, built.wire, DEVNET.chain);
      record.signed = true;
      const seen = await inspect(signed, built.messageBytes, owner);
      record.returned = seen.same ? 'same' : 'changed';
      if (!seen.ok) throw new Error(seen.why ?? 'bad signature');
      const refused = entryCheck ? await entryCheck(signed) : null;
      if (refused) throw new Error(`not sent: ${refused}`);
      let toSend = signed;
      if (second && floors) {
        // what the wallet did with the page key's slot, handed to it empty; then the live swap's
        // own check, and the page's key signs the message returned, as it is, or nothing is sent
        const slots = getTransactionDecoder().decode(signed).signatures;
        const left = slots[second.address];
        record.note = `second signer's slot ${left === undefined ? 'gone' : left === null ? 'left empty' : 'filled by the wallet'}, ${Object.keys(slots).length} slots`;
        const v = await verifyWalletFirst(signed, built, { buyer: owner, authority: second.address }, floors);
        if (!v.ok) throw new Error(`not sent: ${v.code}`);
        const both = await signAsAuthority(v.checked, second.keyPair, second.address);
        if (!both) throw new Error('not sent: the page key could not sign');
        toSend = both;
      }
      const wire64 = b64.decode(toSend) as Base64EncodedWireTransaction;
      record.signature = await rpc.sendTransaction(wire64, { encoding: 'base64', preflightCommitment: 'confirmed' }).send();
    }
    record.status = await statusOnce(record.signature!);
    if (entry && record.status && !record.status.startsWith('failed')) {
      const result = await followEntry(DEVNET.apiUrl, owner, entry, { tries: 12 });
      record.note = result ? `entry ${result.end.kind}` : 'entry result not in the history yet';
    }
  } catch (e) {
    record.error = errorText(e);
  }
  return record;
};

export const WalletCheck = () => {
  const w = useWallet();
  const [runs, setRuns] = useState<Run[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [faucet, setFaucet] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const caps = w.wallet ? capabilitiesOf(w.wallet) : null;

  const run = async (test: CheckTest, method: Method) => {
    if (!w.wallet || !w.account) return;
    setBusy(`${test.id}-${method}`);
    const record = await runCheck(w.wallet, w.account, test, method);
    setRuns((r) => [...r, record]);
    setBusy(null);
  };

  const copy = async () => {
    if (!w.wallet || !w.account) return;
    await navigator.clipboard.writeText(report(w.wallet, w.account, runs)).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 2_000);
  };

  return (
    <section className="check">
      <h1 className="hero-title">Wallet check</h1>
      <p className="sheet-note">
        Devnet only. Each test asks your wallet to sign one transaction, then sends it on devnet: a memo, or a real Fade entry of 1 devnet
        USDC. It records whether the wallet signs the v1 format and the v0 format, and its error text.
      </p>

      {!w.wallet || !w.account ? (
        <div className="check-wallets">
          {w.wallets.length === 0 && <p className="sheet-note warn">No Solana wallet found on this page.</p>}
          {walletRows(w.wallets, inShell()).map(({ wallet: x, title }) => (
            <button key={x.name} className="row" disabled={w.connecting} onClick={() => w.connect(x).catch(() => undefined)}>
              <span className="row-icon">
                <img src={x.icon} alt="" />
              </span>
              <span className="row-text">
                <span className="row-title">{title}</span>
                <span className="row-sub">Connect</span>
              </span>
            </button>
          ))}
          {w.error && <p className="sheet-note warn">{w.error}</p>}
        </div>
      ) : (
        <>
          <div className="receipt">
            <div>
              <span>Wallet</span>
              <span>
                {w.wallet.name} {caps?.version}
              </span>
            </div>
            <div>
              <span>Account</span>
              <span>{shortAddress(w.account.address)}</span>
            </div>
            <div>
              <span>Signs (declared)</span>
              <span>{caps?.signTransaction ? caps.signTransaction.join(', ') : 'no signTransaction'}</span>
            </div>
            <div>
              <span>Signs and sends (declared)</span>
              <span>{caps?.signAndSendTransaction ? caps.signAndSendTransaction.join(', ') : 'no'}</span>
            </div>
          </div>

          <div className="check-tests">
            {TESTS.map((t) => (
              <div key={t.id} className="check-test">
                <span className="row-title">{t.label}</span>
                <span className="check-actions">
                  <button className="secondary-button small" disabled={busy !== null} onClick={() => run(t, 'sign')}>
                    {busy === `${t.id}-sign` ? 'Waiting…' : 'Sign'}
                  </button>
                  {!t.second && (
                    <button className="secondary-button small" disabled={busy !== null} onClick={() => run(t, 'signAndSend')}>
                      {busy === `${t.id}-signAndSend` ? 'Waiting…' : 'Sign and send'}
                    </button>
                  )}
                </span>
              </div>
            ))}
          </div>

          <button
            className="secondary-button"
            disabled={busy !== null}
            onClick={async () => {
              setFaucet('Asking…');
              setFaucet(await claimDevnetUsdc(w.account!.address));
            }}
          >
            Get devnet USDC
          </button>
          {faucet && <p className="sheet-note">{faucet}</p>}

          {runs.length > 0 && (
            <>
              <ol className="check-runs">
                {runs.map((r, i) => (
                  <li key={i} className={r.error ? 'warn' : undefined}>
                    <strong>
                      {r.test} {r.method === 'sign' ? 'sign' : 'sign and send'}
                    </strong>
                    : {r.signed ? 'signed' : 'not signed'}
                    {r.returned === 'changed' && ', the wallet changed the transaction'}
                    {r.status && `, ${r.status}`}
                    {r.note && `, ${r.note}`}
                    {r.error && `, ${r.error}`}
                    {r.signature && (
                      <>
                        {' '}
                        <a href={DEVNET.explorer(r.signature)} target="_blank" rel="noopener noreferrer">
                          View
                        </a>
                      </>
                    )}
                  </li>
                ))}
              </ol>
              <button className="main-button" onClick={copy}>
                {copied ? 'Copied' : 'Copy the report'}
              </button>
            </>
          )}
          <button className="link-button" onClick={() => w.disconnect()}>
            Disconnect
          </button>
        </>
      )}
    </section>
  );
};

