#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

mkdir -p .tmp-runtime
export TMPDIR="$PWD/.tmp-runtime"

if ! command -v bun >/dev/null 2>&1; then
  echo "Error: 'bun' is not installed or not on PATH." >&2
  echo "Install Bun from [https://bun.sh](https://bun.sh) (e.g., curl -fsSL [https://bun.sh/install](https://bun.sh/install) | bash) and try again." >&2
  exit 1
fi

echo "Checking for updates on GitHub..."
bun scripts/auto-update.ts --startup || true

echo "Starting Antigravity Brain Control Panel on [http://127.0.0.1:20129](http://127.0.0.1:20129) ..."
exec bun scripts/control-panel.ts
