#!/usr/bin/env bash
set -euo pipefail

if [[ "${PREFIX:-}" == *com.termux* ]]; then
  echo "Termux detected. Use the Android-native installer instead: bash scripts/install-termux.sh"
  exit 1
fi

for argument in "$@"; do
  case "$argument" in
    -h|--help)
      echo "Usage: bash scripts/install-unix.sh"
      echo "Installs PAXI DevKit for the current user on Linux or macOS."
      echo "Optional environment overrides: PAXI_INSTALL_ROOT and PAXI_BIN_DIR."
      exit 0
      ;;
    *)
      echo "Unknown option: $argument"
      echo "Usage: bash scripts/install-unix.sh"
      exit 1
      ;;
  esac
done

if [[ -z "${HOME:-}" || ! -d "$HOME" ]]; then
  echo "HOME is not set to a valid directory."
  exit 1
fi

SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
if [[ ! -f "$SOURCE_DIR/package.json" || ! -f "$SOURCE_DIR/bin/paxi.mjs" ]]; then
  echo "PAXI source is incomplete; package.json or bin/paxi.mjs is missing in: $SOURCE_DIR"
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 20 or newer is required. Install Node.js, reopen the terminal and run this script again."
  exit 1
fi
NODE_BIN="$(command -v node)"
if [[ ! -x "$NODE_BIN" ]]; then
  echo "Node.js was found but is not executable: $NODE_BIN"
  exit 1
fi
NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
if [[ ! "$NODE_MAJOR" =~ ^[0-9]+$ ]] || (( NODE_MAJOR < 20 )); then
  echo "Node.js 20 or newer is required; found $(node --version)."
  exit 1
fi

VERSION="$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version)' "$SOURCE_DIR/package.json")"
if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.-]+)?$ ]]; then
  echo "Invalid PAXI package version: $VERSION"
  exit 1
fi

INSTALL_ROOT="${PAXI_INSTALL_ROOT:-$HOME/.local/share/paxi-devkit}"
INSTALL_DIR="$INSTALL_ROOT/$VERSION"
BIN_DIR="${PAXI_BIN_DIR:-$HOME/.local/bin}"
LAUNCHER="$BIN_DIR/paxi"

if [[ "$SOURCE_DIR" != "$INSTALL_DIR" ]]; then
  mkdir -p "$INSTALL_ROOT"
  STAGING="$INSTALL_ROOT/.${VERSION}.$$"
  trap 'if [[ -n "${STAGING:-}" && -d "$STAGING" ]]; then rm -rf "$STAGING"; fi' EXIT
  rm -rf "$STAGING"
  mkdir -p "$STAGING"
  for item in bin src scripts docs examples package.json README.md CHANGELOG.md LICENSE; do
    if [[ -e "$SOURCE_DIR/$item" ]]; then
      cp -R "$SOURCE_DIR/$item" "$STAGING/"
    fi
  done
  if [[ ! -f "$STAGING/package.json" || ! -f "$STAGING/bin/paxi.mjs" ]]; then
    echo "Could not stage the PAXI installation in: $STAGING"
    exit 1
  fi
  if [[ -e "$INSTALL_DIR" || -L "$INSTALL_DIR" ]]; then
    rm -rf "$INSTALL_DIR"
  fi
  mv "$STAGING" "$INSTALL_DIR"
  STAGING=""
fi

chmod 755 "$INSTALL_DIR/bin/paxi.mjs"
mkdir -p "$BIN_DIR"

if [[ -L "$LAUNCHER" ]]; then
  EXISTING_TARGET="$(readlink "$LAUNCHER" 2>/dev/null || true)"
  if [[ "$EXISTING_TARGET" != *paxi.mjs* && "$EXISTING_TARGET" != *paxi-devkit* ]]; then
    echo "Refusing to replace an unrelated command symlink: $LAUNCHER -> $EXISTING_TARGET"
    exit 1
  fi
elif [[ -e "$LAUNCHER" ]]; then
  if ! grep -q 'PAXI_UNIX_LAUNCHER' "$LAUNCHER" 2>/dev/null && ! grep -q 'paxi.mjs' "$LAUNCHER" 2>/dev/null; then
    echo "Refusing to overwrite an existing non-PAXI command: $LAUNCHER"
    exit 1
  fi
fi

shell_quote() {
  # Portable single-quote escaping (macOS ships bash 3.2).
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}
NODE_QUOTED="$(shell_quote "$NODE_BIN")"
ENTRY_QUOTED="$(shell_quote "$INSTALL_DIR/bin/paxi.mjs")"
LAUNCHER_TMP="$BIN_DIR/.paxi.$$.$RANDOM.tmp"
if ! printf '#!/bin/sh\n# PAXI_UNIX_LAUNCHER\nset -eu\nexec %s %s "$@"\n' "$NODE_QUOTED" "$ENTRY_QUOTED" > "$LAUNCHER_TMP"; then
  rm -f "$LAUNCHER_TMP"
  echo "Could not write the PAXI launcher. Check permissions on $BIN_DIR."
  exit 1
fi
chmod 755 "$LAUNCHER_TMP"
mv -f "$LAUNCHER_TMP" "$LAUNCHER"

if [[ ! -x "$LAUNCHER" ]]; then
  echo "PAXI launcher was created but is not executable: $LAUNCHER"
  exit 1
fi
ACTUAL_VERSION="$(sh "$LAUNCHER" version)"
if [[ "$ACTUAL_VERSION" != "$VERSION" ]]; then
  echo "PAXI command verification failed (expected $VERSION, got $ACTUAL_VERSION)."
  exit 1
fi

printf '\nPAXI DevKit %s installed successfully.\n' "$ACTUAL_VERSION"
printf 'Installed at: %s\n' "$INSTALL_DIR"
printf 'Launcher: %s\n' "$LAUNCHER"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    printf 'Note: %s is not currently on PATH.\n' "$BIN_DIR"
    printf 'Add it in your shell profile: export PATH="%s:$PATH"\n' "$BIN_DIR"
    ;;
esac
printf 'Next: paxi doctor\n'
