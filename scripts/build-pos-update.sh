#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Gusto POS — build the program files for one POS version
#
# Produces, in $OUT_DIR (default dist-packages/pos-update):
#   program/                                 the program files of an install folder
#   gusto-pos-update-<version>.tar.gz        those files, for automatic updates
#   gusto-pos-update-<version>.tar.gz.sha256
#
# The archive never contains restaurant data: no data/, no .env, no
# node_modules/better-sqlite3. create-client-packages.sh uses program/ to
# build first-install zips; the release workflow publishes the archive.
#
#   POS_VERSION=1.2.0 ./scripts/build-pos-update.sh
#   (default: the version in apps/pos-local-server/package.json)
#   SKIP_BUILD=1  reuse existing build output
# ==============================================================================

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${OUT_DIR:-$ROOT_DIR/dist-packages/pos-update}"
VERSION="${POS_VERSION:-$(node -p "require('$ROOT_DIR/apps/pos-local-server/package.json').version")}"

if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "❌ POS version must look like 1.2.3 (got \"$VERSION\")" >&2
  exit 1
fi

if [ "${SKIP_BUILD:-}" != "1" ]; then
  echo "🔨 Building POS $VERSION..."
  cd "$ROOT_DIR"
  pnpm turbo run build --filter=@gusto/pos-ui... --filter=@gusto/kds-tv... --filter=@gusto/pos-local-server...
fi

for f in apps/pos-local-server/dist/index.js apps/pos-local-server/dist/launcher.mjs apps/pos-ui/dist/index.html apps/kds-tv/dist/index.html; do
  if [ ! -f "$ROOT_DIR/$f" ]; then
    echo "❌ Missing build output: $f" >&2
    exit 1
  fi
done

PROGRAM="$OUT_DIR/program"
rm -rf "$OUT_DIR"
mkdir -p "$PROGRAM/server/dist" "$PROGRAM/public/pos" "$PROGRAM/public/kds" "$PROGRAM/packages/db-schema/drizzle" "$PROGRAM/assets"

# Server (one bundled file) and the launcher that installs updates
cp "$ROOT_DIR/apps/pos-local-server/dist/index.js" "$PROGRAM/server/dist/index.js"
cp "$ROOT_DIR/apps/pos-local-server/dist/launcher.mjs" "$PROGRAM/server/dist/launcher.mjs"
echo '{ "type": "module" }' > "$PROGRAM/server/package.json"

# Screens served by the POS: billing at /, kitchen display at /kds
cp -R "$ROOT_DIR/apps/pos-ui/dist/." "$PROGRAM/public/pos/"
cp -R "$ROOT_DIR/apps/kds-tv/dist/." "$PROGRAM/public/kds/"

# Local database migrations (applied when the POS starts) and the bill logo
cp -R "$ROOT_DIR/packages/db-schema/drizzle/local" "$PROGRAM/packages/db-schema/drizzle/local"
cp "$ROOT_DIR/apps/pos-local-server/assets/"*.png "$PROGRAM/assets/"

cat > "$PROGRAM/package.json" << EOF
{
  "name": "gusto-pos-desktop",
  "version": "$VERSION",
  "private": true,
  "type": "module",
  "description": "Gusto POS & KDS local server",
  "main": "server/dist/launcher.mjs",
  "scripts": {
    "start": "node server/dist/launcher.mjs",
    "install-deps": "npm install --no-audit --no-fund"
  },
  "dependencies": {
    "better-sqlite3": "^11.10.0"
  }
}
EOF
echo "$VERSION" > "$PROGRAM/VERSION"

ARCHIVE="$OUT_DIR/gusto-pos-update-$VERSION.tar.gz"
# ustar keeps the archive readable by the launcher's built-in unpacker;
# COPYFILE_DISABLE stops macOS adding ._ metadata files
COPYFILE_DISABLE=1 tar --format ustar -czf "$ARCHIVE" -C "$PROGRAM" .
if command -v sha256sum > /dev/null; then
  (cd "$OUT_DIR" && sha256sum "$(basename "$ARCHIVE")" > "$(basename "$ARCHIVE").sha256")
else
  (cd "$OUT_DIR" && shasum -a 256 "$(basename "$ARCHIVE")" > "$(basename "$ARCHIVE").sha256")
fi

echo "✅ POS $VERSION"
echo "   Program files: $PROGRAM"
echo "   Update:        $ARCHIVE ($(du -h "$ARCHIVE" | cut -f1))"
echo "   SHA-256:       $(cut -d' ' -f1 < "$ARCHIVE.sha256")"
