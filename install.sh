#!/bin/sh
set -eu

REPO="${LMX_REPO:-wskugevl/localmaxxer-kde}"
BASE="${LMX_BASE_URL:-https://github.com/$REPO/releases/latest/download}"
GLSLANG_VERSION=16.6.0
NODE_VERSION=26.15.0
PAYLOAD_BYTES=0
PAYLOAD_SHA256=

say() { printf '  %s\n' "$*"; }
note() { printf '  \033[2m%s\033[0m\n' "$*"; }
warn() { printf '  \033[33m%s\033[0m\n' "$*"; }
die() { printf '\n  \033[31m%s\033[0m\n\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }
fetch() {
  if have curl; then curl -fsSL --retry 3 -o "$2" "$1"
  elif have wget; then wget -q -O "$2" "$1"
  else die "Please install curl first."; fi
}
sha256_of() {
  if have sha256sum; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}
ask() {
  ( exec </dev/tty ) 2>/dev/null || return 1
  printf '  %s [Y/n] ' "$1" >/dev/tty
  read -r a </dev/tty || return 1
  case "$a" in n*|N*) return 1 ;; *) return 0 ;; esac
}

build_from_source() {
  have unzip || die "Building from source needs unzip. Install it (for example: sudo apt install unzip) and run this again."
  if ! have cc && ! have gcc; then
    die "Building from source needs a C toolchain. Install it and run this again:
    Ubuntu/Debian: sudo apt install build-essential
    Fedora:        sudo dnf install gcc
    Arch:          sudo pacman -S base-devel"
  fi
  tools="$tmp/tools"
  mkdir -p "$tools"

  if ! have cargo; then
    if [ -x "$HOME/.cargo/bin/cargo" ]; then
      PATH="$HOME/.cargo/bin:$PATH"
    else
      say "Installing Rust (rustup)..."
      fetch https://sh.rustup.rs "$tmp/rustup.sh"
      sh "$tmp/rustup.sh" -y --profile minimal --no-modify-path >/dev/null 2>&1
      PATH="$HOME/.cargo/bin:$PATH"
    fi
  fi

  if ! have node || [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -lt 18 ]; then
    say "Downloading Node.js $NODE_VERSION for the build..."
    n="node-v$NODE_VERSION-linux-x64"
    fetch "https://nodejs.org/dist/v$NODE_VERSION/$n.tar.gz" "$tmp/node.tgz"
    fetch "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" "$tmp/node.sums"
    [ "$(sha256_of "$tmp/node.tgz")" = "$(grep " $n.tar.gz\$" "$tmp/node.sums" | cut -d' ' -f1)" ] || die "The Node.js download failed its checksum."
    mkdir -p "$tools/node"
    tar -xzf "$tmp/node.tgz" -C "$tools/node" --strip-components=1
    PATH="$tools/node/bin:$PATH"
  fi

  g="${LMX_GLSLANG:-}"
  if [ -z "$g" ]; then
    say "Downloading glslang $GLSLANG_VERSION for the build..."
    gf="glslang-$GLSLANG_VERSION-linux-x86_64-release.tar.gz"; gs=2c34071f56ecf39d16233294d3739cf43f981fd39080f2fd9dccb782101191ce
    fetch "https://github.com/KhronosGroup/glslang/releases/download/$GLSLANG_VERSION/$gf" "$tmp/glslang.tgz"
    [ "$(sha256_of "$tmp/glslang.tgz")" = "$gs" ] || die "The glslang download failed its checksum."
    mkdir -p "$tools/glslang"
    tar -xzf "$tmp/glslang.tgz" -C "$tools/glslang"
    g="$tools/glslang/bin/glslang"
  fi
  LMX_GLSLANG="$g"
  export PATH LMX_GLSLANG

  if [ -n "${LMX_SRC:-}" ]; then
    src="$LMX_SRC"
  else
    say "Downloading the source..."
    fetch "https://github.com/$REPO/archive/refs/heads/${LMX_BRANCH:-main}.tar.gz" "$tmp/src.tgz" || die "Could not download the source from https://github.com/$REPO"
    mkdir -p "$tmp/src"
    tar -xzf "$tmp/src.tgz" -C "$tmp/src" --strip-components=1
    src="$tmp/src"
  fi
  say "Building LocalMaxxer. This takes a few minutes..."
  if ! LMX_ROOT="$src" LMX_OUT="$tmp/out" bash "$src/scripts/package-linux.sh" >"$tmp/build.log" 2>&1; then
    tail -40 "$tmp/build.log" >&2
    die "The build failed (the end of its log is above)."
  fi
  cp "$tmp/out/$asset" "$pkg"
  built=1
}

