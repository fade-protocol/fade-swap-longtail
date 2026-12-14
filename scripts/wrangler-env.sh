#!/usr/bin/env bash
# Runs one wrangler command on one of Fade Swap's own Workers, never on the template.
#
#   scripts/wrangler-env.sh <devnet|mainnet> <wrangler command and its arguments>
#   scripts/wrangler-env.sh mainnet-dark deploy [--dry-run --outdir <dir> --message <m> --tag <t>]
#   scripts/wrangler-env.sh web-devnet <deploy|versions|deployments> [arguments]
#
#   scripts/wrangler-env.sh mainnet deploy --dry-run --outdir /tmp/swap-dry   (no login needed; a
#                                                       relative path is relative to apps/api)
#   scripts/wrangler-env.sh mainnet secret put RPC_UPSTREAM_URL               (a founder, from a file)
#   scripts/wrangler-env.sh mainnet deploy                                    (a maintainer)
#   scripts/wrangler-env.sh web-devnet deploy                                 (after pnpm build:devnet)
#
# Why: the top level of apps/api/wrangler.jsonc is a template (swapback-api, paused, no route). A
# `wrangler deploy` or `wrangler secret put` typed without `--env` makes that Worker, in the
# Cloudflare account Fade's own Workers share. This script always passes `--env` and `--config`
# itself, runs only on the Workers it names below, and refuses any argument that would choose
# another Worker, configuration, assets directory, route or variable (`--env`, `-e`, `--config`,
# `-c`, `--name`, `--script-name`, `--cwd`, `--assets`, `--site`, `--route`, `--routes`,
# `--domain`, `--var`, `--define`, `--keep-vars`, `--dispatch-namespace`, `--`).
#
# A devnet `deploy` or `versions upload|deploy` (not a dry run) is refused unless env devnet's one
# route is the custom domain swap-api-devnet.fade.finance, never swap.fade.finance
# (apps/api/scripts/check-devnet-routes.mjs).
#
# A mainnet `deploy` or `versions upload` (not a dry run) publishes apps/web/dist: it is refused
# unless that directory holds a deployable mainnet build whose hosts match the Worker's
# configuration and the route is set (apps/api/scripts/check-site.mjs).
#
# `mainnet-dark` is env mainnet's Worker (swapback-api-mainnet) deployed before the opening, reachable
# nowhere: `deploy` only, refused (not a dry run) unless env mainnet has no route at all, workers.dev
# and preview URLs are off, SWAP_PAUSED is "true" and apps/web/dist is a deployable mainnet build for
# its origin (apps/api/scripts/check-site.mjs --dark). It lets the founders deploy the real Worker
# and put its secrets before swap.fade.finance answers (docs/mainnet-values.md). Once the route is
# uncommented it is refused, and `mainnet deploy` is the only deploy.
#
# `web-devnet` is the devnet demo, the Worker swapback-devnet: static files only (apps/web/dist, the
# devnet build), configured by apps/web/wrangler.devnet.jsonc, which has no environment, so the
# script passes `--config` alone. It runs `deploy`, `versions` and `deployments` only (no secret, no
# delete), refuses the same arguments, and refuses a `deploy` or `versions upload|deploy` (not a dry
# run) unless that configuration serves only static files from swapback-devnet, on workers.dev and
# the one custom domain swap-devnet.fade.finance, and apps/web/dist is
# a clean devnet build with no mainnet value (apps/web/scripts/check-devnet-site.mjs).
#
# SWAP_WRANGLER_CMD overrides the command run (default: pnpm exec wrangler), for tests.
set -euo pipefail

usage() {
  echo "usage: scripts/wrangler-env.sh <devnet|mainnet|mainnet-dark|web-devnet> <wrangler command...>" >&2
  exit 2
}

[ "$#" -ge 2 ] || usage
env_name=$1
shift

# the Worker each environment is, as apps/api/wrangler.jsonc (or, for web-devnet,
# apps/web/wrangler.devnet.jsonc) names it (apps/api/test/deploy.test.mjs)
case "$env_name" in
  devnet) worker=swapback-api-devnet ;;
  mainnet | mainnet-dark) worker=swapback-api-mainnet ;;
  web-devnet) worker=swapback-devnet ;;
  *)
    echo "wrangler-env: unknown environment '$env_name': devnet, mainnet, mainnet-dark or web-devnet (the top level is a template)" >&2
    exit 2
    ;;
esac

dry_run=false
for arg in "$@"; do
  case "$arg" in
    --env | --env=* | -e | -e* | --config | --config=* | -c | -c* | --name | --name=* | --script-name | --script-name=* | --cwd | --cwd=* | \
      --assets | --assets=* | --site | --site=* | --route | --route=* | --routes | --routes=* | --domain | --domain=* | \
      --var | --var=* | --define | --define=* | --keep-vars | --keep-vars=* | --dispatch-namespace | --dispatch-namespace=* | --)
      echo "wrangler-env: '$arg' is refused: the Worker, its configuration, assets, routes and variables are apps/api/wrangler.jsonc's" >&2
      exit 2
      ;;
    --dry-run) dry_run=true ;;
  esac
done

