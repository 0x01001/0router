// `make release` must restart the gateway on the address it listened on, never wider.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { expect, it } from "vitest";

const SCRIPT = path.resolve(import.meta.dirname, "../../scripts/release-local.sh");

// The script's own functions, with the process list and the launch replaced.
const restart = (running) => spawnSync("/bin/bash", ["-c", `set -Eeuo pipefail
  eval "$(sed -n '/^capture_cli_state() {/,/^}/p; /^start_cli() {/,/^}/p; /^quote_command() {/,/^}/p' "$SCRIPT")"
  log() { printf '%s\\n' "$*"; }; fail() { log "$*"; exit 1; }
  cli_pids() { echo 42; }; ps() { printf '%s\\n' "$RUNNING"; }; nohup() { :; }
  NODE_BIN=node CLI_JS=/x/cli.js PORT=20128 INSTALL_DIR=/ DATA_DIR="$(mktemp -d)" CLI_HOST="" HEALTH_HOST=127.0.0.1
  capture_cli_state; start_cli; echo "health=$HEALTH_HOST"`], { env: { ...process.env, SCRIPT, RUNNING: running }, encoding: "utf8" });

it.skipIf(process.platform === "win32").each([
  ["--tray --skip-update --host 127.0.0.1", "--host 127.0.0.1", "127.0.0.1"],
  ["-H 10.0.0.5 --tray", "--host 10.0.0.5", "10.0.0.5"],
  ["--host ::1", "--host ::1", "[::1]"],
  ["--host 0.0.0.0", "--host 0.0.0.0", "127.0.0.1"],
  ["--tray", null, "127.0.0.1"],
])("restarts `cli.js %s` on the same address", (args, host, health) => {
  const { stdout, stderr, status } = restart(`node /x/cli.js ${args}`);
  expect(stderr).toBe("");
  expect(status).toBe(0);
  expect(stdout.match(/Starting:.*?(--host \S+)?\s*$/m)[1] ?? null).toBe(host);
  expect(stdout).toContain(`health=${health}\n`);
});