install_linux() {
  share="${XDG_DATA_HOME:-$HOME/.local/share}"
  dir="${LMX_INSTALL_DIR:-$share/LocalMaxxer/app}"
  bin="$HOME/.local/bin"
  say "Unpacking..."
  mkdir -p "$tmp/x"
  tar -xzf "$pkg" -C "$tmp/x"
  [ -x "$tmp/x/LocalMaxxer/localmaxxer" ] || die "The download does not look like a LocalMaxxer build."
  if ! "$tmp/x/LocalMaxxer/resources/engine/lmx-engine" simulate 6.8 16 272 45 13 >/dev/null 2>"$tmp/eng.err"; then
    die "The LocalMaxxer engine cannot run on this Linux: $(head -1 "$tmp/eng.err")
  Update your distribution, or build from source with: curl -fsSL https://raw.githubusercontent.com/$REPO/main/install.sh | LMX_FROM_SOURCE=1 sh"
  fi
  if [ -e "$dir" ] && [ ! -x "$dir/localmaxxer" ] && [ -n "$(ls -A "$dir" 2>/dev/null)" ]; then
    die "$dir already exists and is not a LocalMaxxer install. Pick another folder with LMX_INSTALL_DIR."
  fi
  if pgrep -f "$dir/" >/dev/null 2>&1; then
    say "Closing the running LocalMaxxer..."
    pkill -f "$dir/" 2>/dev/null || true
    sleep 2
    pkill -9 -f "$dir/" 2>/dev/null || true
  fi
  mkdir -p "$(dirname "$dir")"
  if [ -e "$dir.old" ]; then
    [ -x "$dir.old/localmaxxer" ] || [ -z "${LMX_INSTALL_DIR:-}" ] || die "$dir.old is not a LocalMaxxer folder. Move it away, then try again."
    rm -rf "$dir.old"
  fi
  if [ -e "$dir" ]; then mv "$dir" "$dir.old"; fi
  mv "$tmp/x/LocalMaxxer" "$dir"
  rm -rf "$dir.old"

  lmx_env_dir="${XDG_CONFIG_HOME:-$HOME/.config}/localmaxxer-kde"
  lmx_env_file="$lmx_env_dir/env"
  if [ ! -f "$lmx_env_file" ] && { [ -n "${LMX_MODELS:-}" ] || [ -n "${LMX_WAKEWORD_PYTHON:-}" ] || [ -n "${LMX_PORTAL_TOKEN:-}" ] || [ -n "${LMX_KEYMAP:-}" ]; }; then
    mkdir -p "$lmx_env_dir"
    : >"$lmx_env_file"
    [ -n "${LMX_MODELS:-}" ] && printf 'LMX_MODELS=%s\n' "$LMX_MODELS" >>"$lmx_env_file"
    [ -n "${LMX_WAKEWORD_PYTHON:-}" ] && printf 'LMX_WAKEWORD_PYTHON=%s\n' "$LMX_WAKEWORD_PYTHON" >>"$lmx_env_file"
    [ -n "${LMX_PORTAL_TOKEN:-}" ] && printf 'LMX_PORTAL_TOKEN=%s\n' "$LMX_PORTAL_TOKEN" >>"$lmx_env_file"
    [ -n "${LMX_KEYMAP:-}" ] && printf 'LMX_KEYMAP=%s\n' "$LMX_KEYMAP" >>"$lmx_env_file"
    chmod 600 "$lmx_env_file"
    say "Saved local environment overrides to $lmx_env_file"
  fi

  mkdir -p "$bin"
  cat >"$bin/localmaxxer" <<'EOF_LAUNCHER'
#!/bin/sh
LMX_ENV_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/localmaxxer-kde/env"
if [ -f "$LMX_ENV_FILE" ]; then
  while IFS= read -r lmx_line || [ -n "$lmx_line" ]; do
    lmx_line="${lmx_line%$(printf '\r')}"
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
if [ -n "${WAYLAND_DISPLAY:-}" ]; then
  OZONE_FLAG="--ozone-platform-hint=auto --enable-transparent-visuals"
else
  OZONE_FLAG=""
fi
EOF_LAUNCHER
  printf 'exec "%s/localmaxxer" $OZONE_FLAG "$@"\n' "$dir" >>"$bin/localmaxxer"
  chmod 755 "$bin/localmaxxer"
  icons="$share/icons/hicolor/256x256/apps"
  apps="$share/applications"
  mkdir -p "$icons" "$apps"
  cp "$dir/resources/app/assets/icon.png" "$icons/localmaxxer.png"
  cat >"$apps/localmaxxer.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=LocalMaxxer
GenericName=Local AI
Comment=Fast local AI for 8 GB GPUs
Exec="$bin/localmaxxer" %U
Icon=$icons/localmaxxer.png
Terminal=false
Categories=Development;Utility;
StartupWMClass=LocalMaxxer
EOF
  have update-desktop-database && update-desktop-database "$apps" >/dev/null 2>&1 || true
  desk="$(xdg-user-dir DESKTOP 2>/dev/null || true)"
  [ -n "$desk" ] || desk="$HOME/Desktop"
  if [ -d "$desk" ] && [ "$desk" != "$HOME" ]; then
    cp "$apps/localmaxxer.desktop" "$desk/localmaxxer.desktop"
    chmod 755 "$desk/localmaxxer.desktop"
    have gio && gio set "$desk/localmaxxer.desktop" metadata::trusted true >/dev/null 2>&1 || true
  fi
  say "Added LocalMaxxer to the app menu and the desktop."

  missing="$(ldd "$dir/localmaxxer" 2>/dev/null | awk '/not found/{print $1}' | tr '\n' ' ')"
  if [ -n "$missing" ]; then
    warn "Some system libraries the app needs are missing: $missing"
    warn "Install them with your package manager (they come with any desktop Linux)."
  fi

  echo
  printf '  \033[32mInstalled to %s\033[0m\n' "$dir"
  say "Open it from the app menu, the desktop icon, or the localmaxxer command."
  case ":$PATH:" in *":$bin:"*) ;; *) note "(~/.local/bin is not on your PATH yet; it will be after you log in again.)" ;; esac
  say "Uninstall any time with: sh \"$dir/uninstall.sh\""
  echo
  if [ -z "${LMX_NO_LAUNCH:-}" ] && { [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; }; then
    say "Opening LocalMaxxer..."
    (cd "$HOME" && nohup "$bin/localmaxxer" >/dev/null 2>&1 &)
  fi
}

