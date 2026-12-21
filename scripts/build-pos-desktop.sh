#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Gusto POS — build the desktop app
#
#   ./scripts/build-pos-desktop.sh          Windows installer
#   ./scripts/build-pos-desktop.sh mac      this Mac, for testing
#
# One installer serves every branch: it asks for the branch on first start.
# Output: dist-packages/desktop/out/
#   POS_VERSION=1.2.0   version to build (default: apps/pos-local-server/package.json)
#   SKIP_POS_BUILD=1    reuse dist-packages/pos-update
# ==============================================================================

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET="${1:-win}"

if [ "${SKIP_POS_BUILD:-}" != "1" ]; then
  "$ROOT_DIR/scripts/build-pos-update.sh"
fi
POS_VERSION="$(tr -d '[:space:]' < "$ROOT_DIR/dist-packages/pos-update/program/VERSION")"
export POS_VERSION

cd "$ROOT_DIR/apps/pos-desktop"
node scripts/build.mjs
case "$TARGET" in
  win)
    node scripts/prepare-resources.mjs win32 x64
    pnpm exec electron-builder --config electron-builder.config.cjs --win --x64 ;;
  mac)
    ARCH="$(node -p process.arch)"
    node scripts/prepare-resources.mjs darwin "$ARCH"
    pnpm exec electron-builder --config electron-builder.config.cjs --mac "--$ARCH" ;;
  *) echo "Unknown target: $TARGET (win or mac)" >&2; exit 1 ;;
esac