# web-devnet: a fixed set of commands, flags and positional values, so that no script, secret,
# binding or other Worker can be named (a `deploy <script>` would give the demo a script)
if [ "$env_name" = web-devnet ]; then
  refuse_web() {
    echo "wrangler-env: '$1' is refused on web-devnet: deploy [--dry-run --outdir --message --tag], versions list|view|upload|deploy, deployments list|status" >&2
    exit 2
  }
  case "$1 ${2:-}" in
    "deploy "*) skip=1 ids=false ;;
    "versions list" | "versions upload" | "deployments list" | "deployments status") skip=2 ids=false ;;
    "versions view" | "versions deploy") skip=2 ids=true ;;
    *) refuse_web "$1 ${2:-}" ;;
  esac
  rest=("${@:skip+1}")
  i=0
  while [ "$i" -lt "${#rest[@]}" ]; do
    a=${rest[$i]}
    case "$a" in
      --dry-run | --json | --yes | -y) ;;
      --outdir | --message | --tag)
        i=$((i + 1))
        [ "$i" -lt "${#rest[@]}" ] || refuse_web "$a"
        ;;
      --outdir=* | --message=* | --tag=*) ;;
      -*) refuse_web "$a" ;;
      *)
        # a version id, as `versions view` and `versions deploy` take it (<id> or <id>@<percent>%)
        [ "$ids" = true ] && [[ "$a" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(@[0-9]{1,3}%?)?$ ]] || refuse_web "$a"
        ;;
    esac
    i=$((i + 1))
  done
fi

# mainnet-dark: `deploy` alone, with a fixed set of flags and no positional value (no script, no
# secret, no other command: secrets go through `mainnet secret put`)
if [ "$env_name" = mainnet-dark ]; then
  refuse_dark() {
    echo "wrangler-env: '$1' is refused on mainnet-dark: deploy [--dry-run --outdir --message --tag] only" >&2
    exit 2
  }
  [ "$1" = deploy ] || refuse_dark "$1"
  rest=("${@:2}")
  i=0
  while [ "$i" -lt "${#rest[@]}" ]; do
    a=${rest[$i]}
    case "$a" in
      --dry-run) ;;
      --outdir | --message | --tag)
        i=$((i + 1))
        [ "$i" -lt "${#rest[@]}" ] || refuse_dark "$a"
        ;;
      --outdir=* | --message=* | --tag=*) ;;
      *) refuse_dark "$a" ;;
    esac
    i=$((i + 1))
  done
fi

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"

if [ "$env_name" = web-devnet ]; then
  config=apps/web/wrangler.devnet.jsonc
  named=$(node -e '
    const t = require("fs").readFileSync(process.argv[1], "utf8").replace(/^\s*\/\/.*$/gm, "");
    const c = JSON.parse(t);
    console.log(c.env === undefined ? (c.name ?? "") : "(has environments)");
  ' "$config")
  if [ "$named" != "$worker" ]; then
    echo "wrangler-env: $config names Worker '$named', not '$worker'" >&2
    exit 2
  fi
  if [ "$dry_run" = false ]; then
    case "$1 ${2:-}" in
      "deploy "* | "deploy" | "versions upload" | "versions deploy")
        node apps/web/scripts/check-devnet-site.mjs >&2 || {
          echo "wrangler-env: apps/web/dist is not a deployable devnet build for $worker: see above" >&2
          exit 2
        }
        ;;
    esac
  fi
  cd apps/api
  read -r -a wrangler <<<"${SWAP_WRANGLER_CMD:-pnpm exec wrangler}"
  echo "wrangler-env: $* on $worker of $config" >&2
  exec "${wrangler[@]}" "$@" --config ../web/wrangler.devnet.jsonc
fi

config=apps/api/wrangler.jsonc
# the wrangler environment: mainnet-dark is env mainnet, deployed while it has no route
wrangler_env=$env_name
[ "$env_name" = mainnet-dark ] && wrangler_env=mainnet

# the name in the configuration is the one this script expects: a renamed environment is refused
named=$(node -e '
  const t = require("fs").readFileSync(process.argv[1], "utf8").replace(/^\s*\/\/.*$/gm, "");
  const c = JSON.parse(t);
  console.log(c.env?.[process.argv[2]]?.name ?? "");
' "$config" "$wrangler_env")
if [ "$named" != "$worker" ]; then
  echo "wrangler-env: env '$wrangler_env' of $config names Worker '$named', not '$worker'" >&2
  exit 2
fi

if [ "$env_name" = devnet ] && [ "$dry_run" = false ]; then
  case "$1 ${2:-}" in
    "deploy "* | "deploy" | "versions upload" | "versions deploy")
      node apps/api/scripts/check-devnet-routes.mjs >&2 || {
        echo "wrangler-env: env devnet of $config may not be deployed: see above" >&2
        exit 2
      }
      ;;
  esac
fi

if [ "$env_name" = mainnet-dark ] && [ "$dry_run" = false ]; then
  node apps/api/scripts/check-site.mjs --dark || {
    echo "wrangler-env: env mainnet may not be deployed dark: see above" >&2
    exit 2
  }
fi

if [ "$env_name" = mainnet ] && [ "$dry_run" = false ]; then
  case "$1 ${2:-}" in
    "deploy "* | "deploy" | "versions upload" | "versions deploy")
      node apps/api/scripts/check-site.mjs || {
        echo "wrangler-env: apps/web/dist is not a deployable mainnet build for this Worker: see above" >&2
        exit 2
      }
      ;;
  esac
fi

# wrangler is apps/api's own dependency (its lockfile version): it runs from there, so a relative
# path given to it (--outdir) is relative to apps/api
cd apps/api
read -r -a wrangler <<<"${SWAP_WRANGLER_CMD:-pnpm exec wrangler}"
echo "wrangler-env: $* on env '$wrangler_env' ($worker) of $config$([ "$env_name" = mainnet-dark ] && echo ', dark: no route')" >&2
exec "${wrangler[@]}" "$@" --env "$wrangler_env" --config wrangler.jsonc
