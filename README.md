<p align="center">
  <img src="assets/hero.webp" width="100%" alt="LocalMaxxer running local LLM inference with Qwen 4 in Rust">
</p>

<h1 align="center">LocalMaxxer KDE</h1>

<p align="center">
  <b>Specialized Linux x86_64 · KDE Plasma 6 Wayland · AMD Radeon (Vulkan / Mesa RADV)</b> fork of <a href="https://github.com/LocalMaxxer/LocalMaxxer">LocalMaxxer</a>.<br>
  Private, offline local LLM engine &amp; desktop assistant in Rust, with optional OpenAI-compatible external APIs.
</p>

<p align="center">
  <img src="assets/social/badge-qwen.svg" alt="Qwen 4">
  <img src="assets/social/badge-deepseek.svg" alt="DeepSeek V4.1">
  <img src="assets/social/badge-rust.svg" alt="Engine: Rust">
  <img src="assets/social/badge-linux.svg" alt="Linux x64">
</p>

> [!NOTE]
> This is an opinionated fork focused exclusively on **Linux `x86_64`**, **KDE Plasma 6 Wayland**, and **AMD Radeon GPUs on Vulkan (Mesa RADV)**. Legacy multi-OS layers (other desktop platforms, X11/XTest input fallbacks, and non-AMD GPU paths) have been removed to keep the codebase lean and focused. Detailed module architecture is documented in **[README-KDE.md](README-KDE.md)**.

## Key Features

| Area | What `localmaxxer-kde` provides |
| --- | --- |
| **AMD Vulkan (RADV) engine** | Rust `lmx-engine` targeting **Mesa RADV** with pipelined **Timeline Semaphore Relay** (`mode 2`) for GPUs without `VK_AMD_device_coherent_memory` (including RDNA 4 / GFX12), `HOST_CACHED` mailbox buffers, and tighter `128 MiB` VRAM arena chunks |
| **Native Wayland desktop input** | Direct `/dev/uinput` absolute pointer and keyboard with auto-detected **AZERTY / QWERTY** layout (`kxkbrc` / `XKB_DEFAULT_LAYOUT` / locale) plus clipboard-preserving `wl-copy`/`wl-paste` Unicode typing |
| **Physical safety kill-switch** | Hardware `Esc × 2` (`< 0.8 s`) via `evdev` (ignoring virtual `LocalMaxxer*` devices) + blocking of dangerous system shortcuts (`ctrl+alt+f1..f12`, `ctrl+alt+del`, `ctrl+alt+backspace`, `ctrl+alt+esc`, `super+l`, `ctrl+alt+l`) |
| **KWin &amp; PipeWire integration** | KWin D-Bus window control (`/WindowsRunner` + `kglobalaccel`), PipeWire ScreenCast portal capture (`kde-screencast-helper.py`) with `spectacle` fallback, and native Ozone Wayland overlays |
| **Optional local wake word** | Hands-free local `openWakeWord` ONNX listener over PipeWire (`wakeword-helper.py`), automatically pausing the mic when the Voice overlay opens |
| **External API adapter** | OpenAI-compatible streaming backend (`externalBackend.ts`) for **Self-hosted** servers (`llama.cpp`, LM Studio, vLLM, etc.), **Google Gemini**, or **Custom** endpoints — with vision, tool loops, reasoning (`<think>` / `reasoning_content`), `thought_signature` roundtrip, and strict local VRAM exclusivity |
| **Google Gemini rate-limit pacing** | Optional client-side Free Tier pacing (`googleRateLimits.ts`) with rolling `RPM`/`TPM` windows, persistent daily `RPD` reset (midnight PT), HTTP `429` handling, and model-picker badges |
| **Updater safety** | `updateRepo` points to `wskugevl/localmaxxer-kde` so upstream releases never overwrite this specialized fork |

## Requirements

- **OS &amp; Architecture:** Linux `x86_64` with **glibc ≥ 2.35** and an **AVX2** CPU.
- **Desktop:** **KDE Plasma 6 Wayland**.
- **GPU &amp; Driver:** **AMD Radeon** with **Mesa RADV** (`vulkan-radeon` / `libvulkan.so.1`).
- **User groups:** `uinput` (`/dev/uinput`), `input` (physical `Esc × 2` via `evdev`), `video`, and `render`.
- **Desktop tools:** `wl-clipboard` (`wl-copy`, `wl-paste`), `spectacle`, `kscreen-doctor`, `qdbus6` (or `qdbus`).
- **Build tools (from source):** Rust (`cargo`), Node.js (≥ 18), `glslang`, `unzip`, `curl`.

