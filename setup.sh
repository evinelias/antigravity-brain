#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

if ! command -v bun >/dev/null 2>&1; then
  echo "[setup][error] 'bun' is required but was not found in PATH." >&2
  echo "Install Bun from https://bun.sh and re-run ./setup.sh" >&2
  exit 1
fi

exec bun run scripts/setup.ts "$@"
