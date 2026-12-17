#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
# shellcheck source=lib/launcher.sh
source "$ROOT_DIR/scripts/lib/launcher.sh"
SOURCE_APP="$ROOT_DIR/cli/app"
SOURCE_CLI="$ROOT_DIR/cli/cli.js"
DATA_DIR="${DATA_DIR:-$HOME/.9router}"
PORT="${PORT:-20128}"
NODE_BIN="$(resolve_node_bin)" || NODE_BIN="${NODE_BIN:-}"
STOP_TIMEOUT="${STOP_TIMEOUT:-20}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-45}"
DRY_RUN=0

log() { printf '[deploy] %s\n' "$*"; }
fail() { log "ERROR: $*"; exit 1; }

usage() {
  cat <<'EOF'
Usage: scripts/deploy-local.sh [--dry-run]

Copy an existing local build (cli/app) into the installed 9Router bundle.
Does not build — run `make release` or `make build` first if cli/app is missing.

Environment overrides:
  INSTALL_DIR, DATA_DIR, PORT, NODE_BIN, STOP_TIMEOUT, HEALTH_TIMEOUT
  SKIP_DEPS=1   (don't npm install the launcher's runtime dependencies)
EOF
}

assert_built_bundle() {
  if [[ ! -d "$SOURCE_APP" || ! -f "$SOURCE_APP/custom-server.js" || ! -f "$SOURCE_APP/restricted-ingress-core.cjs" ]]; then
    fail "No complete build found at cli/app (missing custom-server.js or restricted-ingress-core.cjs). Run 'make deploy' (test+build+deploy), or 'make build' then 'make deploy-only'."
  fi
  if [[ ! -f "$SOURCE_CLI" ]]; then
    fail "Missing source CLI launcher: $SOURCE_CLI"
  fi
}

port_listener_pids() {
  lsof -nP -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | sort -u || true
}

cli_pids() {
  local pid command
  while IFS= read -r pid; do
    [[ -n "$pid" ]] || continue
    command="$(ps -p "$pid" -o command= 2>/dev/null || true)"
    [[ "$command" == *"$CLI_JS"* ]] && printf '%s\n' "$pid"
  done < <(pgrep -f "$CLI_JS" 2>/dev/null || true)
}

service_was_running() {
  [[ -n "$(cli_pids)" || -n "$(port_listener_pids)" ]]
}

stop_service_before_deploy() {
  local pid pids had_cli=0

  pids="$(cli_pids)"
  if [[ -n "$pids" ]]; then
    had_cli=1
    log "Stopping CLI launcher PID(s): $(printf '%s' "$pids" | tr '\n' ' ')"
    while IFS= read -r pid; do
      [[ -n "$pid" ]] && kill -TERM "$pid" 2>/dev/null || true
    done <<< "$pids"
  fi

  if [[ -n "$(port_listener_pids)" ]]; then
    if [[ "$had_cli" -eq 0 ]]; then
      log "No CLI launcher found; stopping process(es) on port $PORT"
    fi
    while IFS= read -r pid; do
      [[ -n "$pid" ]] && kill -TERM "$pid" 2>/dev/null || true
    done < <(port_listener_pids)
  fi

  wait_for_port_free || fail "Port $PORT did not become free within ${STOP_TIMEOUT}s; refusing to replace a live bundle"
  log "Port $PORT is free"
}

wait_for_port_free() {
  local deadline=$((SECONDS + STOP_TIMEOUT))
  while [[ "$SECONDS" -lt "$deadline" ]]; do
    [[ -z "$(port_listener_pids)" ]] && return 0
    sleep 1
  done
  return 1
}

wait_for_health() {
  local deadline=$((SECONDS + HEALTH_TIMEOUT))
  local status
  while [[ "$SECONDS" -lt "$deadline" ]]; do
    status="$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 3 "http://127.0.0.1:$PORT/v1/models" || true)"
    [[ "$status" == "200" ]] && return 0
    sleep 1
  done
  return 1
}

start_cli() {
  log "Starting: $NODE_BIN $CLI_JS --tray --skip-update --port $PORT"
  (
    cd "$INSTALL_DIR"
    nohup "$NODE_BIN" "$CLI_JS" --tray --skip-update --port "$PORT" >> "$DATA_DIR/log.txt" 2>&1 </dev/null &
  )
}

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; fail "Unknown argument: $arg" ;;
  esac
