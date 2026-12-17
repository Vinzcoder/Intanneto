#!/usr/bin/env bash
# Intaanetto installer (Linux)

# restart under bash if started with "sh"
if [ -z "${BASH_VERSION:-}" ]; then
  [ -f "$0" ] && exec bash "$0" "$@"
  echo "Error: run this with bash:  curl -fsSL <url> | bash" >&2; exit 1
fi
set -euo pipefail
# empty when piped from curl
SELF="${BASH_SOURCE[0]:-}"

REPO_RAW="${INTAANETTO_REPO:-https://raw.githubusercontent.com/Vinzcoder/Intanneto/main}"
APP_DIR="$HOME/.local/share/intaanetto"
BIN_DIR="$HOME/.local/bin"

say()  { printf '\033[1m==>\033[0m %s\n' "$*"; }
fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }
ask() {
  local answer=""
  # read from the terminal so "curl ... | bash" can still ask questions
  # no terminal (CI, Docker build) counts as "no"
  { : </dev/tty; } 2>/dev/null || return 1
  read -r -p "$1 (y/n) " answer </dev/tty || true
  [[ "$answer" =~ ^[Yy] ]]
}
install_pkg() {
  local sudo=""
  if [ "$(id -u)" -ne 0 ]; then have sudo || fail "sudo is needed to install $1"; sudo="sudo"; fi
  if   have pacman;  then $sudo pacman -S --needed --noconfirm "$1"
  elif have apt-get; then $sudo apt-get update && $sudo apt-get install -y "$1"
  elif have dnf;     then $sudo dnf install -y "$1"
  elif have zypper;  then $sudo zypper --non-interactive install "$1"
  elif have apk;     then $sudo apk add "$1"
  else fail "No supported package manager. Please install $1 yourself."
  fi
}
node_ok() { have node && node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 18 ? 0 : 1)'; }
# same names intaanetto.js looks for
firefox_found() {
  local b
  [ -n "${FIREFOX:-}" ] && [ -e "$FIREFOX" ] && return 0
  for b in firefox firefox-esr librewolf waterfox waterfox-bin zen-browser zen-alpha floorp; do
    have "$b" && return 0
  done
  return 1
}

# everything runs inside main, so a half-downloaded script does nothing
main() {

[ "$(uname -s)" = "Linux" ] || fail "This installer is for Linux."

# 1. Node.js
if node_ok; then
  say "Node.js $(node -v) found"
else
  say "Node.js 18 or newer was not found"
  ask "Install Node.js now?" || fail "Node.js is required. Nothing was installed."
  install_pkg nodejs
  hash -r
  node_ok || fail "The installed Node.js is missing or older than 18. Get a newer one from https://nodejs.org"
  say "Node.js $(node -v) installed"
fi

# 2. Firefox (optional, for JavaScript and CSS)
if firefox_found; then
  say "Firefox-based browser found"
elif ask "Install Firefox? (needed for JavaScript, CSS, images and video)"; then
  # subshells: a failed optional install must not stop the installer (Debian calls it firefox-esr)
  ( install_pkg firefox ) || ( install_pkg firefox-esr ) || say "Firefox could not be installed."
  hash -r
else
  say "Skipping Firefox. Without it, Intaanetto uses Chromium if installed, otherwise basic mode."
fi

# 3. Intaanetto
mkdir -p "$APP_DIR" "$BIN_DIR"
here=""
if [ -f "$SELF" ]; then here="$(cd "$(dirname "$SELF")" && pwd)"; fi
if [ -n "$here" ] && [ -f "$here/intaanetto.js" ]; then
  cp "$here/intaanetto.js" "$APP_DIR/intaanetto.js"
else
  have curl || install_pkg curl
  curl -fsSL "$REPO_RAW/intaanetto.js" -o "$APP_DIR/intaanetto.js.tmp" || fail "Download failed: $REPO_RAW/intaanetto.js"
  mv "$APP_DIR/intaanetto.js.tmp" "$APP_DIR/intaanetto.js"
fi
node --check "$APP_DIR/intaanetto.js" || fail "The downloaded file is broken."
printf '#!/bin/sh\nexec node "%s/intaanetto.js" "$@"\n' "$APP_DIR" > "$BIN_DIR/intaanetto"
chmod +x "$BIN_DIR/intaanetto"

say "Intaanetto installed successfully!"
echo
case ":$PATH:" in
  *":$BIN_DIR:"*) echo "Run it with:  intaanetto" ;;
  *)
    echo "Add $BIN_DIR to your PATH first:"
    echo "  fish:      fish_add_path ~/.local/bin"
    echo "  bash/zsh:  export PATH=\"\$HOME/.local/bin:\$PATH\"   (put it in ~/.bashrc or ~/.zshrc)"
    echo "Then run:  intaanetto" ;;
esac
echo "Or open a page directly:  intaanetto example.com"
echo "Press ? for the menu, q to quit."
}

main "$@"
