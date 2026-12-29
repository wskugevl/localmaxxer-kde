#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "${LMX_ROOT:-$(dirname "$0")/..}" && pwd)"
SHARE="${XDG_DATA_HOME:-$HOME/.local/share}"
INSTALL_DIR="${LMX_INSTALL_DIR:-$SHARE/LocalMaxxer/app}"
RES_DIR="$INSTALL_DIR/resources"
ENGINE_SRC="$ROOT/engine/target/release/lmx-engine"

[ -x "$INSTALL_DIR/localmaxxer" ] || {
  echo "Installed app not found at $INSTALL_DIR/localmaxxer." >&2
  echo "Run scripts/package-linux.sh and install.sh first." >&2
  exit 1
}
[ -f "$ROOT/app/dist/main/main.js" ] || {
  echo "App build missing ($ROOT/app/dist/main/main.js). Run: npm --prefix app run build" >&2
  exit 1
}
[ -x "$ENGINE_SRC" ] || {
  echo "Engine build missing ($ENGINE_SRC). Run: cargo build --release --manifest-path engine/Cargo.toml" >&2
  exit 1
}

app_stage=""
eng_stage=""
script_stage=""
uninstall_stage=""
icon_stage=""

cleanup() {
  if [ ! -e "$RES_DIR/app" ] && [ -e "$RES_DIR/app.prev" ]; then
    mv "$RES_DIR/app.prev" "$RES_DIR/app" || true
  fi
  if [ -n "$app_stage" ]; then rm -rf "$app_stage"; fi
  if [ -n "$eng_stage" ]; then rm -f "$eng_stage"; fi
  if [ -n "$script_stage" ]; then rm -f "$script_stage"; fi
  if [ -n "$uninstall_stage" ]; then rm -f "$uninstall_stage"; fi
  if [ -n "$icon_stage" ]; then rm -f "$icon_stage"; fi
}
trap cleanup EXIT

mkdir -p "$RES_DIR/engine" "$RES_DIR/scripts"

# 1. Sync Electron app resources atomically
app_stage="$RES_DIR/.app.sync.$$"
rm -rf "$app_stage"
mkdir -p "$app_stage"
node -e '
  const p = require(process.argv[1]);
  const keep = ["name", "productName", "version", "description", "author", "license", "main", "desktopName", "updateRepo"];
  const o = {};
  for (const k of keep) if (p[k] !== undefined) o[k] = p[k];
  require("fs").writeFileSync(process.argv[2], JSON.stringify(o, null, 2) + "\n");
' "$ROOT/app/package.json" "$app_stage/package.json"
cp -r "$ROOT/app/dist" "$ROOT/app/ui" "$ROOT/app/assets" "$app_stage/"

rm -rf "$RES_DIR/app.prev"
if [ -e "$RES_DIR/app" ]; then
  mv "$RES_DIR/app" "$RES_DIR/app.prev"
fi
mv "$app_stage" "$RES_DIR/app"
app_stage=""
rm -rf "$RES_DIR/app.prev"

# 2. Sync Rust engine atomically (safe even if currently running)
eng_stage="$RES_DIR/engine/.lmx-engine.sync.$$"
cp "$ENGINE_SRC" "$eng_stage"
strip "$eng_stage" 2>/dev/null || true
chmod 755 "$eng_stage"
"$eng_stage" simulate 6.8 16 272 45 13 >/dev/null
mv -f "$eng_stage" "$RES_DIR/engine/lmx-engine"
eng_stage=""

# 3. Sync helper scripts, uninstaller, and icon atomically
for helper in wakeword-helper.py kde-screencast-helper.py; do
  if [ -f "$ROOT/scripts/$helper" ]; then
    script_stage="$RES_DIR/scripts/.$helper.sync.$$"
    install -m 755 "$ROOT/scripts/$helper" "$script_stage"
    mv -f "$script_stage" "$RES_DIR/scripts/$helper"
    script_stage=""
  fi
done

if [ -f "$ROOT/uninstall.sh" ]; then
  uninstall_stage="$INSTALL_DIR/.uninstall.sh.sync.$$"
  install -m 755 "$ROOT/uninstall.sh" "$uninstall_stage"
  mv -f "$uninstall_stage" "$INSTALL_DIR/uninstall.sh"
  uninstall_stage=""
fi

icon_dir="$SHARE/icons/hicolor/256x256/apps"
if [ -f "$ROOT/app/assets/icon.png" ] && [ -d "$icon_dir" ]; then
  icon_stage="$icon_dir/.localmaxxer.png.sync.$$"
  install -m 644 "$ROOT/app/assets/icon.png" "$icon_stage"
  mv -f "$icon_stage" "$icon_dir/localmaxxer.png"
  icon_stage=""
fi

version="$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$ROOT/app/package.json" | head -1)"
echo "Synced LocalMaxxer $version to $INSTALL_DIR"
if pgrep -f "$INSTALL_DIR/localmaxxer" >/dev/null 2>&1; then
  echo "Note: LocalMaxxer is currently running — restart it to load the updated build."
fi