printf '\n  \033[33mLocalMaxxer KDE\033[0m  Linux KDE Plasma 6 Wayland · AMD Radeon (Vulkan RADV)\n\n'

os="$(uname -s)"
arch="$(uname -m)"
case "$arch" in x86_64|amd64) arch=x64 ;; aarch64|arm64) arch=arm64 ;; esac
case "$os" in
  Linux) ;;
  *) die "This fork supports Linux x86_64 with KDE Plasma 6 Wayland and AMD Radeon GPUs only." ;;
esac
asset="LocalMaxxer-linux-$arch.tar.gz"
say "Detected Linux ($arch)."

if [ "$arch" != x64 ] && [ -z "${LMX_TARBALL:-}" ]; then
  die "Only x86_64 Linux with AVX2 is supported."
fi

grep -qw avx2 /proc/cpuinfo || die "Your CPU has no AVX2. LocalMaxxer KDE needs an x86_64 CPU with AVX2."
glibc="$(ldd --version 2>&1 | head -1 | grep -oE '[0-9]+\.[0-9]+$' || true)"
[ -n "$glibc" ] || die "LocalMaxxer KDE needs a glibc-based Linux (Arch/CachyOS, Fedora, openSUSE, Debian, Ubuntu). Alpine is not supported."
if [ "$(printf '%s\n2.35\n' "$glibc" | sort -V | head -1)" != 2.35 ]; then
  die "Your Linux is too old (glibc $glibc). LocalMaxxer KDE needs glibc 2.35 or newer."
