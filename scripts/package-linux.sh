#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "${LMX_ROOT:-$(dirname "$0")/..}" && pwd)"
OUT="${LMX_OUT:-$ROOT/release}"
ELECTRON_VERSION=45.4.1
ELECTRON_ZIP="electron-v$ELECTRON_VERSION-linux-x64.zip"
ELECTRON_SHA256=e1d077c7a087d7e344350ea0c5cd2b7dc5af3d9bf7979474f38e0fc1a560b875
NAME=LocalMaxxer-linux-x64.tar.gz

[ "$(uname -s)" = Linux ] && [ "$(uname -m)" = x86_64 ] || { echo "Run this on x86_64 Linux." >&2; exit 1; }
version=$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$ROOT/app/package.json" | head -1)
echo "Packaging LocalMaxxer $version for Linux x64"

if [ -z "${LMX_SKIP_BUILD:-}" ]; then
  (cd "$ROOT/app" && npm ci --ignore-scripts && npm run build)
  if [ -z "${LMX_GLSLANG:-}" ]; then LMX_GLSLANG="$(command -v glslang || command -v glslangValidator || true)"; export LMX_GLSLANG; fi
  [ -n "$LMX_GLSLANG" ] || { echo "glslang not found: install it or set LMX_GLSLANG" >&2; exit 1; }
  (cd "$ROOT/engine" && RUSTFLAGS="${RUSTFLAGS:-} --remap-path-prefix=$HOME=~ --remap-path-prefix=$ROOT=." cargo build --release)
fi
engine="$ROOT/engine/target/release/lmx-engine"
[ -x "$engine" ] || { echo "Engine not built at $engine" >&2; exit 1; }
[ -f "$ROOT/app/dist/main/main.js" ] || { echo "App not built (app/dist missing)" >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
if [ -n "${LMX_ELECTRON_ZIP:-}" ]; then
  cp "$LMX_ELECTRON_ZIP" "$work/$ELECTRON_ZIP"
else
  cache_dir="${XDG_CACHE_HOME:-$HOME/.cache}/localmaxxer-kde"
  cached="$cache_dir/$ELECTRON_ZIP"
  if [ -f "$cached" ] && echo "$ELECTRON_SHA256  $cached" | sha256sum -c --quiet - 2>/dev/null; then
    echo "Using cached $cached"
    cp "$cached" "$work/$ELECTRON_ZIP"
  else
    mkdir -p "$cache_dir"
    curl -fsSL "https://github.com/electron/electron/releases/download/v$ELECTRON_VERSION/$ELECTRON_ZIP" -o "$cached.tmp"
    echo "$ELECTRON_SHA256  $cached.tmp" | sha256sum -c --quiet - || { rm -f "$cached.tmp"; echo "Electron download failed its checksum" >&2; exit 1; }
    mv "$cached.tmp" "$cached"
    cp "$cached" "$work/$ELECTRON_ZIP"
  fi
fi
echo "$ELECTRON_SHA256  $work/$ELECTRON_ZIP" | sha256sum -c --quiet - || { echo "Electron download failed its checksum" >&2; exit 1; }

stage="$work/LocalMaxxer"
mkdir -p "$stage"
(cd "$stage" && unzip -q "$work/$ELECTRON_ZIP")
mv "$stage/electron" "$stage/localmaxxer"
rm -f "$stage/resources/default_app.asar"

app="$stage/resources/app"
mkdir -p "$app" "$stage/resources/engine"
node -e '
  const p = require(process.argv[1]);
  const keep = ["name", "productName", "version", "description", "author", "license", "main", "desktopName", "updateRepo"];
  const o = {}; for (const k of keep) if (p[k] !== undefined) o[k] = p[k];
  require("fs").writeFileSync(process.argv[2], JSON.stringify(o, null, 2) + "\n");
' "$ROOT/app/package.json" "$app/package.json"
cp -r "$ROOT/app/dist" "$ROOT/app/ui" "$ROOT/app/assets" "$app/"
cp "$engine" "$stage/resources/engine/lmx-engine"
strip "$stage/resources/engine/lmx-engine" 2>/dev/null || true
chmod 755 "$stage/localmaxxer" "$stage/resources/engine/lmx-engine"
mkdir -p "$stage/resources/scripts"
[ -f "$ROOT/scripts/wakeword-helper.py" ] && install -m 755 "$ROOT/scripts/wakeword-helper.py" "$stage/resources/scripts/wakeword-helper.py"
[ -f "$ROOT/scripts/kde-screencast-helper.py" ] && install -m 755 "$ROOT/scripts/kde-screencast-helper.py" "$stage/resources/scripts/kde-screencast-helper.py"
[ -f "$ROOT/uninstall.sh" ] && install -m 755 "$ROOT/uninstall.sh" "$stage/uninstall.sh"

mkdir -p "$OUT"
tar -C "$work" -czf "$OUT/$NAME" LocalMaxxer
(cd "$OUT" && sha256sum "$NAME" > "$NAME.sha256")
run=LocalMaxxer-linux-x64.run
bytes=$(wc -c <"$OUT/$NAME")
sum=$(cut -d' ' -f1 "$OUT/$NAME.sha256")
sed -e "s/^PAYLOAD_BYTES=0\$/PAYLOAD_BYTES=$bytes/" -e "s/^PAYLOAD_SHA256=\$/PAYLOAD_SHA256=$sum/" "$ROOT/install.sh" >"$OUT/$run"
grep -q "^PAYLOAD_BYTES=$bytes\$" "$OUT/$run" && grep -q "^PAYLOAD_SHA256=$sum\$" "$OUT/$run" || { echo "Could not build $run from install.sh" >&2; exit 1; }
cat "$OUT/$NAME" >>"$OUT/$run"
chmod 755 "$OUT/$run"
# Checksum consumed by the in-app updater (app/src/main/update.ts): `sha256sum` format "<hex>  <name>".
(cd "$OUT" && sha256sum "$run" > "$run.sha256")
echo "Done: $OUT/$NAME ($(du -m "$OUT/$NAME" | cut -f1) MB) and $OUT/$run"
echo "SHA-256: $(cut -d' ' -f1 "$OUT/$NAME.sha256")"
echo "Upload $NAME, $NAME.sha256, $run and $run.sha256 to the GitHub release tagged v$version."