## Install &amp; Build

### Build a standalone Linux bundle

```bash
LMX_GLSLANG=/usr/bin/glslang bash scripts/package-linux.sh
```

This builds `release/LocalMaxxer-linux-x64.tar.gz`, its `.sha256`, and the self-extracting installer `release/LocalMaxxer-linux-x64.run` (Electron `45.4.1`, `lmx-engine`, and KDE helper scripts).

### Install

```bash
LMX_TARBALL=release/LocalMaxxer-linux-x64.tar.gz sh install.sh
# or directly:
sh release/LocalMaxxer-linux-x64.run
```

### Uninstall

```bash
sh ~/.local/share/LocalMaxxer/app/uninstall.sh
```

## Development, Diagnostics &amp; Fast Local Sync

```bash
# Rust engine tests, release build, and KDE/Wayland probe
LMX_GLSLANG=/usr/bin/glslang cargo test --manifest-path engine/Cargo.toml --offline
LMX_GLSLANG=/usr/bin/glslang cargo build --release --manifest-path engine/Cargo.toml --offline
./engine/target/release/lmx-engine kde-check

# Electron / TypeScript check & build
npm --prefix app run typecheck && npm --prefix app run build

# Automated KDE Wayland + External API + Gemini quota + wakeword tests
node --test scripts/test-kde-suite.mjs

# Full environment diagnostic & dev launch
./scripts/doctor-kde.sh
./scripts/dev-kde.sh

# Atomically sync built app, engine, helpers & icon into ~/.local/share/LocalMaxxer/app
./scripts/sync-local.sh
```

## Optional Wake Word (`openWakeWord`)

```bash
python3 -m venv ~/.local/share/localmaxxer/wakeword-venv
~/.local/share/localmaxxer/wakeword-venv/bin/pip install openwakeword onnxruntime
```

Enable it in **Settings → Voice → Wake word (openWakeWord)**, or point to another Python environment with `LMX_WAKEWORD_PYTHON`.

## Local Environment Overrides

Store persistent machine-local settings outside Git in `${XDG_CONFIG_HOME:-$HOME/.config}/localmaxxer-kde/env` (mode `0600`, one `KEY=VALUE` per line). `install.sh`, the `localmaxxer` launcher, `scripts/dev-kde.sh`, and `scripts/doctor-kde.sh` load it automatically:

| Variable | Default | Purpose |
| --- | --- | --- |
| `LMX_KEYMAP` | `auto` | `/dev/uinput` layout: `auto`, `fr` (AZERTY), or `us` (QWERTY) |
| `LMX_MODELS` | `$XDG_DATA_HOME/LocalMaxxer/models` | Directory for local GGUF model files |
| `LMX_WAKEWORD_PYTHON` | `~/.local/share/localmaxxer/wakeword-venv/bin/python` | Custom Python interpreter with `openwakeword` |
| `LMX_PORTAL_TOKEN` | `$XDG_STATE_HOME/localmaxxer/portal-restore-token` | PipeWire ScreenCast restore-token file |
| `LMX_RELAY` | `2` (auto when `!coherent_amd`) | Timeline semaphore relay mode (`0` off, `1` blocking, `2` pipelined split) |
| `GEMINI_API_KEY` | *(unset)* | Optional env fallback for the Google Gemini preset |
| `LMX_PROFILE` | *(default Electron userData)* | Override profile directory for isolated testing |

## Security Notes

- API keys saved in **Settings → Model &amp; memory** are masked in the UI (`getPublicConfig()` never returns raw keys) and written to `settings.json` with mode `0600`.
- Unicode typing saves and restores the clipboard via `wl-paste` / `wl-copy` (max 5 MB).
- Activating an External API automatically unloads local `lmx-engine` weights and blocks local model loading until disabled, preventing dual VRAM allocation.

## Credits &amp; License

Forked from [LocalMaxxer/LocalMaxxer](https://github.com/LocalMaxxer/LocalMaxxer). Released under the [MIT License](LICENSE).
