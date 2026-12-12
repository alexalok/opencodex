#!/bin/bash
set -euo pipefail

if [ "$#" -ne 3 ]; then
  echo "Usage: install.sh EXTRACTED_FORK_PACKAGE VERSION BUN_BINARY" >&2
  echo "Use a fresh directory from the verified alexalok/opencodex release." >&2
  exit 64
fi
if ! command -v node >/dev/null || ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 18 ? 0 : 1)'; then
  echo "Node.js 18+ is required" >&2
  exit 1
fi
exec node "$(dirname "$0")/install-fork-package.mjs" "$1" "$2" "$3"
