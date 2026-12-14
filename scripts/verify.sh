#!/usr/bin/env bash
# The gate. No CI runs it: `pnpm verify` and the pre-push hook (.husky/pre-push) do, so a push that
# reaches main has passed every step below on the pusher's machine.
# Every step runs and must pass: there is no skip variable, and a step that fails stops the gate
# with its exit code. The gate needs no secret, no key and no network: the install is offline, the
# tests run on recorded answers, the end-to-end suite aborts and fails any request off the app's
# origin, and the Worker bundles are dry runs.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
# Run as a git hook, the gate inherits git's repository variables (GIT_DIR, GIT_INDEX_FILE...). From
# a worktree GIT_DIR is absolute, so a test that ran git in a temporary directory would act on this
# repository instead. The gate finds the checkout from the working directory alone.
unset $(git rev-parse --local-env-vars)
export WRANGLER_SEND_METRICS=false
# Values a shell may carry that would change what is built or checked: the gate builds what is
# committed (the mainnet values come from apps/web/mainnet-values.json only, docs/mainnet-values.md).
unset VITE_FADE_NETWORK MAINNET_STUB MAINNET_E2E MAINNET_VALUES FADE_IDL SWAP_WRANGLER_CMD PUBLIC_URL

step() { printf '\n== %s\n' "$*"; }

step "the working tree is the commit, and no key, keystore or environment file is tracked"
bash scripts/gate-preflight.sh

step "lockfile matches package.json, offline"
pnpm install --frozen-lockfile --offline

step "the gate's own checks (scripts/gate.test.mjs)"
node --test scripts/gate.test.mjs

step "typecheck: every package"
pnpm -r typecheck

step "tests: every package (packages/fade checks the pinned IDL and the generated client first)"
pnpm -r test

step "mainnet bundle (the stub, into dist-stub) and its bundle check"
pnpm build:mainnet-stub

step "the end-to-end suite's live bundle (placeholder values, into dist-e2e) and its bundle check"
pnpm build:mainnet-e2e

step "devnet bundle (into dist, which the end-to-end suite serves too) and its bundle check"
pnpm build:devnet

step "end-to-end: the simulation (dev server), the mainnet stub (dist-stub), the live engine (dist-e2e) and the devnet bundle (dist) in Chrome, offline, on a fixed clock (apps/web/e2e)"
ports=$(node scripts/free-ports.mjs 4)
read -r SWAP_E2E_SIM_PORT SWAP_E2E_STUB_PORT SWAP_E2E_LIVE_PORT SWAP_E2E_DEVNET_PORT <<<"$ports"
export SWAP_E2E_SIM_PORT SWAP_E2E_STUB_PORT SWAP_E2E_LIVE_PORT SWAP_E2E_DEVNET_PORT
pnpm --filter @swapback/web test:e2e

step "the devnet demo's site: its configuration and the devnet bundle (apps/web/scripts/check-devnet-site.mjs)"
node apps/web/scripts/check-devnet-site.mjs

step "env devnet's route: swap-api-devnet.fade.finance only (apps/api/scripts/check-devnet-routes.mjs)"
node apps/api/scripts/check-devnet-routes.mjs

step "Worker bundles, devnet, mainnet and the devnet demo (dry runs, no deploy)"
rm -rf apps/api/.wrangler/dry-devnet apps/api/.wrangler/dry-mainnet apps/api/.wrangler/dry-web-devnet
bash scripts/wrangler-env.sh devnet deploy --dry-run --outdir .wrangler/dry-devnet
bash scripts/wrangler-env.sh mainnet deploy --dry-run --outdir .wrangler/dry-mainnet
bash scripts/wrangler-env.sh web-devnet deploy --dry-run --outdir .wrangler/dry-web-devnet

echo
echo "verify: all steps passed"
