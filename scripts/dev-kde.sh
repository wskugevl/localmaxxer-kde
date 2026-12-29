#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export LMX_ROOT="$ROOT"

LMX_ENV_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/localmaxxer-kde/env"
if [ -f "$LMX_ENV_FILE" ]; then
  while IFS= read -r lmx_line || [ -n "$lmx_line" ]; do
    lmx_line="${lmx_line%$'\r'}"
    case "$lmx_line" in ''|'#'*) continue ;; esac
    lmx_line="${lmx_line#export }"
    lmx_key="${lmx_line%%=*}"
    [ "$lmx_key" != "$lmx_line" ] || continue
    lmx_val="${lmx_line#*=}"
    case "$lmx_val" in
      \"*\") lmx_val="${lmx_val#\"}"; lmx_val="${lmx_val%\"}" ;;
      \'*\') lmx_val="${lmx_val#\'}"; lmx_val="${lmx_val%\'}" ;;
    esac
    case "$lmx_key" in LMX_*|GEMINI_API_KEY) ;; *) continue ;; esac
    case "$lmx_key" in *[!A-Za-z0-9_]*) continue ;; esac
    eval "lmx_cur=\"\${$lmx_key:-}\""
    [ -z "$lmx_cur" ] && export "$lmx_key=$lmx_val"
  done < "$LMX_ENV_FILE"
fi

export LMX_MODELS="${LMX_MODELS:-${XDG_DATA_HOME:-$HOME/.local/share}/LocalMaxxer/models}"
export LMX_ENGINE="${LMX_ENGINE:-$ROOT/engine/target/release/lmx-engine}"

if [ ! -x "$LMX_ENGINE" ]; then
  if [ -x "$ROOT/engine/target/debug/lmx-engine" ]; then
    export LMX_ENGINE="$ROOT/engine/target/debug/lmx-engine"
  else
    echo "Error: lmx-engine not built. Run:" >&2
    echo "  LMX_GLSLANG=/usr/bin/glslang cargo build --release --manifest-path engine/Cargo.toml --offline" >&2
    exit 1
  fi
fi

if [ ! -f "$ROOT/app/dist/main/main.js" ]; then
  echo "Error: app/dist missing. Run: npm --prefix app run build" >&2
  exit 1
fi

ELECTRON_BIN="${LMX_ELECTRON:-}"
if [ -z "$ELECTRON_BIN" ]; then
  for cand in "$HOME/.local/share/LocalMaxxer/app/localmaxxer" "$(command -v electron || true)"; do
    if [ -n "$cand" ] && [ -x "$cand" ]; then
      ELECTRON_BIN="$cand"
      break
    fi
  done
fi

if [ -z "$ELECTRON_BIN" ]; then
  echo "Error: no Electron binary found." >&2
  echo "Set LMX_ELECTRON=/path/to/electron or install LocalMaxxer / electron." >&2
  exit 1
fi

OZONE_FLAGS=()
if [ -n "${WAYLAND_DISPLAY:-}" ]; then
  OZONE_FLAGS=(--ozone-platform-hint=auto --enable-transparent-visuals)
fi

SRC_DIR="$(dirname "$ELECTRON_BIN")"
BIN_NAME="$(basename "$ELECTRON_BIN")"

if [ -d "$SRC_DIR/resources/app" ] || [ -f "$SRC_DIR/resources/app.asar" ]; then
  # Packaged Electron ignores positional app path; stage a zero-copy dev shim using our fork's app/.
  DEV_DIR="$ROOT/.dev-electron"
  mkdir -p "$DEV_DIR/resources/engine"
  for entry in "$SRC_DIR"/*; do
    base="$(basename "$entry")"
    if [ "$base" = "$BIN_NAME" ] || [ "$base" = "resources" ]; then
      continue
    fi
    ln -sfn "$entry" "$DEV_DIR/$base"
  done
  if [ ! -f "$DEV_DIR/$BIN_NAME" ] || ! cmp -s "$ELECTRON_BIN" "$DEV_DIR/$BIN_NAME"; then
    cp -f --reflink=auto "$ELECTRON_BIN" "$DEV_DIR/$BIN_NAME"
    chmod 755 "$DEV_DIR/$BIN_NAME"
  fi
  ln -sfn "$ROOT/app" "$DEV_DIR/resources/app"
  ln -sfn "$LMX_ENGINE" "$DEV_DIR/resources/engine/lmx-engine"
  RUN_BIN="$DEV_DIR/$BIN_NAME"
  RUN_ARGS=("${OZONE_FLAGS[@]}" "$@")
  MODE="packaged-shim -> $ROOT/app"
else
  RUN_BIN="$ELECTRON_BIN"
  RUN_ARGS=("${OZONE_FLAGS[@]}" "$ROOT/app" "$@")
  MODE="direct -> $ROOT/app"
fi

echo "Launching LocalMaxxer KDE"
echo "  Electron : $RUN_BIN ($MODE)"
echo "  Engine   : $LMX_ENGINE"
echo "  Models   : $LMX_MODELS"
echo "  Keymap   : ${LMX_KEYMAP:-auto}"
echo "  Flags    : ${OZONE_FLAGS[*]:-(none)}"

exec "$RUN_BIN" "${RUN_ARGS[@]}"
