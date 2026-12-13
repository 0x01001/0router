# shellcheck shell=bash
# Shared launcher helpers for deploy-local.sh / release-local.sh (macOS + Linux).
# Keep bash 3.2 compatible: macOS /bin/bash is 3.2 (no mapfile, no assoc arrays).
#
# The installed 9router package is more than cli.js: cli.js requires ./src and
# ./hooks at runtime, and package.json lists its npm deps. Shipping cli.js alone
# crashed startup with MODULE_NOT_FOUND, so these move together.

LAUNCHER_ITEMS="cli.js src hooks package.json"
LAUNCHER_LIB_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
LAUNCHER_PREPARE_PKG="$LAUNCHER_LIB_DIR/../prepare-launcher-package.cjs"

# resolve_install_dir: $INSTALL_DIR if it exists, else `npm root -g`/9router,
# else ~/.local/lib/node_modules/9router. Prints the path or returns 1.
resolve_install_dir() {
  if [[ -n "${INSTALL_DIR:-}" ]]; then
    [[ -d "$INSTALL_DIR" ]] || return 1
    printf '%s' "$INSTALL_DIR"
    return 0
  fi
  local npm_root=""
  npm_root="$(npm root -g 2>/dev/null || true)"
  if [[ -n "$npm_root" && -d "$npm_root/9router" ]]; then
    printf '%s' "$npm_root/9router"
    return 0
  fi
  if [[ -d "$HOME/.local/lib/node_modules/9router" ]]; then
    printf '%s' "$HOME/.local/lib/node_modules/9router"
    return 0
  fi
  return 1
}

# resolve_node_bin: $NODE_BIN, else ~/.hermes/node/bin/node if present, else
# the node on PATH (Homebrew, nvm, volta, ...).
resolve_node_bin() {
  if [[ -n "${NODE_BIN:-}" ]]; then
    printf '%s' "$NODE_BIN"
    return 0
  fi
  if [[ -x "$HOME/.hermes/node/bin/node" ]]; then
    printf '%s' "$HOME/.hermes/node/bin/node"
    return 0
  fi
  command -v node 2>/dev/null
}

# backup_launcher <install_dir> <backup_dir>
backup_launcher() {
  local install_dir="$1" backup_dir="$2" item
  mkdir -p -- "$backup_dir/launcher"
  for item in $LAUNCHER_ITEMS node_modules; do
    if [[ -e "$install_dir/$item" ]]; then
      cp -a -- "$install_dir/$item" "$backup_dir/launcher/$item"
    fi
  done
}

# sync_launcher <source_cli_root> <install_dir>
sync_launcher() {
  local src_root="$1" install_dir="$2" item
  for item in $LAUNCHER_ITEMS; do
    [[ -e "$src_root/$item" ]] || { printf 'Missing launcher item: %s\n' "$src_root/$item" >&2; return 1; }
  done
  for item in $LAUNCHER_ITEMS; do
    if [[ -d "$src_root/$item" ]]; then
      rm -rf -- "$install_dir/$item.release-new"
      cp -a -- "$src_root/$item" "$install_dir/$item.release-new"
      rm -rf -- "$install_dir/$item"
      mv -- "$install_dir/$item.release-new" "$install_dir/$item"
    else
      cp -p -- "$src_root/$item" "$install_dir/$item.release-new"
      mv -f -- "$install_dir/$item.release-new" "$install_dir/$item"
    fi
  done
}

# install_launcher_deps <install_dir> <node_bin>
# Installs missing/outdated runtime deps. SKIP_DEPS=1 skips; an npm failure is
# a warning only (the caller's health check verifies the server still starts).
install_launcher_deps() {
  local install_dir="$1" node_bin="$2" dropped status=0
  if [[ "${SKIP_DEPS:-0}" == "1" ]]; then
    printf 'SKIP_DEPS=1: not installing launcher dependencies\n'
    return 0
  fi
  dropped="$("$node_bin" "$LAUNCHER_PREPARE_PKG" "$install_dir/package.json")" || {
    printf 'Failed to prepare %s for dependency install\n' "$install_dir/package.json" >&2
    return 1
  }
  [[ -z "$dropped" ]] || printf 'Skipping local-only dependencies: %s\n' "$dropped"
  printf 'Installing missing launcher dependencies (npm install --omit=dev)\n'
  ( cd -- "$install_dir" && npm install --omit=dev --ignore-scripts --no-audit --no-fund --no-package-lock --loglevel=error ) || status=$?
  if [[ "$status" -ne 0 ]]; then
    printf 'WARNING: npm install exited with %s; continuing with existing node_modules\n' "$status" >&2
  else
    printf 'Launcher dependencies are up to date\n'
  fi
  return 0
}

# restore_launcher <backup_dir> <install_dir>: undo sync_launcher + deps.
restore_launcher() {
  local backup_dir="$1" install_dir="$2" item
  [[ -d "$backup_dir/launcher" ]] || return 0
  for item in $LAUNCHER_ITEMS node_modules; do
    if [[ -e "$backup_dir/launcher/$item" ]]; then
      rm -rf -- "$install_dir/$item"
      cp -a -- "$backup_dir/launcher/$item" "$install_dir/$item"
    fi
  done
}
