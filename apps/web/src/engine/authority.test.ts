// signAsAuthority's read-back (docs/architecture.md §5, "After signing"): whatever the signing
// library hands back, the bytes to send are the wallet's message and signatures as checked with T's
// slot filled, or nothing. A signing step that changed the message, or another signature, on the
// way (a library upgrade that re-serializes, say) is caught here, and its bytes are never sent.
import { describe, expect, it, vi } from 'vitest';
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  getTransactionDecoder,
  getTransactionEncoder,
  partiallySignTransaction,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Blockhash,
  type SignatureBytes,
} from '@solana/kit';
import { signAsAuthority } from './authority';
import type { WalletChecked } from './verify';

/** What the signing step does wrong, if anything, on top of signing. */
const fault = vi.hoisted(() => ({ kind: null as null | 'message' | 'other-signature' }));
vi.mock('@solana/kit', async (importOriginal) => {
  const real = await importOriginal<typeof import('@solana/kit')>();
  return {
    ...real,
    partiallySignTransaction: async (...args: Parameters<typeof real.partiallySignTransaction>) => {
      const signed = await real.partiallySignTransaction(...args);
      if (fault.kind === 'message') {
        const m = new Uint8Array(signed.messageBytes);
        m[m.length - 1]! ^= 1;
        return { ...signed, messageBytes: m };
      }
      if (fault.kind === 'other-signature') {
        const [first] = Object.keys(signed.signatures);
        return { ...signed, signatures: { ...signed.signatures, [first!]: new Uint8Array(64).fill(9) as SignatureBytes } };
      }
      return signed;
    },
  };
});

const SYSTEM = address('11111111111111111111111111111111');

/** A v1 transfer from T to the buyer, both signers, signed by the buyer only: as a wallet returns it, checked. */
const returned = async () => {
  const buyer = await generateKeyPairSigner();
  const T = await generateKeyPairSigner();
  const data = new Uint8Array(12);
  new DataView(data.buffer).setUint32(0, 2, true);
  const tx = compileTransaction(
    pipe(
      createTransactionMessage({ version: 1 }),
      (m) => setTransactionMessageFeePayer(buyer.address, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: '4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM' as Blockhash, lastValidBlockHeight: 100n }, m),
      (m) => setTransactionMessageConfig({ computeUnitLimit: 30_000, loadedAccountsDataSizeLimit: 1_000_000, priorityFeeLamports: 0n }, m),
      (m) =>
        appendTransactionMessageInstructions(
          [{ programAddress: SYSTEM, accounts: [{ address: T.address, role: AccountRole.WRITABLE_SIGNER }, { address: buyer.address, role: AccountRole.WRITABLE }], data }],
          m,
        ),
    ),
  );
  const wire = new Uint8Array(getTransactionEncoder().encode(await partiallySignTransaction([buyer.keyPair], tx)));
  const checked = { wire, messageBytes: new Uint8Array(tx.messageBytes) } as WalletChecked;
  return { T, checked };
};

describe('signAsAuthority reads back what it signed: the message and the other signatures as checked, or nothing', () => {
  it('signs: the wallet’s bytes, T’s slot filled', async () => {
    fault.kind = null;
    const { T, checked } = await returned();
    const both = await signAsAuthority(checked, T.keyPair, T.address);
    expect(both).not.toBeNull();
    const sent = getTransactionDecoder().decode(both!);
    expect(Buffer.from(sent.messageBytes).equals(Buffer.from(checked.messageBytes))).toBe(true);
    expect(sent.signatures[T.address]).not.toBeNull();
  });

  it('a signing step that changed the message: nothing to send', async () => {
    const { T, checked } = await returned();
    fault.kind = 'message';
    try {
      expect(await signAsAuthority(checked, T.keyPair, T.address)).toBeNull();
    } finally {
      fault.kind = null;
    }
  });

  it('a signing step that changed the wallet’s signature: nothing to send', async () => {
    const { T, checked } = await returned();
    fault.kind = 'other-signature';
    try {
      expect(await signAsAuthority(checked, T.keyPair, T.address)).toBeNull();
    } finally {
      fault.kind = null;
    }
  });
});