done

assert_built_bundle

INSTALL_DIR="$(resolve_install_dir)" || \
  fail "Installed 9Router not found${INSTALL_DIR:+ at $INSTALL_DIR}. Set INSTALL_DIR=... (e.g. INSTALL_DIR=\$(npm root -g)/9router) or run: npm i -g 9router"
INSTALLED_APP="$INSTALL_DIR/app"
CLI_JS="$INSTALL_DIR/cli.js"
BACKUP_ROOT="$DATA_DIR/update"
STAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="$BACKUP_ROOT/manual-code-backup-$STAMP"

[[ -n "$NODE_BIN" && -x "$NODE_BIN" ]] || fail "Node binary is not executable: ${NODE_BIN:-<empty>}"
[[ -d "$DATA_DIR" ]] || fail "9Router data directory does not exist: $DATA_DIR"
[[ -f "$CLI_JS" ]] || fail "Installed 9Router CLI is missing: $CLI_JS"
[[ -d "$INSTALLED_APP" ]] || fail "Installed 9Router app bundle is missing: $INSTALLED_APP"
command -v npm >/dev/null || fail "npm is required"
command -v curl >/dev/null || fail "curl is required"
command -v lsof >/dev/null || fail "lsof is required"
command -v pgrep >/dev/null || fail "pgrep is required"

OLD_CLI_WAS_RUNNING=0
if service_was_running; then
  OLD_CLI_WAS_RUNNING=1
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  cat <<EOF
[deploy] DRY RUN — no files were copied and no processes were signalled.
[deploy] Source bundle:    $SOURCE_APP
[deploy] Installed bundle: $INSTALLED_APP
[deploy] Backup directory: $BACKUP_DIR
[deploy] Port:             $PORT
[deploy] Service running:  $OLD_CLI_WAS_RUNNING
EOF
  exit 0
fi

mkdir -p -- "$BACKUP_DIR"

if [[ "$OLD_CLI_WAS_RUNNING" -eq 1 ]]; then
  stop_service_before_deploy
fi

log "Backing up installed bundle to $BACKUP_DIR"
cp -a -- "$INSTALLED_APP" "$BACKUP_DIR/app"
cp -p -- "$CLI_JS" "$BACKUP_DIR/cli.js"
backup_launcher "$INSTALL_DIR" "$BACKUP_DIR"

log "Deploying $SOURCE_APP -> $INSTALLED_APP"
# Keep the local release marker so a plain deploy doesn't reset the patch counter
# (release-local.sh rewrites it after a successful release).
LOCAL_RELEASE_MARKER_TMP=""
if [[ -f "$INSTALLED_APP/.local-release.json" ]]; then
  LOCAL_RELEASE_MARKER_TMP="$(mktemp)"
  cp -- "$INSTALLED_APP/.local-release.json" "$LOCAL_RELEASE_MARKER_TMP"
fi
rm -rf -- "$INSTALLED_APP"
cp -a -- "$SOURCE_APP" "$INSTALLED_APP"
if [[ -n "$LOCAL_RELEASE_MARKER_TMP" ]]; then
  [[ -e "$INSTALLED_APP/.local-release.json" ]] || cp -- "$LOCAL_RELEASE_MARKER_TMP" "$INSTALLED_APP/.local-release.json"
  rm -f -- "$LOCAL_RELEASE_MARKER_TMP"
fi
sync_launcher "$ROOT_DIR/cli" "$INSTALL_DIR" || fail "Failed to sync launcher from $ROOT_DIR/cli"
log "Synced launcher: $LAUNCHER_ITEMS"
install_launcher_deps "$INSTALL_DIR" "$NODE_BIN" 2>&1 | sed 's/^/[deploy] /'

if [[ "$OLD_CLI_WAS_RUNNING" -eq 1 ]]; then
  start_cli
  wait_for_health || fail "Server did not return HTTP 200 from /v1/models within ${HEALTH_TIMEOUT}s"
  log "Server health check passed"
else
  log "No running instance detected; bundle deployed without starting it"
fi

log "Deploy completed successfully"
log "Backup retained at: $BACKUP_DIR"
