// The devnet engine runs mainnet's wallet path (docs/spikes/2026-12-12-wallet-v1.md): its swap is
// composed in v1 whatever versions the wallet declares, and a wallet that did not declare v1 and
// fails to sign it is told NO_V1, as the live engine says it.
import { describe, expect, it, vi } from 'vitest';
import { generateKeyPairSigner } from '@solana/kit';
import { NO_V1, WALLET_DECLINED } from '../states';
import type { Quote } from '../types';
import { DEVNET_POOL } from './pool';

const asked: { version: 0 | 1 }[] = [];
vi.mock('./prepare', () => ({
  prepareEntry: async (_rpc: unknown, _buyer: unknown, o: { version: 0 | 1 }) => {
    asked.push({ version: o.version });
    return { ok: true, plan: { ok: true, shape: 'x26', odds: 26, cost: 1n }, state: { buyerUsdcAmount: 0n }, composed: { wire: new Uint8Array([1]) }, expected: {}, entry: 'e' };
  },
}));
vi.mock('../fade/results', async (importOriginal) => ({ ...(await importOriginal<typeof import('../fade/results')>()), planMoved: () => false }));
vi.mock('../entryPlan', async (importOriginal) => ({ ...(await importOriginal<typeof import('../entryPlan')>()), planEntry: () => ({ ok: true }) }));

const { createDevnetEngine } = await import('./engine');

const token = (mint: string, symbol: string) => ({ mint, symbol, name: symbol, decimals: 9, displayDecimals: 4, logo: null, usdPrice: 1, liquidityUsd: null, verified: true, eligible: true });

describe('the devnet engine and a wallet’s declared versions', () => {
  it('composes v1 for a wallet that declares legacy and 0 only, and reads its failure to sign as NO_V1', async () => {
    const owner = (await generateKeyPairSigner()).address;
    // dSOL in: no USDC held needed before the wallet is asked
    const quote = { pay: token(DEVNET_POOL.dsolMint, 'dSOL'), receive: token('Gh9ZwEmdLJ8DscKNTkTqPbNwLNNBjuSzaG9Vp2KGtKJr', 'USDC'), inAmount: 1, minOut: 1, value: 1_000_000n, limits: {} } as unknown as Quote;
    const e = createDevnetEngine();
    for (const [versions, error, expected] of [
      [['legacy', 0], new Error('Unexpected error'), NO_V1],
      [['legacy', 0], new Error('Not signed', { cause: { code: -3 } }), WALLET_DECLINED],
    ] as const) {
      asked.length = 0;
      const signTransaction = vi.fn(async () => {
        throw error;
      });
      const request = { owner, quote, shape: 'x26', versions, signTransaction } as unknown as Parameters<typeof e.swap>[0];
      const err = await e.swap(request, () => {}).then(
        () => null,
        (x: unknown) => x as { userMessage?: string },
      );
      expect(asked).toEqual([{ version: 1 }]);
      expect(signTransaction).toHaveBeenCalledTimes(1);
      expect(err?.userMessage).toBe(expected);
    }
  });
});
