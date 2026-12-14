// One devnet transaction, ready for the wallet: Fade's devnet program, its USDC and Fade Swap's
// devnet share account, for the app's engine, the wallet check and the devnet script.
import type { Address, Rpc, SolanaRpcApi } from '@solana/kit';
import { prepareOpen, type PrepareOptions, type Prepared } from '../fade/prepare';
import { DEVNET } from './network';

export type { Prepared, SwapSide } from '../fade/prepare';
export { COMPUTE_UNITS, MICRO_LAMPORTS } from '../fade/prepare';

export const prepareEntry = (rpc: Rpc<SolanaRpcApi>, buyer: Address, o: PrepareOptions): Promise<Prepared> => prepareOpen(rpc, DEVNET, buyer, o);
