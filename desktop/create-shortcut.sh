#!/usr/bin/env bash
# Creates a Folio launcher on the desktop (Linux .desktop file or macOS .command file).
# Run from anywhere: bash folio/desktop/create-shortcut.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
command -v node >/dev/null || { echo "Install Node.js 22.13+ from https://nodejs.org/ first."; exit 1; }
[ -d node_modules ] || npm install
[ -f packages/web/dist/index.html ] || npm run build:web
NODE="$(command -v node)"
CMD="cd \"$ROOT\" && \"$NODE\" --disable-warning=ExperimentalWarning --import tsx packages/server/src/main.ts --open"
DESKTOP="${XDG_DESKTOP_DIR:-$HOME/Desktop}"
mkdir -p "$DESKTOP"
if [ "$(uname)" = "Darwin" ]; then
  printf '#!/bin/bash\n%s\n' "$CMD" > "$DESKTOP/Folio.command"
  chmod +x "$DESKTOP/Folio.command"
  echo "Created $DESKTOP/Folio.command"
else
  cat > "$DESKTOP/folio.desktop" <<DESK
[Desktop Entry]
Type=Application
Name=Folio
Comment=Light novel reader
Exec=bash -c '$CMD'
Icon=$ROOT/packages/web/public/icon.svg
Terminal=false
Categories=Office;Viewer;
DESK
  chmod +x "$DESKTOP/folio.desktop"
  echo "Created $DESKTOP/folio.desktop"
fi
