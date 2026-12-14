// Plan B (docs/architecture.md A4): a v0 transaction for a wallet that does not sign v1, reading
// Jupiter's accounts through Jupiter's own lookup tables. Their content is read from the chain,
// never from Jupiter's answer: an answer that lied about a table's content would make the message
// name accounts the verifier never saw. Fade Swap never creates or publishes a table.
import { address, fetchEncodedAccounts, getAddressDecoder, type Address, type Rpc, type SolanaRpcApi } from '@solana/kit';
import type { LookupTables } from '../compose';

export const LOOKUP_TABLE_PROGRAM = address('AddressLookupTab1e1111111111111111111111111');
/** A table's header before its addresses (Solana's `LOOKUP_TABLE_META_SIZE`). */
const META = 56;
const ACTIVE = 0xffff_ffff_ffff_ffffn;

/** A lookup table account's addresses; null when it is not an active table. */
export const decodeLookupTable = (owner: Address, data: Uint8Array): Address[] | null => {
  if (owner !== LOOKUP_TABLE_PROGRAM || data.length < META || (data.length - META) % 32 !== 0) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (view.getUint32(0, true) !== 1 || view.getBigUint64(4, true) !== ACTIVE) return null;
  const decoder = getAddressDecoder();
  const out: Address[] = [];
  for (let at = META; at < data.length; at += 32) out.push(decoder.decode(data.subarray(at, at + 32)));
  return out;
};

/** The tables' content as on chain, in one read; throws when one is missing or not active. */
export const readLookupTables = async (rpc: Rpc<SolanaRpcApi>, tables: readonly Address[]): Promise<LookupTables> => {
  if (tables.length === 0) return {};
  const accounts = await fetchEncodedAccounts(rpc, [...tables]);
  const out: LookupTables = {};
  for (const [i, a] of accounts.entries()) {
    const list = a.exists ? decodeLookupTable(a.programAddress, new Uint8Array(a.data)) : null;
    if (!list) throw new Error(`lookup table ${tables[i]} is not an active table`);
    out[tables[i]] = list;
  }
  return out;
};
