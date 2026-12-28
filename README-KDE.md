# LocalMaxxer KDE — Architecture & Module Guide (`wskugevl/localmaxxer-kde`)

Technical overview of the specialized **Linux `x86_64` · KDE Plasma 6 Wayland · AMD Radeon (Vulkan / Mesa RADV)** fork of [LocalMaxxer](https://github.com/LocalMaxxer/LocalMaxxer).

## Fork Scope

This fork intentionally targets a single stack:
- **OS / Architecture:** Linux `x86_64` (glibc ≥ 2.35, AVX2).
- **Desktop:** KDE Plasma 6 Wayland (KWin D-Bus, AT-SPI2 accessibility, PipeWire ScreenCast portal, `spectacle`, `/dev/uinput`, `evdev`).
- **GPU Backend:** AMD Radeon on Vulkan (**Mesa RADV**), keeping zero extra Cargo crates (`ash` only) and zero extra npm packages (native Node APIs only).

Non-Linux backends, Apple/Metal shaders, ARM/NEON shims, X11/XTest input fallbacks, GNOME/Snap/AppArmor shims, and non-AMD vendor paths have been removed.

## Core Modules

| File | Role |
| --- | --- |
| `engine/src/desktop_kde_wayland.rs` | Native KDE Wayland input (`/dev/uinput` absolute pointer + auto-detected AZERTY/QWERTY + clipboard-safe `wl-copy`/`wl-paste`), physical `Esc × 2` (`< 0.8 s`) via `evdev`, KWin `/WindowsRunner` & `kglobalaccel`, `spectacle`/PipeWire capture, `kde-check`. |
| `engine/src/desktop_linux.rs` | AT-SPI2 D-Bus accessibility client (`observe`, `press`, `insert`, `adopt_new`), `.desktop` app launcher (`open`, `find_app`), X11 keysym mapping table (`vk_of()`), delegation to `desktop_kde_wayland.rs`. |
| `engine/src/gpu.rs` & `engine/src/gmodel.rs` | Vulkan compute runtime with **pipelined Timeline Semaphore Relay (`mode 2`)** when `VK_AMD_device_coherent_memory` is absent (Mesa RADV / GFX12), `HOST_CACHED` mailbox buffers, `128 MiB` VRAM arena chunks, and 64-token `prime()` batching. |
| `scripts/kde-screencast-helper.py` | PyGObject/GStreamer helper for `org.freedesktop.portal.ScreenCast` + `pipewiresrc` with persistent restore token. |
| `scripts/wakeword-helper.py` | Local `openWakeWord` ONNX listener (`pw-record --raw`), auto-pausing on detection. |
| `app/src/main/waylandOverlay.ts` | Native Ozone Wayland switches, KWin-compatible overlay `BrowserWindow` options, native `-webkit-app-region: drag`. |
| `app/src/main/wakeword.ts` | Electron service supervising `wakeword-helper.py` with pause/resume synced to `PcOverlay`. |
| `app/src/main/externalBackend.ts` | OpenAI-compatible streaming adapter (Self-hosted, Google Gemini, Custom) with multimodal vision, reasoning (`<think>`/`reasoning_content`), `thought_signature` roundtrip, and strict local VRAM exclusivity. |
| `app/src/main/googleRateLimits.ts` | Client-side Google Gemini Free Tier quota pacing (`RPM`/`TPM`/`RPD`, midnight PT reset, `google-quotas.json`, `429` handling). |
| `scripts/package-linux.sh` | Self-contained Linux x64 packager (`.tar.gz`, `.sha256`, `.run`, cached Electron). |
| `scripts/sync-local.sh` | Fast atomic sync of `app/`, `lmx-engine`, helper scripts, and icon to `~/.local/share/LocalMaxxer/app`. |
| `scripts/dev-kde.sh` / `scripts/doctor-kde.sh` | Dev launcher and environment diagnostic script. |
| `scripts/test-kde-suite.mjs` | Zero-dependency `node:test` verification suite. |

## Verification & Build Commands

```bash
LMX_GLSLANG=/usr/bin/glslang cargo test --manifest-path engine/Cargo.toml --offline
LMX_GLSLANG=/usr/bin/glslang cargo build --release --manifest-path engine/Cargo.toml --offline
./engine/target/release/lmx-engine kde-check
npm --prefix app run typecheck && npm --prefix app run build
python3 -m py_compile scripts/wakeword-helper.py scripts/kde-screencast-helper.py
bash -n scripts/dev-kde.sh scripts/doctor-kde.sh scripts/package-linux.sh scripts/sync-local.sh install.sh uninstall.sh
node --test scripts/test-kde-suite.mjs
```

## Safety Invariants

- **Physical `Esc × 2` kill-switch (`< 0.8 s`)** via `/dev/input/event*` (`evdev`, `50 ms` debounce), ignoring virtual `LocalMaxxer*` / `SkyKDE*` devices.
- **Blocked dangerous shortcuts:** `ctrl+alt+f1..f12`, `ctrl+alt+del`, `ctrl+alt+backspace`, `ctrl+alt+esc`, `super+l`, `ctrl+alt+l`.
- **Clipboard protection:** `wl-copy` only runs after binary backup via `wl-paste` (max 5 MB), then restores (or `--clear` if originally empty), with `stdin/stdout/stderr` redirected to `Stdio::null()`.
- **Strict GPU VRAM exclusivity:** enabling an external API automatically unloads `lmx-engine` weights and blocks local loading until disabled.
- **Strict renderer CSP (`style-src 'self'`):** no inline `style="..."` attributes in renderer templates.

## Environment Variables

Override defaults in `${XDG_CONFIG_HOME:-$HOME/.config}/localmaxxer-kde/env` (mode `0600`, outside Git):

- `LMX_KEYMAP` (`auto` | `fr` | `us`)
- `LMX_MODELS` (path to GGUF models directory)
- `LMX_WAKEWORD_PYTHON` (Python interpreter with `openwakeword` installed)
- `LMX_PORTAL_TOKEN` (PipeWire ScreenCast restore token path)
- `LMX_RELAY` (`0` | `1` | `2`, defaults to `2` when `VK_AMD_device_coherent_memory` is absent)
- `GEMINI_API_KEY` (optional fallback for Google Gemini preset)
- `LMX_PROFILE` (isolated Electron userData directory)
