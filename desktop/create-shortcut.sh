#!/usr/bin/env bash
# Creates a Folio launcher on the desktop (Linux .desktop file or macOS .command file).
# Run from anywhere: bash folio/desktop/create-shortcut.sh [--local-only]
#   --local-only   only this computer can open Folio (no phone access, no password)
# Re-run after updating Folio (git pull): it reinstalls and rebuilds when needed.
set -euo pipefail
LOCAL_ONLY=0
[ "${1:-}" = "--local-only" ] && LOCAL_ONLY=1
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
command -v node >/dev/null || { echo "Install Node.js 22.13+ from https://nodejs.org/ first."; exit 1; }
CURRENT="$(git rev-parse HEAD 2>/dev/null || stat -c %Y package-lock.json 2>/dev/null || stat -f %m package-lock.json)"
BUILT="$(cat data/.built-version 2>/dev/null || true)"
if [ ! -d node_modules ] || [ ! -f packages/web/dist/index.html ] || [ "$CURRENT" != "$BUILT" ]; then
  npm install
  npm run build:web
  mkdir -p data && echo "$CURRENT" > data/.built-version
fi
NODE="$(command -v node)"
HOST_ARG=""
if [ "$LOCAL_ONLY" = "0" ]; then
  HOST_ARG=" --host 0.0.0.0"
  HAS=$("$NODE" --disable-warning=ExperimentalWarning --import tsx -e "import('./packages/core/src/node.ts').then(({ openNodeDatabase }) => { const db = openNodeDatabase('data/folio.db'); const r = db.get('SELECT 1 AS ok FROM auth WHERE id = 1'); db.close(); console.log(r ? 'yes' : 'no'); })" 2>/dev/null || echo no)
  if [ "$HAS" != "yes" ]; then
    echo "Choose a password for Folio. You will type it once on your phone."
    npm run --silent password
  fi
fi
CMD="cd \"$ROOT\" && \"$NODE\" --disable-warning=ExperimentalWarning --import tsx packages/server/src/main.ts$HOST_ARG --open"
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
if [ "$LOCAL_ONLY" = "0" ]; then
  echo ""
  echo "On your phone (same Wi-Fi), open http://<this computer's address>:4300/ while Folio runs."
  echo "Folio prints the exact addresses when it starts; they are also under Settings > Security."
fi
