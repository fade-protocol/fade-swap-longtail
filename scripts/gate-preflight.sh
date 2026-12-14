#!/usr/bin/env bash
# The gate's first checks (scripts/verify.sh), run in the checkout's root. Tested by
# scripts/gate.test.mjs.
#
# 1. The working tree is the commit: no untracked file, no change staged or not. Every later step
#    reads the files on disk, so a file left out of the commit, or an uncommitted fix, would pass
#    the gate while the commit that lands fails. Ignored files (node_modules, dist, .wrangler) do
#    not count.
# 2. No key, keystore or environment file is tracked: `.env` and `.env.<anything>` (but
#    `.env.example`), wrangler's `.dev.vars` and `.dev.vars.<environment>` (what `wrangler dev
#    --env devnet` reads, the Worker's secrets), anything under a `keys/` directory, `*.keystore`
#    and `*.jks`. The root .gitignore ignores the same names.
set -euo pipefail

dirty=$(git status --porcelain=v1 --untracked-files=all --ignore-submodules=none)
if [ -n "$dirty" ]; then
  echo "the working tree is not the commit: commit or remove these first, the gate tests HEAD only:" >&2
  printf '%s\n' "$dirty" | sed 's/^/  /' >&2
  exit 1
fi

tracked=$(git ls-files | grep -E '(^|/)(\.env(\..*)?|\.dev\.vars(\..*)?|keys/.*|[^/]*\.(keystore|jks))$' | grep -vE '(^|/)\.env\.example$' || true)
if [ -n "$tracked" ]; then
  echo "tracked files that must stay on the machine:" >&2
  printf '%s\n' "$tracked" | sed 's/^/  /' >&2
  exit 1
fi
