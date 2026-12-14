// Devnet USDC from Fade's devnet faucet (POST /v1/faucet). The keeper answers Fade's own origins
// only, so the page reaches it server side: through the dev server's proxy in `pnpm dev:devnet`
// (vite.config.ts), and through Fade Swap's devnet API Worker in a devnet build, the deployed demo
// included (apps/api/src/faucet.ts). Devnet only; the faucet refuses every mainnet claim.
import { DEVNET } from '../engine/devnet/network';

/** Where the page asks: the dev server's proxy, or the devnet API Worker's route in a build. */
export const faucetUrl = (dev: boolean = import.meta.env.DEV): string =>
  dev ? `${DEVNET.proxiedApiUrl}/v1/faucet` : `${DEVNET.swapApiUrl}/v1/faucet`;

export const claimDevnetUsdc = async (owner: string): Promise<string> => {
  try {
    const res = await fetch(faucetUrl(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ owner }),
    });
    const body = (await res.json().catch(() => ({}))) as { usdc?: string; sol?: string; error?: string; retryAt?: number };
    if (!res.ok) return body.retryAt ? `Not now: try again at ${new Date(body.retryAt).toLocaleTimeString()}.` : `Not now: ${body.error ?? res.status}.`;
    const sol = Number(body.sol ?? 0) / 1e9;
    return `${Number(body.usdc ?? 0) / 1e6} devnet USDC sent${sol > 0 ? `, and ${sol} devnet SOL` : ''}.`;
  } catch {
    return 'The faucet cannot be reached from this page.';
  }
};
