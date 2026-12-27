#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${MEMORYLITE_REPO:-https://github.com/Achivily/MemoryLite.git}"
INSTALL_DIR="${MEMORYLITE_INSTALL_DIR:-$HOME/.local/share/memorylite}"

echo "Installing MemoryLite..."

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js >= 22.16.0 is required. Install it from https://nodejs.org" >&2
  exit 1
fi

NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]")
NODE_MINOR=$(node -p "process.versions.node.split('.')[1]")
if [ "$NODE_MAJOR" -lt 22 ] || { [ "$NODE_MAJOR" -eq 22 ] && [ "$NODE_MINOR" -lt 16 ]; }; then
  echo "Error: Node.js $(node -v) detected, but MemoryLite requires Node.js >= 22.16.0 (for built-in SQLite FTS5)." >&2
  exit 1
fi

if ! command -v git >/dev/null 2>&1; then
  echo "Error: git is required." >&2
  exit 1
fi

mkdir -p "$(dirname "$INSTALL_DIR")"
if [ -d "$INSTALL_DIR/.git" ]; then
  echo "Updating existing installation in $INSTALL_DIR..."
  git -C "$INSTALL_DIR" pull --ff-only
else
  echo "Cloning MemoryLite into $INSTALL_DIR..."
  git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
fi

cd "$INSTALL_DIR"
npm install --no-audit --no-fund
npm run build
npm link

echo ""
echo "MemoryLite installed successfully!"
echo "Next steps:"
echo "  memorylite init"
echo "  memorylite import --apply   # migrate existing MCP configs (creates backup)"
echo "  memorylite sync"
