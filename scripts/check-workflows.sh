#!/usr/bin/env bash
# Checks this repository's GitHub workflows against its security rules (listed in
# check-workflows.mjs). Offline: needs only bash and node, before any npm install.
# Usage: scripts/check-workflows.sh [workflows-dir]
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec node "$here/check-workflows.mjs" "${1:-$here/../.github/workflows}"
