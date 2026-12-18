#!/usr/bin/env bash
# Update the current checkout on this machine. Never pull or change branches.
set -euo pipefail
cd "$(dirname "$0")"
if [[ "${1:-}" != --check && "${1:-}" != --help ]]; then
  (cd server && npm install --no-fund --no-audit --silent --ignore-scripts)
fi
exec node server/update.mjs "$@"
