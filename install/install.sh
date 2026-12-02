#!/bin/sh
# hifz installer for macOS and Linux:
#   curl -fsSL https://github.com/shanrasool/hifz/releases/latest/download/install.sh | sh
# Env: HIFZ_VERSION (tag, default latest), HIFZ_BIN_DIR (default ~/.local/bin), HIFZ_NO_INIT=1 (skip setup),
#      HIFZ_BASE_URL (download from somewhere else, e.g. a mirror or a local build)
set -eu

REPO="${HIFZ_REPO:-shanrasool/hifz}"
VERSION="${HIFZ_VERSION:-latest}"
BIN_DIR="${HIFZ_BIN_DIR:-$HOME/.local/bin}"

os=$(uname -s)
arch=$(uname -m)
case "$os" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  MINGW*|MSYS*|CYGWIN*) echo "hifz: on Windows use PowerShell: irm https://github.com/$REPO/releases/latest/download/install.ps1 | iex" >&2; exit 1 ;;
  *) echo "hifz: unsupported OS $os" >&2; exit 1 ;;
esac
case "$arch" in
  x86_64|amd64) arch=x64 ;;
  arm64|aarch64) arch=arm64 ;;
  *) echo "hifz: unsupported CPU $arch" >&2; exit 1 ;;
esac
# a Rosetta shell on Apple silicon reports x86_64; the native build is faster
if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then arch=arm64; fi

asset="hifz-$os-$arch"
if [ -n "${HIFZ_BASE_URL:-}" ]; then base="$HIFZ_BASE_URL"
elif [ "$VERSION" = latest ]; then base="https://github.com/$REPO/releases/latest/download"
else base="https://github.com/$REPO/releases/download/$VERSION"; fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
dl() {
  # HIFZ_BASE_URL may be a local folder (offline installs, CI): copy instead of download
  if [ -d "$base" ]; then cp "$1" "$2"
  elif command -v curl >/dev/null 2>&1; then curl -fsSL "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then wget -qO "$2" "$1"
  else echo "hifz: need curl or wget" >&2; exit 1; fi
}

echo "hifz: downloading $asset ($VERSION)"
dl "$base/$asset" "$tmp/hifz"
dl "$base/SHA256SUMS" "$tmp/SHA256SUMS"
want=$(grep " $asset\$" "$tmp/SHA256SUMS" | cut -d' ' -f1)
if command -v sha256sum >/dev/null 2>&1; then got=$(sha256sum "$tmp/hifz" | cut -d' ' -f1)
else got=$(shasum -a 256 "$tmp/hifz" | cut -d' ' -f1); fi
if [ -z "$want" ] || [ "$want" != "$got" ]; then echo "hifz: checksum mismatch for $asset" >&2; exit 1; fi

mkdir -p "$BIN_DIR"
chmod +x "$tmp/hifz"
# a running daemon keeps the old binary open; stop it so the new one takes over
[ -x "$BIN_DIR/hifz" ] && "$BIN_DIR/hifz" daemon stop >/dev/null 2>&1 || true
mv "$tmp/hifz" "$BIN_DIR/hifz"
[ "$os" = darwin ] && xattr -d com.apple.quarantine "$BIN_DIR/hifz" 2>/dev/null || true
echo "hifz: installed $BIN_DIR/hifz ($("$BIN_DIR/hifz" --version))"

case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) echo "hifz: $BIN_DIR is not on your PATH. Add this to ~/.zshrc or ~/.bashrc:"
     echo "  export PATH=\"$BIN_DIR:\$PATH\"" ;;
esac

# setup: interactive when there is a terminal (under curl | sh, stdin is the pipe, so read answers from /dev/tty)
if [ "${HIFZ_NO_INIT:-}" != 1 ]; then
  echo
  if [ -t 1 ] && (exec < /dev/tty) 2>/dev/null; then "$BIN_DIR/hifz" init < /dev/tty
  else "$BIN_DIR/hifz" init --yes; fi
fi
