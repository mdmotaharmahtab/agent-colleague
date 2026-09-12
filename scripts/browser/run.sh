#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
node_bin="$repo_root/.tools/node-v22.23.2-linux-x64/bin"

if [[ ! -x "$node_bin/node" || ! -x "$node_bin/npm" ]]; then
  echo "Node 22 runtime is missing at $node_bin" >&2
  exit 1
fi
if [[ ! -d "$repo_root/tools/browser/node_modules/puppeteer-core" ]]; then
  echo "Browser tool dependencies are missing. Install tools/browser/package-lock.json with Node 22." >&2
  exit 1
fi

export PATH="$node_bin:$PATH"

command_name="${1:-status}"
if [[ $# -gt 0 ]]; then
  shift
fi

case "$command_name" in
  start|status|screenshot|operate|prove|stop)
    exec npm --prefix "$repo_root/tools/browser" run "$command_name" -- "$@"
    ;;
  test)
    exec npm --prefix "$repo_root/tools/browser" test -- "$@"
    ;;
  *)
    echo "Usage: scripts/browser/run.sh {start|status|screenshot|operate|prove|stop|test} [arguments]" >&2
    exit 2
    ;;
esac
