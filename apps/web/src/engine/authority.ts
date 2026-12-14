// The swap authority's signature (docs/architecture.md §5, "After signing"). T, the page's own key
// for one swap, signs last: after the wallet, over the message the wallet returned and
// `verifyWalletFirst` passed, as it is. That is the order Phantom documents for a transaction with
// several signers ("have Phantom sign first, then collect the other signatures on the transaction
// Phantom returns"; "keep the wallet-returned message unchanged after signing"), and the one that
// lets a wallet simulate, and so show, what it signs. Shared by the live engine and the devnet wallet
// check's two-signer cases.
import { getPublicKeyFromAddress, getTransactionDecoder, getTransactionEncoder, partiallySignTransaction, verifySignature, type Address, type ReadonlyUint8Array } from '@solana/kit';
import type { WalletChecked } from './verify';

const sameBytes = (a: ReadonlyUint8Array | null | undefined, b: ReadonlyUint8Array | null | undefined) => (!a || !b ? a === b : a.length === b.length && a.every((x, i) => x === b[i]));

/**
 * The bytes to send: the wallet's own, as checked, with T's signature in T's slot and nothing else
 * changed. Null when the bytes are not those the check passed (another message, T's slot not
 * empty), or T's signature does not verify over their message (a key that is not T's).
 */
export const signAsAuthority = async (checked: WalletChecked, key: CryptoKeyPair, authority: Address): Promise<Uint8Array | null> => {
  let tx;
  try {
    tx = getTransactionDecoder().decode(checked.wire);
  } catch {
    return null;
  }
  // T signs the message the check read, never another, and only into its own empty slot
  if (!sameBytes(tx.messageBytes, checked.messageBytes) || tx.signatures[authority] !== null) return null;
  const signed = await partiallySignTransaction([key], tx).catch(() => null);
  const t = signed?.signatures[authority];
  if (!signed || !t || !(await verifySignature(await getPublicKeyFromAddress(authority), t, checked.messageBytes))) return null;
  const wire = new Uint8Array(getTransactionEncoder().encode(signed));
  // read back: the same message, every other signature as the wallet returned it
  const back = getTransactionDecoder().decode(wire);
  if (!sameBytes(back.messageBytes, checked.messageBytes)) return null;
  for (const [who, sig] of Object.entries(tx.signatures)) if (who !== authority && !sameBytes(back.signatures[who as Address], sig)) return null;
  return wire;
};
