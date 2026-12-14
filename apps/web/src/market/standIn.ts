// DISPLAY ONLY: which token's market the page shows for a token of this build.
//
// Fade Swap's devnet demo trades its own tokens (Fade's devnet USDC and dSOL, engine/devnet), which
// have no market: CoinGecko lists neither. So that the demo, and the dev server on devnet, show the
// "Know before you swap" card and the picker's prices, each devnet token reads the
// market data of the mainnet token it stands for: devnet USDC as Circle's USDC, dSOL as wrapped SOL.
// The card says so ("Mainnet SOL data") whenever a stand-in is shown.
//
// What it must never do: feed a quote, a price check, the price hint (market/Market.tsx `PriceHint`
// reads the swap's own mints, never these), eligibility, the verifier or an entry. A devnet token
// is not worth its stand-in: dSOL's pool price is its own.
//
// A mainnet bundle never holds a devnet mint (scripts/check-bundle.mjs): the table lives in a
// function reached only from a branch the bundler drops outside a devnet build.

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WSOL = 'So11111111111111111111111111111111111111112';

export interface StandIn {
  /** The mint whose market data the page shows. */
  mint: string;
  /** The stand-in's symbol, shown on the card ("Mainnet SOL data"), when it is not the token itself. */
  symbol: string | null;
}

/** The devnet tokens' mainnet stand-ins: devnet USDC (Fade's) and dSOL (Fade Swap's devnet pool). */
export const devnetStandIns = (): Readonly<Record<string, { mint: string; symbol: string }>> => ({
  // Fade's devnet USDC (engine/devnet/network.ts DEVNET.usdcMint)
  '4Bhynkq8NVXwijur3SBuyZoDzAaMpqsD1XPdTY3kCxWQ': { mint: USDC, symbol: 'USDC' },
  // dSOL (engine/devnet/pool.ts DEVNET_POOL.dsolMint)
  '8H75FNsqWgpT6y6vEqKNbczy1awm7sSsZmhzYn7i6STV': { mint: WSOL, symbol: 'SOL' },
});

/** The token whose market data stands for `mint` in this build: itself, except a devnet token in a devnet build. */
export const standInFor = (mint: string): StandIn => {
  // tested in place, so that a mainnet bundle drops the devnet table
  if (import.meta.env.VITE_FADE_NETWORK === 'devnet') {
    const s = devnetStandIns()[mint];
    if (s) return { mint: s.mint, symbol: s.symbol };
  }
  return { mint, symbol: null };
};

/** `mints` as the Worker is asked for them: each devnet token's stand-in in a devnet build. */
export const marketMints = (mints: readonly string[]): string[] => mints.map((m) => standInFor(m).mint);
