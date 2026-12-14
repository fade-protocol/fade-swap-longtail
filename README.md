# Fade Swap

A Solana swap app where every swap can come back. Each swap routes through Jupiter and carries a
Fade reward entry, paid for by a 1 % reward fee. If the entry wins, a reward of up to the swap's full
USD value comes back in USDC, automatically, with nothing to claim. Next to the swap, CoinGecko
market data and "Know before you swap" show the buyer what the token is before they sign.

- Live on Solana mainnet: https://swap.fade.finance
- Devnet demo: https://swap-devnet.fade.finance ("Know before you swap" runs there now, with
  mainnet stand-in data, see below)
- Demo video: linked from the hackathon submission
- Built for the CoinGecko x Superteam "Long Tail" hackathon (1 to 15 December 2026)

> Not audited. Fade's vault and Fade Swap had an internal review only. Swap amounts you can
> afford to lose.

## Contents

- [What it does](#what-it-does)
- [Know before you swap](#know-before-you-swap)
- [CoinGecko: market data next to the swap](#coingecko-market-data-next-to-the-swap)
- [CoinGecko API endpoints used](#coingecko-api-endpoints-used)
- [How it is built](#how-it-is-built)
- [Run it locally](#run-it-locally)
- [Know before you swap on localhost](#know-before-you-swap-on-localhost)
- [Tests](#tests)
- [API keys](#api-keys)
- [Repository layout](#repository-layout)
- [Attribution](#attribution)
- [License](#license)

## What it does

1. Connect a Solana wallet (Wallet Standard on the web, Mobile Wallet Adapter on Android/Seeker).
2. Pick a pair and an amount. The quote comes from Jupiter, and one line says what can come back,
   for example "+25 USDC, 1 in 26 chance". You pick the reward share (10, 25, 50 or
   100 % of the swap); every share has the same expected value.
3. Before signing, the "Know before you swap" card shows what the token you receive is: its
   market, its liquidity and who holds it.
4. Sign one transaction: the Jupiter swap, the 1 % reward fee and the opening of the Fade entry,
   all atomic. If the entry is refused, the swap reverts with it.
5. The result shows on the same screen once Fade resolves it, and stays in the history.

## Know before you swap

A short card about the token you are about to receive, beside the swap on a wide screen and
below the receive box on a phone. It is built for the long tail: a token CoinGecko does not price
yet still gets its on-chain price, liquidity and holders from CoinGecko's on-chain (GeckoTerminal)
data.

What it shows:

- **Price and 24 h change.** CoinGecko's aggregated price when it has one. Otherwise the on-chain
  price of the token's pools, marked "On-chain price".
- **A one-day sparkline** of the price.
- **Market cap** (the fully diluted valuation when no market cap is known), **Liquidity** (USD
  held in the token's pools), **24 h volume** and **Holders** (wallets holding the token).
- **Top 10 holders**: the share of the supply the ten largest holders hold, as a bar. From 50 %
  the bar turns amber with "Concentrated supply. Advice only."
- **GT score**: GeckoTerminal's 0 to 100 score of the token's pools, transactions and holders.
- **Since your quote**: if the market price moves 0.5 % or more while the same quote is on screen,
  the card says by how much.
- The token's name, logo and "Verified" check come from Jupiter's token list, never from CoinGecko.
  The short mint address is always shown.
- "Data by Coingecko API", linked to coingecko.com, under the numbers.

The card opens and closes (its closed summary keeps liquidity and the top 10 share). It rises in,
shows a skeleton while it loads, eases its numbers to their value, grows the holders' bar and draws
the sparkline. None of it moves under `prefers-reduced-motion`.

When an endpoint has no answer for a token, that number shows as a dash and the rest of the card
stays (a partial card). When market data is off (CoinGecko off, its key rejected, or the card
failing), the card shows only the token's name, address and Jupiter check, with "Check the address
before you swap." and no CoinGecko attribution. A rejected key adds "Market data back at 00:00 UTC."
Without a market Worker the card does not render at all.

**Display only.** Nothing on the card feeds the quote, the route, a check before signing, token
eligibility or the Fade entry: the swap screen renders it and reads nothing back. The tests listed
under [Tests](#tests) enforce this.

**Devnet stand-ins.** Fade Swap's devnet demo trades its own devnet tokens, which no market lists.
So that the demo shows real data, each devnet token reads the market data of the mainnet token it
stands for: devnet USDC reads as USDC, dSOL as wrapped SOL. The card says so ("Mainnet SOL data").
The stand-in is display only: the price hint never reads it, and a mainnet bundle holds no devnet
mint (`apps/web/src/market/standIn.ts`, checked by `scripts/check-bundle.mjs` at build time).

**Where to try it**

- Devnet demo: https://swap-devnet.fade.finance with mainnet stand-in data. Pick dSOL or USDC as
  the token to receive and the card shows wrapped SOL's or USDC's mainnet data.
- Mainnet: https://swap.fade.finance, once the release that carries it is deployed there.
  Until then mainnet shows the market rows, the picker's 24 h change and the price hint described
  below.
- Locally: see [Know before you swap on localhost](#know-before-you-swap-on-localhost).

Code: `apps/web/src/market/KnowCard.tsx` (the card), `apps/web/src/market/store.ts` (reads,
through the capabilities), `apps/web/src/market/standIn.ts` (devnet stand-ins),
`apps/api/src/coingecko/cg.ts` (`contextOf`, the on-chain calls and how they merge).

## CoinGecko: market data next to the swap

CoinGecko is a display layer next to the swap, never an input to it. It never decides token
eligibility, the quote, the route, the transaction or the reward.

Besides the "Know before you swap" card:

- Below the swap, one row per token: USD price, 24 h change, market cap and a one-day sparkline.
- In the token picker, each token's price and 24 h change.
- **Price hint**: the quote's rate is compared with CoinGecko's prices for the two tokens. At a gap of
  3 % or more either way, the screen says "Price looks off vs market". It is advisory only and never
  blocks, delays or changes a swap. Market prices older than 15 minutes are not compared. Neither
  are prices too coarsely rounded to compare within 0.5 % (`apps/web/src/market/hint.ts`). It reads
  the swap's own mints only, never a devnet stand-in, so a devnet token has no hint.
- "Data by Coingecko API", linked to coingecko.com, wherever any of it shows.

## CoinGecko API endpoints used

All on `https://pro-api.coingecko.com/api/v3` (Analyst plan), called from the Worker only:

| Endpoint | Used for |
| --- | --- |
| `GET /simple/token_price/solana?contract_addresses=<mints>&vs_currencies=usd&precision=full&include_market_cap=true&include_24hr_change=true&include_last_updated_at=true` | Price, 24 h change and market cap of SPL tokens, by mint (market rows, picker, price hint, the card's aggregated price) |
| `GET /simple/price?ids=solana&...` (same fields) | SOL and wrapped SOL |
| `GET /coins/solana/contract/<mint>/market_chart?vs_currency=usd&days=1` | One-day sparkline of an SPL token |
| `GET /coins/solana/market_chart?vs_currency=usd&days=1` | One-day sparkline of SOL |
| `GET /onchain/networks/solana/tokens/<mint>?include=top_pools` | The card: on-chain price, FDV, market cap, liquidity (total reserve), 24 h volume, and the 24 h change of the deepest pool that prices the token |
| `GET /onchain/networks/solana/tokens/<mint>/info` | The card: holders' count, the top 10 share from the holders' distribution, GT score |
| `GET /onchain/networks/solana/tokens/<mint>/top_holders?holders=10` | The card: the share the ten largest holders hold (Analyst plan) |

For the card, the token call comes first. If GeckoTerminal does not list the token, there is no
card. The aggregated price, `info` and `top_holders` then run in parallel. If one of them fails,
or answers 401/403 (the plan lacks that endpoint), its numbers are left out and the card still
answers. When `top_holders` fails, the distribution from `info` gives the top 10 share.

## How it is built

```
Browser (apps/web)
  ├─ swap engine ── quote, build ─────────────> Worker (apps/api) ──> Jupiter API
  ├─ market panel, Know before you swap
  │     └─ /v1/market/* ──────────────────────> Worker (apps/api) ──> CoinGecko Pro API
  │                                                                   (incl. /onchain, GeckoTerminal)
  ├─ read, simulate, send ────────────────────> Solana RPC (through the Worker on mainnet)
  └─ wallet: signs one transaction
Chain: Jupiter + Fade's on-chain program (open_entry, commit-reveal resolution)
```

- The page never calls CoinGecko directly. The Cloudflare Worker calls it with the key held
  server-side (header `x-cg-pro-api-key`). It reduces each answer to named numbers and passes
  on no CoinGecko name, image or link, so a visitor's IP address never reaches CoinGecko.
- The Worker serves four routes:
  - `GET /v1/market/capabilities` returns `{"features":["prices","chart","context"],"state":"on"}`
    while CoinGecko serves them. Otherwise it returns `[]` and a `state` of `off` or `key_rejected`.
    It never calls CoinGecko itself.
  - `GET /v1/market/prices?mints=<mint,...>` takes up to 50 mints.
  - `GET /v1/market/chart?mint=<mint>` returns the last 24 h as 48 points.
  - `GET /v1/market/context?mint=<mint>` returns the card's numbers (`MarketContext` in
    `apps/api/src/coingecko/provider.ts`), each `null` when unknown, or `null` when the token is
    not listed.
- The page shows only what the capabilities list. If CoinGecko is off, has no key, is over budget,
  has its key rejected or is failing, every market element is hidden (the card falls back to the
  token's address) and swaps go on unchanged.
- CoinGecko has its own budget in its own Durable Object: per minute and per UTC day for the whole
  Worker, plus a per-IP limit. Jupiter's budget is never used. After a 429 the Worker backs off for
  30 s. A 401 or 403 on a primary call means a rejected key, and the Worker stops calling until
  00:00 UTC.
- Answers are cached per isolate: prices for 1 minute, charts for 10 minutes, the card for
  5 minutes. Wrapped SOL is read as the coin `solana`.
- Code: `apps/api/src/coingecko/` (`provider.ts` is the provider interface, `cg.ts` the CoinGecko
  provider, `null.ts` the empty provider, `routes.ts` the routes) and `apps/web/src/market/`.

## Run it locally

Requirements: Node.js 22.12 or newer and pnpm 10 (`corepack enable`).

```sh
pnpm install
pnpm dev                      # the app in simulation mode: no wallet funds and no keys needed
```

Open http://localhost:5173. The simulation runs the whole flow on simulated quotes and results.
Without a market Worker, it shows no market data.

**Devnet** (real Fade program on devnet, with a devnet SPL pool standing in for Jupiter):

```sh
pnpm --filter @swapback/web dev:devnet
```

## Know before you swap on localhost

**Without a key.** The devnet dev server reads the devnet demo's Worker, which accepts
`http://localhost:5173`. The card and the market rows show mainnet stand-in data for the devnet
tokens:

```sh
pnpm --filter @swapback/web dev:devnet     # http://localhost:5173, pick dSOL or USDC to receive
```

**With your own CoinGecko key.** Run the Worker locally. Create `apps/api/.dev.vars` (git-ignored,
never commit it):

```sh
# apps/api/.dev.vars
COINGECKO_API_KEY=<your CoinGecko API key>
JUPITER_API_KEY=<your Jupiter key, optional for market data>
SIGN_TOKEN_SECRET=<32+ random characters>
```

```sh
pnpm --filter @swapback/api exec wrangler dev --env devnet     # http://localhost:8787
VITE_MARKET_API_URL=http://localhost:8787 pnpm --filter @swapback/web dev:devnet
# or the simulation:  VITE_MARKET_API_URL=http://localhost:8787 pnpm dev
```

`top_holders` needs the Analyst plan. With a plan that lacks it, the card still shows and takes
the top 10 share from `/info`.

## Tests

```sh
pnpm typecheck
pnpm test                     # unit tests on recorded answers, no key and no network needed
pnpm verify                   # the full gate: install, typecheck, tests, builds, end-to-end (Playwright, Chrome)
```

The CoinGecko tests run on recorded CoinGecko answers (`apps/api/test/fixtures/coingecko/`):

- `apps/web/src/market/isolation.test.ts`: no file of the swap engine imports the market code, only
  the swap screen and the token picker use it, every market read goes through the capabilities,
  and the page never names CoinGecko's API or its images.
- `apps/api/test/coingecko-isolation.test.mjs`: the CoinGecko folder reaches none of the swap path
  (the Jupiter proxy, its gate, the RPC proxy), and only `cg.ts` names CoinGecko's API or its key.
- `apps/api/test/coingecko.test.ts`: the routes, the budget and the card's on-chain calls (BONK and
  wrapped SOL recorded, partial answers, a plan without `top_holders`, out-of-range numbers).
- `apps/web/src/market/know.test.tsx`: every state of the card, the devnet stand-ins (display only,
  never read by the price hint), the 0.5 % and 50 % thresholds.
- `apps/web/e2e/know-before-you-swap.e2e.ts`: the card on the devnet bundle in Chrome, desktop and
  phone: on, off, key rejected, Worker down, reduced motion.

## API keys

No key is in this repository. The CoinGecko and Jupiter keys are Cloudflare Worker secrets, and a local Worker reads them from `apps/api/.dev.vars`, which git ignores
(see the example above). The gate fails if a key, keystore or environment file is tracked.

## Repository layout

| Path | What |
| --- | --- |
| `apps/web` | The app (React, Vite, `@solana/kit`), a PWA; also wrapped as an Android app for the Solana dApp Store |
| `apps/api` | Cloudflare Worker: Jupiter proxy (key server-side), quote budget, RPC proxy, CoinGecko market routes, the app's presentation settings |
| `packages/fade` | The Fade client, generated with Codama from Fade's published IDL |
| `packages/app-config` | The registry of the app's presentation settings, shared by the Worker and the app |
| `scripts` | The gate (`verify.sh`) and the guarded deploy wrapper (`wrangler-env.sh`) |

Code comments sometimes refer to internal design notes (`docs/...`). These notes are not part of
this public snapshot.

## Attribution

- Market data: **Data by Coingecko API** (https://www.coingecko.com), including CoinGecko's on-chain
  (GeckoTerminal) data.
- Swaps and token lists: Jupiter (https://jup.ag).
- Rewards: Fade (https://fade.finance).
- Token icons and names belong to their projects.

## License

All rights reserved. This repository is published so the code can be read and reviewed; it is not
released under an open-source license. The maintainers may choose one later.