fi
vk=no
for d in /usr/lib/x86_64-linux-gnu /usr/lib64 /usr/lib /lib/x86_64-linux-gnu; do
  if [ -e "$d/libvulkan.so.1" ]; then vk=yes; fi
done
icd=no
for d in /usr/share/vulkan/icd.d /etc/vulkan/icd.d /usr/local/share/vulkan/icd.d; do
  if ls "$d"/*.json >/dev/null 2>&1; then icd=yes; fi
done
if [ "$vk" = no ] || [ "$icd" = no ]; then
  warn "No Vulkan driver found. Install Mesa RADV (AMD):"
  if have pacman; then warn "  sudo pacman -S vulkan-icd-loader vulkan-radeon"
  elif have dnf; then warn "  sudo dnf install vulkan-loader mesa-vulkan-drivers"
  elif have apt-get; then warn "  sudo apt install libvulkan1 mesa-vulkan-drivers"
  elif have zypper; then warn "  sudo zypper install libvulkan1 libvulkan_radeon"
  fi
fi

tmp="$(mktemp -d 2>/dev/null || mktemp -d -t lmx)"
trap 'rm -rf "$tmp"' EXIT
trap 'exit 130' INT TERM
pkg="$tmp/$asset"
want=""
built=""
local_pkg=""
self_pkg=""
if [ -n "${LMX_TARBALL:-}" ]; then
  [ -f "$LMX_TARBALL" ] || die "$LMX_TARBALL does not exist."
  cp "$LMX_TARBALL" "$pkg"
  if [ -f "$LMX_TARBALL.sha256" ]; then want="$(cut -d' ' -f1 "$LMX_TARBALL.sha256")"; fi
  local_pkg=1
  say "Installing from $LMX_TARBALL"
elif [ "$PAYLOAD_BYTES" -gt 0 ] && [ -z "${LMX_FROM_SOURCE:-}" ]; then
  [ -f "$0" ] || die "Run this installer with: sh LocalMaxxer-linux-x64.run"
  [ "$(wc -c <"$0")" -gt "$PAYLOAD_BYTES" ] || die "This installer file is incomplete. Download it again."
  say "Checking the installer file..."
  tail -c "$PAYLOAD_BYTES" "$0" >"$pkg"
  [ "$(sha256_of "$pkg")" = "$PAYLOAD_SHA256" ] || die "This installer file is damaged or incomplete. Download it again."
  self_pkg=1
elif [ -z "${LMX_FROM_SOURCE:-}" ] && say "Downloading the latest release..." && fetch "$BASE/$asset" "$pkg" 2>/dev/null; then
  if fetch "$BASE/$asset.sha256" "$tmp/sum" 2>/dev/null; then want="$(cut -d' ' -f1 "$tmp/sum")"; fi
else
  if [ -z "${LMX_FROM_SOURCE:-}" ]; then say "There is no ready-made build for this computer yet, so it will be built from source."; fi
  build_from_source
fi
if [ -n "$want" ]; then
  [ "$(sha256_of "$pkg")" = "$want" ] || die "The download does not match its SHA-256 checksum. Nothing was installed."
  say "Checksum verified."
elif [ -n "$self_pkg" ]; then
  say "Installer file verified."
elif [ -n "$local_pkg" ]; then
  note "No $asset.sha256 next to it, so it was not checked against a checksum."
elif [ -z "$built" ]; then
  note "This release has no published checksum, so it was not verified."
fi

install_linux
exit 0
