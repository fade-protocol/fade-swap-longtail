#!/usr/bin/env bash
# Run by .husky/pre-push before the gate, with git's pre-push input on stdin: one line per ref,
# `<local ref> <local sha> <remote ref> <remote sha>`. The gate tests the checkout, so every commit
# pushed must be HEAD (a tag must point at HEAD); a push of another branch is refused rather than
# passed on the current checkout's result. A deletion (local sha all zeros) pushes no commit.
# Tested by scripts/gate.test.mjs.
set -euo pipefail

head=$(git rev-parse --verify HEAD)
zero=0000000000000000000000000000000000000000
status=0
while read -r local_ref local_sha _remote_ref _remote_sha; do
  [ -n "${local_sha:-}" ] || continue
  [ "$local_sha" = "$zero" ] && continue
  commit=$(git rev-parse --verify --quiet "${local_sha}^{commit}" || true)
  if [ "$commit" != "$head" ]; then
    echo "pre-push: $local_ref is $local_sha, not HEAD ($head). The gate tests the checkout: check out what you push, then push it." >&2
    status=1
  fi
done
exit "$status"
