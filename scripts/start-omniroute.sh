#!/usr/bin/env sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
WORKSPACE_ROOT="$(CDPATH= cd -- "${SCRIPT_DIR}/.." && pwd)"
DATA_DIR="${WORKSPACE_ROOT}/.omniroute-data"
TMP_RUNTIME="${WORKSPACE_ROOT}/.tmp-runtime"

mkdir -p "${DATA_DIR}" "${TMP_RUNTIME}"

export DATA_DIR
export TEMP="${TMP_RUNTIME}"
export TMP="${TMP_RUNTIME}"
export OMNIROUTE_SERVER_HOST="127.0.0.1"
export REQUIRE_API_KEY="true"
export PORT="20128"

if [ "${INITIAL_PASSWORD:-}" = "CHANGEME" ]; then
  echo "ERROR: Refusing to start: INITIAL_PASSWORD is still set to 'CHANGEME'. Run 'omniroute setup' or set a secure INITIAL_PASSWORD before starting." >&2
  exit 1
fi

if [ -z "${INITIAL_PASSWORD:-}" ]; then
  echo "WARNING: INITIAL_PASSWORD is not set in the environment. If this is your first-time setup, run 'omniroute setup' to configure your password." >&2
fi

LOCAL_BIN="${WORKSPACE_ROOT}/tools/omniroute/node_modules/.bin/omniroute"
if [ -x "${LOCAL_BIN}" ]; then
  OMNIROUTE_BIN="${LOCAL_BIN}"
else
  OMNIROUTE_BIN="omniroute"
fi

echo "Starting OmniRoute (${OMNIROUTE_BIN}) on http://${OMNIROUTE_SERVER_HOST}:${PORT} (DATA_DIR=${DATA_DIR}, REQUIRE_API_KEY=${REQUIRE_API_KEY})..."
exec "${OMNIROUTE_BIN}" --no-open
