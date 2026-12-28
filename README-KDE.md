# LocalMaxxer KDE (`wskugevl/localmaxxer-kde`)

A minimal, rebase-friendly fork of [LocalMaxxer](https://github.com/LocalMaxxer/LocalMaxxer) focused on **Linux / KDE Plasma 6 Wayland**, optional hands-free local wake word (`openWakeWord`), and an **OpenAI-compatible External API** backend (self-hosted local servers and cloud providers such as Google Gemini).

> **Note:** Upstream LocalMaxxer files and build layout are kept as intact as possible, with new functionality isolated in dedicated modules and zero extra Cargo crates or npm packages.

## What's new compared to upstream LocalMaxxer

| Area | Upstream LocalMaxxer | `localmaxxer-kde` |
| --- | --- | --- |
| **Wayland input** | X11 (`XTest`/`xdotool`) + AT-SPI2 | Native `/dev/uinput` absolute pointer + keyboard (auto-detected AZERTY FR / QWERTY US via `kxkbrc` / locale) + clipboard-preserving `wl-copy`/`wl-paste` Unicode typing |
| **Safety kill-switch** | X11 / macOS | Physical `Esc × 2` (`< 0.8 s`) via `evdev` (ignoring virtual `LocalMaxxer*` devices) + blocks risky shortcuts (`ctrl+alt+f1..12`, `ctrl+alt+del`, `ctrl+alt+backspace`, `ctrl+alt+esc`, `super+l`, `ctrl+alt+l`) |
| **Window control & capture** | `wmctrl` / X11 | KWin D-Bus (`/WindowsRunner` + `kglobalaccel`) + PipeWire portal (`kde-screencast-helper.py`) / `spectacle` screenshot capture |
| **Electron overlay** | Forced `--ozone-platform=x11` | Native Ozone Wayland detection (`waylandOverlay.ts`), KWin-compatible overlay windows, native `-webkit-app-region: drag`, fullscreen glow disabled on Wayland |
| **Wake word** | Not included | Optional local `openWakeWord` ONNX listener over PipeWire (`wakeword-helper.py`), auto-pausing mic when Voice overlay opens |
| **External APIs** | Local engine only | OpenAI-compatible streaming adapter (`externalBackend.ts`) for **Self-hosted** servers (llama.cpp, LM Studio, vLLM, etc.), **Google Gemini**, or **Custom** endpoints — with vision, tool loops, reasoning (`<think>` / `reasoning_content`), `thought_signature` roundtrip, and strict local GPU VRAM exclusivity |
| **Google Gemini quotas** | Not included | Optional client-side Free Tier rate-limit pacing (`googleRateLimits.ts`): rolling `RPM`/`TPM` windows, persistent daily `RPD` (resets midnight PT), HTTP `429` retry/block handling, model picker badges. Quotas vary by account and may change over time — toggle off for paid tiers. |
| **Auto-updater safety** | Checks `LocalMaxxer/LocalMaxxer` | Points `updateRepo` to `wskugevl/localmaxxer-kde` so upstream releases never overwrite your KDE Wayland fork |

## Requirements

- **OS / Desktop:** Linux `x86_64` with **KDE Plasma 6 Wayland** (glibc ≥ 2.35, AVX2 CPU, Vulkan driver).
- **Groups:** `uinput` (for `/dev/uinput`), `input` (for physical `Esc × 2` via `evdev`), plus `video`/`render`.
- **Desktop tools:** `wl-clipboard` (`wl-copy`/`wl-paste`), `spectacle`, `kscreen-doctor`, `qdbus6` (or `qdbus`).
- **Build tools (from source):** Rust (`cargo`), Node.js (≥ 18), `glslang`, `unzip`, `curl`.

## Build & standalone install

Build the self-contained Linux bundle (`LocalMaxxer-linux-x64.tar.gz` + `.run`, bundling Electron `45.4.1`, `lmx-engine`, and KDE helper scripts):

```bash
LMX_GLSLANG=/usr/bin/glslang bash scripts/package-linux.sh
```

The Electron archive is cached at `${XDG_CACHE_HOME:-$HOME/.cache}/localmaxxer-kde/` after the first download (SHA-256 verified).

Install the built bundle without depending on any prior installation:

```bash
LMX_TARBALL=release/LocalMaxxer-linux-x64.tar.gz sh install.sh
# or run the self-extracting installer directly:
sh release/LocalMaxxer-linux-x64.run
```

## Development & diagnostics

```bash
# Build Rust engine & Electron app
LMX_GLSLANG=/usr/bin/glslang cargo test --manifest-path engine/Cargo.toml --offline
LMX_GLSLANG=/usr/bin/glslang cargo build --release --manifest-path engine/Cargo.toml --offline
npm --prefix app run typecheck && npm --prefix app run build

# Run KDE Wayland + API + wakeword test suite
node --test scripts/test-kde-suite.mjs

# Diagnose environment (engine, uinput, evdev, KWin, PipeWire, wakeword, models dir)
./scripts/doctor-kde.sh

# Launch dev build
./scripts/dev-kde.sh
```

## Optional wake word setup (`openWakeWord`)

The wake word listener is completely optional and runs locally via PipeWire (`pw-record`):

```bash
python3 -m venv ~/.local/share/localmaxxer/wakeword-venv
~/.local/share/localmaxxer/wakeword-venv/bin/pip install openwakeword onnxruntime
```

Enable it in **Settings → Voice → Wake word (openWakeWord)**. You can point to any other venv via `LMX_WAKEWORD_PYTHON`.

## Environment variables

Machine-local overrides can be stored permanently outside Git in `${XDG_CONFIG_HOME:-$HOME/.config}/localmaxxer-kde/env` (mode `0600`, one `KEY=VALUE` per line). On first install, `install.sh` automatically saves any custom `LMX_MODELS`, `LMX_WAKEWORD_PYTHON`, `LMX_PORTAL_TOKEN`, or `LMX_KEYMAP` set in your environment into that file. The `localmaxxer` launcher, `scripts/dev-kde.sh`, and `scripts/doctor-kde.sh` load it automatically (so values persist across terminals and KDE app-menu launches while explicit CLI overrides still win).

| Variable | Default | Purpose |
| --- | --- | --- |
| `LMX_KEYMAP` | `auto` | Keyboard layout for `/dev/uinput`: `auto` (reads `$XDG_CONFIG_HOME/kxkbrc`, `XKB_DEFAULT_LAYOUT`, `LANG`), `fr` (AZERTY), or `us` (QWERTY) |
| `LMX_MODELS` | `$XDG_DATA_HOME/LocalMaxxer/models` | Directory where local GGUF models are stored |
| `LMX_WAKEWORD_PYTHON` | `~/.local/share/localmaxxer/wakeword-venv/bin/python` | Custom Python interpreter with `openwakeword` installed |
| `LMX_PORTAL_TOKEN` | `$XDG_STATE_HOME/localmaxxer/portal-restore-token` | Custom PipeWire ScreenCast restore-token file |
| `GEMINI_API_KEY` | *(unset)* | Optional env fallback for the Google Gemini OpenAI-compatible preset (keys entered in Settings are stored in `settings.json` with mode `0600`) |
| `LMX_OZONE` | `auto` | Set to `x11` to force XWayland instead of native Wayland |
| `LMX_PROFILE` | *(default Electron userData)* | Override profile directory (useful for isolated dev testing) |

## Security notes

- Local API keys entered in **Settings → Model & memory** are masked in the UI (`getPublicConfig()` never returns raw keys) and written to `settings.json` with POSIX permissions `0600`.
- Unicode typing saves and restores the clipboard via `wl-paste` / `wl-copy` (max 5 MB).
- Enabling an External API automatically unloads local `lmx-engine` weights and blocks local model loading until disabled, preventing dual GPU VRAM allocation on 8 GB cards.

## Credits & license

Built on top of [LocalMaxxer/LocalMaxxer](https://github.com/LocalMaxxer/LocalMaxxer). Released under the [MIT License](LICENSE).
