#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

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

echo "=== LocalMaxxer KDE Doctor ==="

ENGINE=""
if [ -x "$ROOT/engine/target/release/lmx-engine" ]; then
  ENGINE="$ROOT/engine/target/release/lmx-engine"
elif [ -x "$ROOT/engine/target/debug/lmx-engine" ]; then
  ENGINE="$ROOT/engine/target/debug/lmx-engine"
fi

echo ""
echo "[1/5] Rust engine ($ENGINE)"
if [ -n "$ENGINE" ]; then
  "$ENGINE" kde-check || true
else
  echo "  MISSING (build with cargo build --release)"
fi

echo ""
echo "[2/5] Electron TypeScript build"
if [ -f "$ROOT/app/dist/main/main.js" ] && [ -f "$ROOT/app/ui/js/app.js" ]; then
  echo "  OK (app/dist & app/ui/js present)"
else
  echo "  MISSING (run: npm --prefix app run build)"
fi

echo ""
echo "[3/5] openWakeWord helper"
WW_PY="${LMX_WAKEWORD_PYTHON:-}"
if [ -z "$WW_PY" ]; then
  for cand in "$HOME/.local/share/localmaxxer/wakeword-venv/bin/python" "/usr/bin/python3"; do
    if [ -x "$cand" ]; then
      WW_PY="$cand"
      break
    fi
  done
fi
if [ -n "$WW_PY" ]; then
  echo "  Python: $WW_PY"
  "$WW_PY" "$ROOT/scripts/wakeword-helper.py" --check || true
else
  echo "  MISSING (no Python found)"
fi

echo ""
echo "[4/5] Self-hosted OpenAI endpoint (http://127.0.0.1:8080/v1/models)"
if command -v curl >/dev/null 2>&1; then
  if curl -fsS --max-time 2 http://127.0.0.1:8080/v1/models 2>/dev/null; then
    echo ""
  else
    echo "  Offline (normal when local server is stopped)"
  fi
else
  echo "  curl not available"
fi

echo ""
MODELS_DIR="${LMX_MODELS:-${XDG_DATA_HOME:-$HOME/.local/share}/LocalMaxxer/models}"
echo "[5/5] Models directory ($MODELS_DIR)"
if [ -d "$MODELS_DIR" ]; then
  if command -v lsattr >/dev/null 2>&1; then
    lsattr -d "$MODELS_DIR" || true
  else
    echo "  Exists (lsattr unavailable)"
  fi
else
  echo "  Not found: $MODELS_DIR"
fi
