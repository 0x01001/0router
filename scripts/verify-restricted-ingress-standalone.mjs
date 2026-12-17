#!/usr/bin/env node
/**
 * Post-build HTTP integration smoke verifier for standalone bundles
 * (`.next/standalone` or `cli/app`).
 *
 * Boots `custom-server.js` on an ephemeral port with an isolated temp DATA_DIR
 * and verifies real end-to-end Layer 1 -> Layer 2 -> Layer 3 restricted-ingress
 * enforcement while confirming localhost remains unaffected.
 *
 * Usage:
 *   node scripts/verify-restricted-ingress-standalone.mjs [--bundle <dir>]
 */
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function parseArgs(argv) {
  let bundleDir = path.join(repoRoot, ".next", "standalone");
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--bundle" && argv[i + 1]) {
      bundleDir = path.resolve(argv[i + 1]);
      i++;
    }
  }
  return { bundleDir };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

function httpRequest(port, { method = "GET", reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function rawTcpRequest(port, rawBytes, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: "127.0.0.1", port }, () => sock.write(rawBytes));
    const chunks = [];
    const timer = setTimeout(() => {
      sock.destroy();
      resolve(Buffer.concat(chunks).toString("utf8"));
    }, timeoutMs);
    sock.on("data", (c) => chunks.push(c));
    sock.on("close", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    sock.on("error", (err) => {
      clearTimeout(timer);
      if (chunks.length > 0) resolve(Buffer.concat(chunks).toString("utf8"));
      else reject(err);
    });
  });
}

async function waitForHealth(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await httpRequest(port, { reqPath: "/api/health" });
      if (r.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("Standalone custom-server.js did not become healthy in time");
}

async function main() {
  const { bundleDir } = parseArgs(process.argv.slice(2));
  const serverPath = path.join(bundleDir, "custom-server.js");
  const corePath = path.join(bundleDir, "restricted-ingress-core.cjs");
  assert.ok(fs.existsSync(serverPath), `Missing custom-server.js in ${bundleDir}`);
  assert.ok(fs.existsSync(corePath), `Missing restricted-ingress-core.cjs in ${bundleDir}`);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-standalone-smoke-"));
  const port = await getFreePort();
  const token = "smoke-secret-token-verify";

  const child = spawn(process.execPath, [serverPath], {
    cwd: bundleDir,
    env: {
      ...process.env,
      NODE_ENV: "production",
      PORT: String(port),
      HOSTNAME: "127.0.0.1",
      DATA_DIR: tmpDir,
      RESTRICTED_INGRESS_MODE: "enforce",
      RESTRICTED_INGRESS_DOMAINS: ".ngrok-free.dev",
      RESTRICTED_INGRESS_TOKEN: token,
      RESTRICTED_INGRESS_REQUIRE_RESTRICTED_KEY: "true",
      RESTRICTED_INGRESS_MAX_BODY_BYTES: "4096",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    await waitForHealth(port);

    // 1. Localhost unaffected
    const localModels = await httpRequest(port, {
      reqPath: "/v1/models",
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(localModels.status, 200, `localhost /v1/models expected 200, got ${localModels.status}`);

    // 2. Disallowed routes on restricted ingress (404 non-API / 403 API-like, no CORS)
    for (const [method, p, expected] of [
      ["GET", "/dashboard", 404],
      ["GET", "/_next/static/chunk.js", 404],
      ["GET", "/api/keys", 403],
      ["GET", "/v1/models", 403],
      ["POST", "/v1/chat/completions/", 403],
    ]) {
      const r = await httpRequest(port, {
        method,
        reqPath: p,
        headers: { Host: "smoke.ngrok-free.dev", "Content-Type": "application/json" },
        body: method === "POST" ? JSON.stringify({ model: "openai/gpt-4o", messages: [{ role: "user", content: "hi" }] }) : null,
      });
      assert.equal(r.status, expected, `${method} ${p} expected ${expected}, got ${r.status}`);
      assert.equal(r.headers["access-control-allow-origin"], undefined, `${p} leaked CORS header`);
    }

    // 3. Content-Encoding gzip -> 415
    const ceRes = await httpRequest(port, {
      method: "POST",
      reqPath: "/v1/chat/completions",
      headers: { Host: "smoke.ngrok-free.dev", "Content-Type": "application/json", "Content-Encoding": "gzip" },
      body: "compressed",
    });
    assert.equal(ceRes.status, 415, `gzip expected 415, got ${ceRes.status}`);

    // 4. Chunked body > cap -> 413
    const chunkedRes = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1",
        port,
        method: "POST",
        path: "/v1/chat/completions",
        headers: { Host: "smoke.ngrok-free.dev", "Content-Type": "application/json", "Transfer-Encoding": "chunked" },
      }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      req.write(`{"messages":[{"role":"user","content":"${"x".repeat(5000)}"}]}`);
      req.end();
    });
    assert.equal(chunkedRes.status, 413, `chunked > cap expected 413, got ${chunkedRes.status}`);

    // 5. Token-only + rewritten host (incl. duplicate & comma-joined token fail-closed)
    const tokSingle = await httpRequest(port, {
      method: "POST",
      reqPath: "/v1/chat/completions",
      headers: { Host: "internal.local", "x-9r-ingress-token": token, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "openai/gpt-4o", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(tokSingle.status, 401, `token-only POST expected 401, got ${tokSingle.status}`);
    assert.equal(tokSingle.headers["access-control-allow-origin"], undefined);

    const tokDup = await rawTcpRequest(
      port,
      `GET /v1/models HTTP/1.1\r\nHost: internal.local\r\nx-9r-ingress-token: junk\r\nx-9r-ingress-token: ${token}\r\nConnection: close\r\n\r\n`
    );
    assert.ok(tokDup.startsWith("HTTP/1.1 403"), `duplicate token expected 403, got ${tokDup.split("\r\n")[0]}`);

    // 6. WebSocket upgrade blocked -> 403
    const ws = await rawTcpRequest(
      port,
      `GET /_next/webpack-hmr HTTP/1.1\r\nHost: smoke.ngrok-free.dev\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`
    );
    assert.ok(ws.startsWith("HTTP/1.1 403"), `ws upgrade expected 403, got ${ws.split("\r\n")[0]}`);

    console.log(`[restricted-ingress-smoke] PASS (${bundleDir})`);
  } finally {
    child.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("[restricted-ingress-smoke] FAILED:", err);
  process.exit(1);
});
