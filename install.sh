#!/usr/bin/env bash
set -euo pipefail

REPO_URL="https://github.com/evinelias/antigravity-brain.git"
INSTALL_DIR="${ANTIGRAVITY_BRAIN_DIR:-$HOME/antigravity-brain}"

log_step() {
  printf '\033[1;36m[antigravity-brain]\033[0m %s\n' "$1"
}

log_ok() {
  printf '\033[1;32m[antigravity-brain]\033[0m %s\n' "$1"
}

log_err() {
  printf '\033[1;31m[antigravity-brain] ERROR:\033[0m %s\n' "$1" >&2
}

print_missing_prereq_help() {
  local missing_list="$1"
  log_err "Missing required prerequisite(s): ${missing_list}"
  case "$(uname -s)" in
    Darwin)
      printf 'Install with Homebrew:\n  brew install git node\n' >&2
      ;;
    Linux)
      printf 'Install on Debian/Ubuntu:\n  sudo apt-get update && sudo apt-get install -y git nodejs npm\n' >&2
      printf 'Or with Homebrew:\n  brew install git node\n' >&2
      ;;
    *)
      printf 'Install git and Node.js (>= 20), then re-run this installer.\n' >&2
      ;;
  esac
  exit 1
}

log_step "Starting Antigravity Brain installer..."
log_step "Install directory: ${INSTALL_DIR}"

# 1. Check git and node
MISSING_PREREQS=()
if command -v git >/dev/null 2>&1; then
  log_ok "git detected ($(git --version))."
else
  MISSING_PREREQS+=("git")
fi

if command -v node >/dev/null 2>&1; then
  log_ok "node detected ($(node --version))."
else
  MISSING_PREREQS+=("node")
fi

if [ "${#MISSING_PREREQS[@]}" -gt 0 ]; then
  print_missing_prereq_help "${MISSING_PREREQS[*]}"
fi

# 2. Check or install bun
if [ -d "$HOME/.bun/bin" ]; then
  export PATH="$HOME/.bun/bin:$PATH"
fi

if command -v bun >/dev/null 2>&1; then
  log_ok "bun detected ($(bun --version))."
else
  log_step "bun not found. Installing via https://bun.sh/install..."
  curl -fsSL https://bun.sh/install | bash
  export PATH="$HOME/.bun/bin:$PATH"
  if ! command -v bun >/dev/null 2>&1; then
    log_err "bun was installed, but is not available on PATH. Add \$HOME/.bun/bin to PATH and re-run."
    exit 1
  fi
  log_ok "bun installed ($(bun --version))."
fi

# 3. Clone or update repository
if [ -d "${INSTALL_DIR}/.git" ]; then
  log_step "Existing repository found. Pulling latest changes..."
  git -C "$INSTALL_DIR" pull --ff-only
  log_ok "Repository updated."
elif [ -d "$INSTALL_DIR" ] && [ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null)" ]; then
  log_err "Directory '${INSTALL_DIR}' already exists and is not a git repository. Set ANTIGRAVITY_BRAIN_DIR to a different path."
  exit 1
else
  log_step "Cloning ${REPO_URL} into ${INSTALL_DIR}..."
  git clone "$REPO_URL" "$INSTALL_DIR"
  log_ok "Repository cloned."
fi

# 4. Install dependencies and run setup
cd "$INSTALL_DIR"
log_step "Installing dependencies (bun install)..."
bun install

log_step "Running setup (bun run setup)..."
bun run setup

log_ok "Antigravity Brain installation complete!"
