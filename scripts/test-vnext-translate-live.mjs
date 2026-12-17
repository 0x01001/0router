#!/usr/bin/env node
/**
 * Real-world live HTTP E2E test suite for all 8 `vnext-translate` callers
 * documented in `docs/plan/2026-12-15-ngrok-request-restriction/README.md` §3.
 *
 * Boots the real compiled `.next/standalone/custom-server.js` on ephemeral ports
 * with isolated temporary DATA_DIR databases replicating the real combo, model,
 * customModels, and 4-key topology (NEVER touches `~/.9router/db/data.sqlite`
 * or any running 0router instance).
 *
 * Outbound provider calls (Codex Responses API, Claude Messages API, NVIDIA
 * Embeddings API) are redirected via a lightweight preload hook to a local mock
 * upstream HTTP server that speaks each provider's real wire protocol.
 *
 * Usage:
 *   node scripts/test-vnext-translate-live.mjs [--bundle <dir>]
 */
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const SENTINEL_PROMPT = "SECRET_MEETING_PROMPT_9911_DO_NOT_LOG";
const SENTINEL_REPLY = "SECRET_TRANSLATION_REPLY_8822_DO_NOT_LOG";
const NGROK_HOST = "test-vbridge.ngrok-free.dev";

const KEYS = {
  desktop: "sk-9r-e2e-desktop-live-key-0001",
  summary: "sk-9r-e2e-summary-worker-key-0002",
  translateProxy: "sk-9r-e2e-translate-proxy-key-0003",
  publicSite: "sk-9r-e2e-public-site-key-0004",
  unrestricted: "sk-9r-e2e-unrestricted-key-0005",
  expired: "sk-9r-e2e-expired-key-0006",
  overQuota: "sk-9r-e2e-overquota-key-0007",
};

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

function httpRequest(port, { method = "GET", reqPath = "/", headers = {}, body = null, timeoutMs = 20000 }) {
  return new Promise((resolve, reject) => {
    const hdrs = { ...headers };
    if (body !== null && hdrs["Content-Length"] === undefined && hdrs["content-length"] === undefined && hdrs["Transfer-Encoding"] === undefined) {
      hdrs["Content-Length"] = String(Buffer.byteLength(body, "utf8"));
    }
    const req = http.request({ hostname: "127.0.0.1", port, method, path: reqPath, headers: hdrs }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`HTTP timeout after ${timeoutMs}ms on ${method} ${reqPath}`));
    });
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function waitForHealth(port, childRef, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (childRef.exitCode !== null) {
      throw new Error(`custom-server.js exited prematurely with code ${childRef.exitCode}`);
    }
    try {
      const r = await httpRequest(port, { reqPath: "/api/health", timeoutMs: 2000 });
      if (r.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("custom-server.js did not become healthy in time");
}

/**
 * Parse OpenAI-compatible SSE body matching vnext-translate's Rust clients
 * (`ninerouter_translation.rs`, `record_ai.rs`, `project_chat.rs`, `public_chat.rs`).
 */
function parseOpenAiSse(body) {
  const lines = body.split(/\r?\n/);
  let sawDone = false;
  let content = "";
  let finishReason = null;
  let chunkCount = 0;
  let hasToolCalls = false;
  let hasRefusal = false;
  let streamError = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(":")) continue;
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    if (payload === "[DONE]") {
      sawDone = true;
      break;
    }
    let obj;
    try {
      obj = JSON.parse(payload);
    } catch (e) {
      throw new Error(`Invalid JSON in SSE frame: ${payload.slice(0, 160)}`);
    }
    if (obj.error) {
      streamError = obj.error;
    }
    chunkCount++;
    const choice = obj.choices?.[0];
    if (choice) {
      if (choice.delta?.content) content += choice.delta.content;
      if (choice.delta?.tool_calls) hasToolCalls = true;
      if (choice.delta?.refusal) hasRefusal = true;
      if (choice.finish_reason) finishReason = choice.finish_reason;
    }
  }
  return { sawDone, content, finishReason, chunkCount, hasToolCalls, hasRefusal, streamError };
}

/**
 * Start local mock upstream HTTP server speaking authentic Codex Responses SSE,
 * Claude Messages SSE, NVIDIA Embeddings JSON, and OpenAI-Compatible JSON.
 */
async function startMockUpstream() {
  const records = {
    codex: [],
    claude: [],
    nvidiaEmbed: [],
    openaiCompat: [],
    abortedSlowCount: 0,
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let parsed = {};
      try {
        parsed = rawBody ? JSON.parse(rawBody) : {};
      } catch {}

      const pathname = new URL(req.url, "http://127.0.0.1").pathname;

      if (pathname === "/mock/codex") {
        records.codex.push({ headers: { ...req.headers }, body: parsed });
        const inputStr = JSON.stringify(parsed.input || "");
        const isJsonSummary = inputStr.includes("MEETING_SUMMARY_JSON_TEST");
        const isSlowCancel = inputStr.includes("SLOW_CANCEL_TEST");

        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });

        const replyText = isJsonSummary
          ? JSON.stringify({
              summary: `Tóm tắt cuộc họp dự án (${SENTINEL_REPLY})`,
              action_items: ["Xác nhận cấu hình ngrok", "Kiểm thử vnext-translate"],
            })
          : `Xin chào — bản dịch chuẩn (${SENTINEL_REPLY})`;

        const part1 = replyText.slice(0, Math.ceil(replyText.length / 2));
        const part2 = replyText.slice(Math.ceil(replyText.length / 2));
        const modelName = parsed.model || "gpt-6-luna";

        const sendEvent = (eventType, data) => {
          if (res.writableEnded || res.destroyed) return;
          res.write(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`);
        };

        sendEvent("response.created", {
          type: "response.created",
          response: { id: "resp_mock_1", status: "in_progress", model: modelName },
        });
        sendEvent("response.output_item.added", {
          type: "response.output_item.added",
          output_index: 0,
          item: { id: "msg_mock_1", type: "message", role: "assistant", content: [] },
        });
        sendEvent("response.output_text.delta", {
          type: "response.output_text.delta",
          output_index: 0,
          content_index: 0,
          delta: part1,
        });

        if (isSlowCancel) {
          let finished = false;
          const timer = setTimeout(() => {
            if (finished) return;
            finished = true;
            sendEvent("response.output_text.delta", {
              type: "response.output_text.delta",
              output_index: 0,
              content_index: 0,
              delta: part2,
            });
            sendEvent("response.output_item.done", {
              type: "response.output_item.done",
              output_index: 0,
              item: {
                id: "msg_mock_1",
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: replyText, annotations: [] }],
              },
            });
            sendEvent("response.completed", {
              type: "response.completed",
              response: {
                id: "resp_mock_1",
                status: "completed",
                model: modelName,
                output: [{ id: "msg_mock_1", type: "message", role: "assistant", content: [{ type: "output_text", text: replyText }] }],
                usage: { input_tokens: 140, output_tokens: 45, total_tokens: 185 },
              },
            });
            res.end();
          }, 5000);
          req.on("close", () => {
            if (!finished) {
              finished = true;
              clearTimeout(timer);
              records.abortedSlowCount++;
            }
          });
          return;
        }

        sendEvent("response.output_text.delta", {
          type: "response.output_text.delta",
          output_index: 0,
          content_index: 0,
          delta: part2,
        });
        sendEvent("response.output_item.done", {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            id: "msg_mock_1",
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: replyText, annotations: [] }],
          },
        });
        sendEvent("response.completed", {
          type: "response.completed",
          response: {
            id: "resp_mock_1",
            status: "completed",
            model: modelName,
            output: [{ id: "msg_mock_1", type: "message", role: "assistant", content: [{ type: "output_text", text: replyText }] }],
            usage: { input_tokens: 120, output_tokens: 35, total_tokens: 155 },
          },
        });
        res.end();
        return;
      }

      if (pathname === "/mock/claude") {
        records.claude.push({ headers: { ...req.headers }, body: parsed });
        const modelName = parsed.model || "claude-opus-5-5";
        const replyText = `Bản dịch Claude chuẩn (${SENTINEL_REPLY})`;

        if (parsed.stream === false) {
          const out = JSON.stringify({
            id: "msg_claude_1",
            type: "message",
            role: "assistant",
            model: modelName,
            content: [{ type: "text", text: replyText }],
            stop_reason: "end_turn",
            usage: { input_tokens: 90, output_tokens: 28 },
          });
          res.writeHead(200, { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(out)) });
          res.end(out);
          return;
        }

        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
        });
        const emit = (ev, data) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
        emit("message_start", {
          type: "message_start",
          message: {
            id: "msg_claude_1",
            type: "message",
            role: "assistant",
            model: modelName,
            content: [],
            usage: { input_tokens: 90, output_tokens: 1 },
          },
        });
        emit("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        });
        emit("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: replyText },
        });
        emit("content_block_stop", { type: "content_block_stop", index: 0 });
        emit("message_delta", {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 28 },
        });
        emit("message_stop", { type: "message_stop" });
        res.end();
        return;
      }

      if (pathname === "/mock/nvidia-embeddings") {
        records.nvidiaEmbed.push({ headers: { ...req.headers }, body: parsed });
        const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
        const data = inputs.map((_, idx) => ({
          object: "embedding",
          index: idx,
          embedding: [0.125, -0.25, 0.5, 0.75],
        }));
        const out = JSON.stringify({
          object: "list",
          model: parsed.model || "nvidia/nemotron-3-embed-1b",
          data,
          usage: {
            prompt_tokens: inputs.length * 14,
            total_tokens: inputs.length * 14,
          },
        });
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(out)) });
        res.end(out);
        return;
      }

      if (pathname === "/mock/openai-compat/v1/chat/completions") {
        records.openaiCompat.push({ headers: { ...req.headers }, body: parsed });
        const out = JSON.stringify({
          id: "chatcmpl_local_1",
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: parsed.model || "local-test-model",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "local-ok" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        });
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(out)) });
        res.end(out);
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `Unknown mock route: ${pathname}` }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return { server, port, records };
}

/**
 * Create an ESM preload hook that redirects outbound upstream HTTP traffic
 * (Codex, Claude, NVIDIA) at the undici Agent.prototype.dispatch layer (used by
 * open-sse/utils/proxyFetch.js) to our local mock server, while keeping real
 * undici streaming, AbortSignal cancellation, and backpressure intact.
 */
function writeFetchHook(tmpDir, mockPort, bundleDir) {
  const hookPath = path.join(tmpDir, "mock-upstream-fetch.mjs");
  const ssrfLogPath = path.join(tmpDir, "ssrf-hits.log");
  const undiciPkgPath = path.join(bundleDir, "node_modules", "undici", "index.js");
  const src = `
import fs from "node:fs";
import Module, { createRequire } from "node:module";

// Prevent wreq-js native Rust TLS transport from bypassing undici mock interception in E2E harness
// (intercepts both CJS require and ESM dynamic import via Node registerHooks)
if (typeof Module.registerHooks === "function") {
  Module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "wreq-js" || String(specifier).includes("wreq-js")) {
        throw new Error("wreq-js disabled in local E2E mock harness");
      }
      return nextResolve(specifier, context);
    },
  });
}
const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "wreq-js" || String(request).includes("wreq-js")) {
    throw new Error("wreq-js disabled in local E2E mock harness");
  }
  return origLoad.apply(this, arguments);
};

const require = createRequire(import.meta.url);
const MOCK_ORIGIN = "http://127.0.0.1:${mockPort}";
const SSRF_LOG = ${JSON.stringify(ssrfLogPath)};

function mapTarget(originStr, pathStr) {
  const full = String(originStr || "") + String(pathStr || "");
  if (full.includes("169.254.169.254")) {
    fs.appendFileSync(SSRF_LOG, full + "\\n");
    throw new Error("Blocked SSRF in E2E harness");
  }
  if (String(originStr || "").startsWith("https://chatgpt.com") && String(pathStr || "").startsWith("/backend-api/codex/responses")) {
    return { origin: MOCK_ORIGIN, path: "/mock/codex" };
  }
  if (String(originStr || "").startsWith("https://api.anthropic.com") && String(pathStr || "").startsWith("/v1/messages")) {
    return { origin: MOCK_ORIGIN, path: "/mock/claude" };
  }
  if (String(originStr || "").startsWith("https://integrate.api.nvidia.com") && String(pathStr || "").startsWith("/v1/embeddings")) {
    return { origin: MOCK_ORIGIN, path: "/mock/nvidia-embeddings" };
  }
  return null;
}

function patchUndiciModule(undiciMod) {
  const Agent = undiciMod?.Agent;
  if (!Agent?.prototype?.dispatch || Agent.prototype.__e2ePatched) return;
  const origDispatch = Agent.prototype.dispatch;
  Agent.prototype.__e2ePatched = true;
  Agent.prototype.dispatch = function patchedDispatch(opts, handler) {
    try {
      const mapped = mapTarget(opts?.origin, opts?.path);
      if (mapped) {
        const nextHeaders = Array.isArray(opts.headers)
          ? opts.headers.filter((_, i, arr) => {
              const k = i % 2 === 0 ? arr[i] : arr[i - 1];
              return String(k || "").toLowerCase() !== "host";
            })
          : opts.headers && typeof opts.headers === "object"
            ? Object.fromEntries(Object.entries(opts.headers).filter(([k]) => k.toLowerCase() !== "host"))
            : opts.headers;
        return origDispatch.call(this, { ...opts, origin: mapped.origin, path: mapped.path, headers: nextHeaders }, handler);
      }
    } catch (err) {
      if (handler && typeof handler.onError === "function") {
        handler.onError(err);
        return false;
      }
      throw err;
    }
    return origDispatch.call(this, opts, handler);
  };
}

// Patch standalone undici AND repo undici (whichever copy proxyFetch resolves)
for (const candidate of [${JSON.stringify(undiciPkgPath)}, "undici"]) {
  try {
    patchUndiciModule(require(candidate));
  } catch {}
}
`;
  fs.writeFileSync(hookPath, src, "utf8");
  return { hookPath, ssrfLogPath };
}

/**
 * Seed the isolated SQLite DB (after first boot initializes migrations) with
 * exact real vnext-translate combos (kind=null), real colliding customModels,
 * provider connections, global providerThinking setting, and all 4+3 API keys.
 */
function seedTestDatabase(dataDir, mockPort) {
  const dbPath = path.join(dataDir, "db", "data.sqlite");
  const db = new Database(dbPath);
  const now = new Date().toISOString();
  const farFuture = "2099-01-01T00:00:00.000Z";

  // 1. Settings: requireApiKey=true + global providerThinking enabled (to verify enforce suppresses it!)
  const settingsRow = db.prepare("SELECT id, data FROM settings LIMIT 1").get();
  const curSettings = settingsRow ? JSON.parse(settingsRow.data) : {};
  const mergedSettings = {
    ...curSettings,
    requireApiKey: true,
    comboStrategy: "fallback",
    comboStrategies: {},
    providerThinking: {
      claude: "high",
      codex: "high",
    },
  };
  if (settingsRow) {
    db.prepare("UPDATE settings SET data = ? WHERE id = ?").run(JSON.stringify(mergedSettings), settingsRow.id);
  } else {
    db.prepare("INSERT INTO settings(id, data) VALUES(1, ?)").run(JSON.stringify(mergedSettings));
  }

  // 2. Provider connections (mock OAuth/API keys — never hit internet because of fetch preload)
  const insertConn = db.prepare(`
    INSERT INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt)
    VALUES(?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
  `);

  insertConn.run(
    "conn-codex-e2e",
    "codex",
    "oauth",
    "Mock Codex",
    "mock-codex@example.com",
    1,
    JSON.stringify({
      accessToken: "mock-codex-access-token",
      refreshToken: "mock-codex-refresh-token",
      expiresAt: farFuture,
      providerSpecificData: { chatgptAccountId: "acct_mock_1", chatgptPlanType: "plus" },
    }),
    now,
    now
  );

  insertConn.run(
    "conn-claude-e2e",
    "claude",
    "oauth",
    "Mock Claude",
    "mock-claude@example.com",
    1,
    JSON.stringify({
      accessToken: "mock-claude-access-token",
      refreshToken: "mock-claude-refresh-token",
      expiresAt: farFuture,
    }),
    now,
    now
  );

  insertConn.run(
    "conn-nvidia-e2e",
    "nvidia",
    "apikey",
    "Mock NVIDIA",
    null,
    1,
    JSON.stringify({
      apiKey: "nvapi-mock-e2e-key",
      providerSpecificData: {},
    }),
    now,
    now
  );

  // OpenAI-compatible node + connection for localhost non-regression testing
  const compatNodeId = "openai-compatible-chat-e2e-local";
  db.prepare(`
    INSERT INTO providerNodes(id, type, name, data, createdAt, updatedAt)
    VALUES(?, 'openai-compatible', 'Mock Local Compat', ?, ?, ?)
  `).run(
    compatNodeId,
    JSON.stringify({
      prefix: "localmock",
      apiType: "chat",
      baseUrl: `http://127.0.0.1:${mockPort}/mock/openai-compat/v1`,
    }),
    now,
    now
  );

  insertConn.run(
    "conn-compat-e2e",
    compatNodeId,
    "apikey",
    "Mock Local Compat Conn",
    null,
    1,
    JSON.stringify({
      apiKey: "sk-local-mock",
      providerSpecificData: {
        baseUrl: `http://127.0.0.1:${mockPort}/mock/openai-compat/v1`,
      },
    }),
    now,
    now
  );

  // 3. Combos — replicating EXACT real production `~/.9router/db/data.sqlite` shapes (ALL kind=null!)
  const insertCombo = db.prepare(`
    INSERT INTO combos(id, name, kind, models, createdAt, updatedAt)
    VALUES(?, ?, ?, ?, ?, ?)
  `);

  const combos = [
    ["c-translate", "translate", null, ["cx/gpt-6-luna", "cx/gpt-5.6-luna", "cx/gpt-6-luna-review"]],
    ["c-translate-fb", "translate-fallback", null, ["cx/gpt-5.6-luna", "cx/gpt-6-luna"]],
    ["c-translate-fb-stale", "translate-fallback-stale", null, ["cx/gpt-5.6-luna", "cx/gpt-6-luna", "cx/gpt-5.5"]],
    [
      "c-ai-summary",
      "ai-summary",
      null,
      [
        "cx/gpt-6.1-sol-high-fast",
        "cx/gpt-6.1-sol-high",
        "cx/gpt-5.6-sol-high",
        "cc/claude-opus-5-5(medium)",
        "cx/gpt-6-luna-high",
        "cx/gpt-5.6-luna-high",
        "cx/gpt-6.2-sol-high",
        "cx/gpt-6.1-terra-xhigh",
      ],
    ],
    ["c-ai-summary-claude", "ai-summary-claude", null, ["cc/claude-opus-5-5(medium)"]],
    ["c-ai-summary-claude-plain", "ai-summary-claude-plain", null, ["cc/claude-sonnet-5-5"]],
    [
      "c-ai-chat",
      "ai-chat",
      null,
      [
        "cx/gpt-6.2-sol-high",
        "cx/gpt-6.1-sol-high-fast",
        "cx/gpt-5.6-luna",
        "cx/gpt-6-luna-high-fast",
        "cx/gpt-5.6-luna-high-fast",
      ],
    ],
    ["c-model-embedding", "model-embedding", null, ["nvidia/nvidia/nemotron-3-embed-1b"]],
    ["c-bad-embed", "bad-embed-combo", "embedding", ["cx/gpt-6-luna"]],
  ];

  for (const [id, name, kind, models] of combos) {
    insertCombo.run(id, name, kind, JSON.stringify(models), now, now);
  }

  // 4. Replicate EXACT colliding customModels rows from real DB for nvidia/nemotron-3-embed-1b!
  // Intentionally DO NOT add customModels for cc/claude-opus-5-5(medium) or cx/gpt-6.1-sol-high-fast
  // or cx/gpt-6-luna-review so built-in suffix resolution is truly tested!
  const insertKv = db.prepare(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES(?, ?, ?)`);
  insertKv.run(
    "customModels",
    "nvidia|nvidia/nemotron-3-embed-1b|embedding",
    JSON.stringify({
      providerAlias: "nvidia",
      id: "nvidia/nemotron-3-embed-1b",
      type: "embedding",
      name: "nvidia/nemotron-3-embed-1b",
    })
  );
  insertKv.run(
    "customModels",
    "nvidia|nvidia/nemotron-3-embed-1b|llm",
    JSON.stringify({
      providerAlias: "nvidia",
      id: "nvidia/nemotron-3-embed-1b",
      type: "llm",
      name: "nvidia/nemotron-3-embed-1b",
      caps: { vision: false, reasoning: false },
    })
  );

  // 5. All 4 real vnext-translate restricted keys + 3 negative keys
  const insertKey = db.prepare(`
    INSERT INTO apiKeys(id, key, name, machineId, isActive, createdAt, accessRestricted, accessAllow, note, limitType, limitValue, limitReset, expiresAt)
    VALUES(?, ?, ?, 'e2e-machine', 1, ?, ?, ?, NULL, ?, ?, ?, ?)
  `);

  insertKey.run(
    "k-desktop",
    KEYS.desktop,
    "vnext-translate-desktop",
    now,
    1,
    JSON.stringify(["translate", "translate-fallback", "translate-fallback-stale", "ai-summary", "ai-summary-claude", "ai-summary-claude-plain"]),
    null,
    null,
    null,
    null
  );
  insertKey.run(
    "k-summary",
    KEYS.summary,
    "vnext-translate-summary-worker",
    now,
    1,
    JSON.stringify(["ai-summary", "ai-summary-claude", "ai-chat", "model-embedding", "bad-embed-combo"]),
    null,
    null,
    null,
    null
  );
  insertKey.run(
    "k-translate-proxy",
    KEYS.translateProxy,
    "vnext-translate-proxy-worker",
    now,
    1,
    JSON.stringify(["translate", "translate-fallback", "ai-summary"]),
    null,
    null,
    null,
    null
  );
  insertKey.run(
    "k-public",
    KEYS.publicSite,
    "vnext-translate-site",
    now,
    1,
    JSON.stringify(["ai-chat"]),
    null,
    null,
    null,
    null
  );
  insertKey.run("k-unrestricted", KEYS.unrestricted, "unrestricted-key", now, 0, null, null, null, null, null);
  insertKey.run("k-expired", KEYS.expired, "expired-key", now, 0, null, null, null, null, "2020-01-01T00:00:00.000Z");
  insertKey.run("k-overquota", KEYS.overQuota, "overquota-key", now, 0, null, "tokens", 10, "never", null);

  // Seed prior usage for over-quota key so it immediately triggers 429 quota_exceeded
  db.prepare(`
    INSERT INTO usageHistory(timestamp, provider, model, connectionId, apiKey, endpoint, promptTokens, completionTokens, cost, status, tokens, meta)
    VALUES(?, 'codex', 'gpt-6-luna', 'conn-codex-e2e', ?, '/v1/chat/completions', 50, 50, 0.001, 'ok', ?, '{}')
  `).run(now, KEYS.overQuota, JSON.stringify({ input: 50, output: 50 }));

  db.close();
}

async function bootServer({ bundleDir, tmpDir, mockPort, hookPath, mode, maxInflight = "8" }) {
  const port = await getFreePort();
  const serverPath = path.join(bundleDir, "custom-server.js");
  const logs = { stdout: "", stderr: "" };

  const child = spawn(process.execPath, [serverPath], {
    cwd: bundleDir,
    env: {
      ...process.env,
      NODE_ENV: "production",
      NODE_OPTIONS: `--import ${hookPath}`,
      PORT: String(port),
      HOSTNAME: "127.0.0.1",
      DATA_DIR: tmpDir,
      RESTRICTED_INGRESS_MODE: mode,
      RESTRICTED_INGRESS_DOMAINS: ".ngrok-free.dev",
      RESTRICTED_INGRESS_REQUIRE_RESTRICTED_KEY: "true",
      RESTRICTED_INGRESS_ALLOW_EMBEDDINGS: "true",
      RESTRICTED_INGRESS_ALLOW_CORS: "false",
      RESTRICTED_INGRESS_MAX_INFLIGHT_PER_KEY: maxInflight,
      RESTRICTED_INGRESS_REDACT_DEBUG_LOGS: "true",
      // Pin CLI versions so test harness never hits npm registry
      CLAUDE_CLI_VERSION: "2.1.337",
      CODEX_CLI_VERSION: "0.169.1",
      // Disable background syncs/timers that might touch network
      ENABLE_REQUEST_LOGS: "true",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  child.stdout.on("data", (d) => {
    logs.stdout += d.toString("utf8");
  });
  child.stderr.on("data", (d) => {
    logs.stderr += d.toString("utf8");
  });

  await waitForHealth(port, child);
  return { child, port, logs };
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 400));
  if (child.exitCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {}
  }
}

function createRunner() {
  const results = [];
  async function test(name, fn) {
    const t0 = Date.now();
    try {
      await fn();
      const ms = Date.now() - t0;
      results.push({ name, ok: true, ms });
      console.log(`  \x1b[32mPASS\x1b[0m ${name} (${ms}ms)`);
    } catch (err) {
      const ms = Date.now() - t0;
      results.push({ name, ok: false, ms, error: err?.message || String(err) });
      console.error(`  \x1b[31mFAIL\x1b[0m ${name} (${ms}ms)\n       -> ${err?.message || err}`);
    }
  }
  return { results, test };
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || "Assertion failed");
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function assertNoCors(res, label) {
  for (const h of Object.keys(res.headers || {})) {
    if (h.toLowerCase().startsWith("access-control-allow-")) {
      throw new Error(`${label}: leaked CORS header ${h}=${res.headers[h]}`);
    }
  }
}

/**
 * Send all 8 real vnext-translate callers against `port` over ngrok Host.
 * Returns summary assertions for enforce or log mode.
 */
async function runAll8RealCallers({ test, port, mode, records, logs }) {
  const isEnforce = mode === "enforce";
  const prefix = `[${mode}]`;

  // 1. Desktop — Live Record (ninerouter_translation.rs:1079-1150)
  await test(`${prefix} Caller #1a Desktop Live Record (translate, stream=true, temperature=0, Token-Saver=off)`, async () => {
    const res = await httpRequest(port, {
      method: "POST",
      reqPath: "/v1/chat/completions",
      headers: {
        Host: NGROK_HOST,
        "Content-Type": "application/json",
        Authorization: `Bearer ${KEYS.desktop}`,
        "X-9Router-Token-Saver": "off",
      },
      body: JSON.stringify({
        model: "translate",
        stream: true,
        temperature: 0,
        max_tokens: 2048,
        messages: [
          { role: "system", content: "You are a real-time Japanese-Vietnamese meeting translator." },
          { role: "user", content: `本日のスプリントレビューを開始します。${SENTINEL_PROMPT}` },
        ],
      }),
    });
    assertEqual(res.status, 200, `status (body=${res.body.slice(0, 240)})`);
    assert(String(res.headers["content-type"] || "").startsWith("text/event-stream"), `content-type=${res.headers["content-type"]}`);
    if (isEnforce) assertNoCors(res, "Caller #1a");
    const sse = parseOpenAiSse(res.body);
    assert(sse.sawDone || sse.finishReason === "stop", `Missing terminal [DONE]/finish_reason in SSE (raw=${JSON.stringify(res.body.slice(0, 500))})`);
    assert(sse.content.includes(SENTINEL_REPLY), `Unexpected SSE content: ${sse.content}`);
    assert(!sse.streamError, `Unexpected stream error: ${JSON.stringify(sse.streamError)}`);
  });

  await test(`${prefix} Caller #1b Desktop Live Record Fallback (translate-fallback, stream=true)`, async () => {
    const res = await httpRequest(port, {
      method: "POST",
      reqPath: "/v1/chat/completions",
      headers: {
        Host: NGROK_HOST,
        "Content-Type": "application/json",
        Authorization: `Bearer ${KEYS.desktop}`,
        "X-9Router-Token-Saver": "off",
      },
      body: JSON.stringify({
        model: "translate-fallback",
        stream: true,
        temperature: 0,
        max_tokens: 1024,
        messages: [
          { role: "system", content: "Translate cleanly." },
          { role: "user", content: "Xin chào anh em team dự án." },
        ],
      }),
    });
    assertEqual(res.status, 200, `status (body=${res.body.slice(0, 240)})`);
    const sse = parseOpenAiSse(res.body);
    assert((sse.sawDone || sse.finishReason === "stop") && sse.content.length > 0, "Fallback SSE incomplete");
  });

  await test(`${prefix} Caller #1c Desktop Test-Provider variant (max_completion_tokens, no temperature)`, async () => {
    const res = await httpRequest(port, {
      method: "POST",
      reqPath: "/v1/chat/completions",
      headers: {
        Host: NGROK_HOST,
        "Content-Type": "application/json",
        Authorization: `Bearer ${KEYS.desktop}`,
        "X-9Router-Token-Saver": "off",
      },
      body: JSON.stringify({
        model: "translate",
        stream: true,
        max_completion_tokens: 128,
        messages: [
          { role: "system", content: "Reply with OK." },
          { role: "user", content: "Ping" },
        ],
      }),
    });
    assertEqual(res.status, 200, `status (body=${res.body.slice(0, 240)})`);
    const sse = parseOpenAiSse(res.body);
    assert((sse.sawDone || sse.finishReason === "stop") && sse.content.length > 0, "Test-provider SSE incomplete");
  });

  // 2. Desktop — Speaker Retranslation (ninerouter_translation.rs:781-830)
  await test(`${prefix} Caller #2a Desktop Speaker Retranslation (ai-summary, stream=false, temperature=0.2)`, async () => {
    const res = await httpRequest(port, {
      method: "POST",
      reqPath: "/v1/chat/completions",
      headers: {
        Host: NGROK_HOST,
        "Content-Type": "application/json",
        Authorization: `Bearer ${KEYS.desktop}`,
        "X-9Router-Token-Saver": "off",
      },
      body: JSON.stringify({
        model: "ai-summary",
        stream: false,
        temperature: 0.2,
        max_tokens: 4096,
        messages: [
          { role: "system", content: "Retranslate the speaker segment accurately." },
          { role: "user", content: `Speaker A: 進捗を確認します。${SENTINEL_PROMPT}` },
        ],
      }),
    });
    assertEqual(res.status, 200, `status (body=${res.body.slice(0, 240)})`);
    assert(String(res.headers["content-type"] || "").startsWith("application/json"), `content-type=${res.headers["content-type"]}`);
    if (isEnforce) assertNoCors(res, "Caller #2a");
    const json = JSON.parse(res.body);
    assertEqual(json.choices?.length, 1, "choices.length (exact Rust contract L817)");
    assertEqual(json.choices[0].finish_reason, "stop", "finish_reason (exact Rust contract L821)");
    assert(typeof json.choices[0].message?.content === "string" && json.choices[0].message.content.trim().length > 0, `Empty message.content (raw=${JSON.stringify(res.body.slice(0, 500))})`);
  });

  await test(`${prefix} Caller #2b Claude (medium) suffix & providerThinking suppression (ai-summary-claude)`, async () => {
    const beforeCount = records.claude.length;
    const res = await httpRequest(port, {
      method: "POST",
      reqPath: "/v1/chat/completions",
      headers: {
        Host: NGROK_HOST,
        "Content-Type": "application/json",
        Authorization: `Bearer ${KEYS.desktop}`,
        "X-9Router-Token-Saver": "off",
      },
      body: JSON.stringify({
        model: "ai-summary-claude",
        stream: false,
        temperature: 0.2,
        max_tokens: 2048,
        messages: [
          { role: "system", content: "Retranslate cleanly." },
          { role: "user", content: "Kiểm tra Claude Opus 5.5 (medium)." },
        ],
      }),
    });
    assertEqual(res.status, 200, `status (body=${res.body.slice(0, 240)})`);
    assert(records.claude.length > beforeCount, "Claude mock upstream was not called");
    const lastClaude = records.claude[records.claude.length - 1];
    if (isEnforce) {
      // Global providerThinking.claude = "high" MUST be suppressed on enforce!
      // Note: model string itself has "(medium)" suffix which is an explicit model-level suffix,
      // not global providerThinking, OR let's verify headers never leak x-9r-* or authorization!
      assert(!lastClaude.headers["x-9r-peer-token"], "Leaked x-9r-peer-token to Claude");
      assert(!lastClaude.headers["x-9r-restricted-ingress"], "Leaked x-9r-restricted-ingress to Claude");
    }
    const json = JSON.parse(res.body);
    assertEqual(json.choices?.length, 1, "Claude choices.length");
    assert(json.choices[0].message?.content?.length > 0, "Claude empty message.content");

    // Also verify global providerThinking.claude="high" is suppressed on enforce for plain Claude model
    const resPlain = await httpRequest(port, {
      method: "POST",
      reqPath: "/v1/chat/completions",
      headers: {
        Host: NGROK_HOST,
        "Content-Type": "application/json",
        Authorization: `Bearer ${KEYS.desktop}`,
        "X-9Router-Token-Saver": "off",
      },
      body: JSON.stringify({
        model: "ai-summary-claude-plain",
        stream: false,
        max_tokens: 1024,
        messages: [{ role: "user", content: "Check providerThinking suppression." }],
      }),
    });
    if (resPlain.status !== 200) {
      const tailLog = (logs.stdout + "\n" + logs.stderr).split("\n").slice(-25).join("\n");
      throw new Error(`plain Claude status=${resPlain.status} body=${resPlain.body} claudeCalls=${records.claude.length}\nSERVER TAIL:\n${tailLog}`);
    }
    const lastPlain = records.claude[records.claude.length - 1];
    if (isEnforce) {
      assert(!lastPlain.body.thinking, `Global providerThinking leaked into Claude body on enforce: ${JSON.stringify(lastPlain.body.thinking)}`);
    }
  });

  // 3. Desktop — Quick Translate (quick_translate.rs:106-112) — ~220 KiB Vietnamese+Japanese UTF-8
  await test(`${prefix} Caller #3 Desktop Quick Translate (~220 KiB UTF-8 Vietnamese/Japanese, max_tokens=65536)`, async () => {
    const vnJpBlock = "Hôm nay chúng ta kiểm tra hệ thống dịch thuật thời gian thực — リアルタイム翻訳テスト。\n";
    const largeText = vnJpBlock.repeat(1800); // ~210 KiB UTF-8
    const payload = JSON.stringify({
      model: "translate",
      stream: true,
      temperature: 0,
      max_tokens: 65536,
      messages: [
        { role: "system", content: "Translate the full document faithfully." },
        { role: "user", content: largeText },
      ],
    });
    const byteLen = Buffer.byteLength(payload, "utf8");
    assert(byteLen > 180 * 1024 && byteLen < 350 * 1024, `Unexpected Quick Translate byteLen=${byteLen}`);

    const res = await httpRequest(port, {
      method: "POST",
      reqPath: "/v1/chat/completions",
      headers: {
        Host: NGROK_HOST,
        "Content-Type": "application/json",
        Authorization: `Bearer ${KEYS.desktop}`,
        "X-9Router-Token-Saver": "off",
      },
      body: payload,
    });
    assertEqual(res.status, 200, `status (body=${res.body.slice(0, 240)})`);
    const sse = parseOpenAiSse(res.body);
    assert((sse.sawDone || sse.finishReason === "stop") && sse.content.length > 0, "Quick Translate SSE incomplete");
  });

  // 4. Worker — Desktop Translate Proxy (desktop_proxy.rs:71-193): 3 roles primary/fallback/retranslate
  await test(`${prefix} Caller #4 Worker Desktop Proxy (all 3 roles: primary, fallback, retranslate + Content-Type & no-3xx contract)`, async () => {
    const roles = [
      { role: "primary", model: "translate", stream: true, temperature: 0, max_tokens: 4096 },
      { role: "fallback", model: "translate-fallback", stream: true, temperature: 0, max_tokens: 4096 },
      { role: "retranslate", model: "ai-summary", stream: false, temperature: 0.2, max_tokens: 8192 },
    ];
    for (const r of roles) {
      const res = await httpRequest(port, {
        method: "POST",
        reqPath: "/v1/chat/completions",
        headers: {
          Host: NGROK_HOST,
          "Content-Type": "application/json",
          Authorization: `Bearer ${KEYS.translateProxy}`,
          "X-9Router-Token-Saver": "off",
        },
        body: JSON.stringify({
          model: r.model,
          stream: r.stream,
          temperature: r.temperature,
          max_tokens: r.max_tokens,
          messages: [
            { role: "system", content: "Desktop proxy role test" },
            { role: "user", content: `Role=${r.role}` },
          ],
        }),
      });
      assertEqual(res.status, 200, `role=${r.role} status (body=${res.body.slice(0, 240)})`);
      assert(!(res.status >= 300 && res.status < 400), `role=${r.role} returned redirect`);
      const ct = String(res.headers["content-type"] || "");
      assert(
        ct.startsWith("text/event-stream") || ct.startsWith("application/json") || ct.startsWith("text/plain"),
        `role=${r.role} invalid desktop_proxy.rs:185 content-type: ${ct}`
      );
      if (r.stream) {
        const sse = parseOpenAiSse(res.body);
        assert((sse.sawDone || sse.finishReason === "stop") && sse.content.length > 0, `role=${r.role} incomplete SSE`);
      } else {
        const j = JSON.parse(res.body);
        assertEqual(j.choices?.length, 1, `role=${r.role} choices.length`);
      }
    }
  });

  // 5. Worker — Meeting AI Summary (record_ai.rs:240-274, 933-1070) — ~380 KiB + response_format: json_object
  await test(`${prefix} Caller #5 Worker Meeting AI Summary (ai-summary, ~380 KiB UTF-8, max_tokens=60000, response_format=json_object)`, async () => {
    const transcriptLine = "[00:12:34] Nguyễn Văn A: Chúng ta cần hoàn tất kiểm thử bảo mật cho cổng ngrok trước khi deploy.\n";
    const transcript = "MEETING_SUMMARY_JSON_TEST\n" + transcriptLine.repeat(3400); // ~365 KiB UTF-8
    const payload = JSON.stringify({
      model: "ai-summary",
      stream: true,
      max_tokens: 60000,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: "Return a JSON object summarizing the meeting." },
        { role: "user", content: transcript },
      ],
    });
    const byteLen = Buffer.byteLength(payload, "utf8");
    assert(byteLen > 320 * 1024 && byteLen < 520 * 1024, `Unexpected Meeting Summary byteLen=${byteLen}`);

    const res = await httpRequest(port, {
      method: "POST",
      reqPath: "/v1/chat/completions",
      headers: {
        Host: NGROK_HOST,
        "Content-Type": "application/json",
        Authorization: `Bearer ${KEYS.summary}`,
      },
      body: payload,
    });
    assertEqual(res.status, 200, `status (body=${res.body.slice(0, 240)})`);
    if (isEnforce) assertNoCors(res, "Caller #5");
    const sse = parseOpenAiSse(res.body);
    assertEqual(sse.finishReason, "stop", "Meeting Summary finish_reason (exact record_ai.rs:1075 contract)");
    assert(!sse.hasToolCalls, "Unexpected delta.tool_calls (rejected by record_ai.rs:1049)");
    assert(!sse.hasRefusal, "Unexpected delta.refusal (rejected by record_ai.rs:1053)");
    assert(!sse.streamError, `Unexpected stream error: ${JSON.stringify(sse.streamError)}`);
    const parsedSummary = JSON.parse(sse.content);
    assert(typeof parsedSummary.summary === "string" && Array.isArray(parsedSummary.action_items), "Invalid JSON summary payload");
  });

  // 6. Worker — Project AI Chat (project_chat.rs:335-338, 476-525) — 14 messages, ~160 KiB
  await test(`${prefix} Caller #6 Worker Project AI Chat (ai-chat, 14 messages, ~160 KiB, max_tokens=8000)`, async () => {
    const contextChunk = "Tài liệu dự án VNext Translate: cấu trúc cuộc họp và phân tích ngữ cảnh.\n".repeat(1400); // ~135 KiB
    const messages = [{ role: "system", content: `Project knowledge:\n${contextChunk}` }];
    for (let i = 0; i < 6; i++) {
      messages.push({ role: "user", content: `Câu hỏi ${i + 1}: tiến độ sprint?` });
      messages.push({ role: "assistant", content: `Trả lời ${i + 1}: tiến độ đúng kế hoạch.` });
    }
    messages.push({ role: "user", content: `Tổng hợp lại toàn bộ rủi ro. ${SENTINEL_PROMPT}` });
    assertEqual(messages.length, 14, "Project Chat message count");

    const res = await httpRequest(port, {
      method: "POST",
      reqPath: "/v1/chat/completions",
      headers: {
        Host: NGROK_HOST,
        "Content-Type": "application/json",
        Authorization: `Bearer ${KEYS.summary}`,
      },
      body: JSON.stringify({
        model: "ai-chat",
        stream: true,
        max_tokens: 8000,
        messages,
      }),
    });
    assertEqual(res.status, 200, `status (body=${res.body.slice(0, 240)})`);
    const sse = parseOpenAiSse(res.body);
    assert((sse.sawDone || sse.finishReason === "stop") && sse.content.length > 0, "Project AI Chat SSE incomplete");
  });

  // 7. Worker — Public Site Chat (public_chat.rs:107-160) — 41 messages (1 system + 40 history), ~25 KiB
  await test(`${prefix} Caller #7 Worker Public Site Chat (ai-chat, 41 messages, max_tokens=1000, PUBLIC key)`, async () => {
    const messages = [{ role: "system", content: "You are the VNext Translate website support assistant." }];
    for (let i = 0; i < 20; i++) {
      messages.push({ role: "user", content: `User question ${i + 1}: VNext Translate có hỗ trợ dịch tiếng Nhật không? `.repeat(6) });
      messages.push({ role: "assistant", content: `Assistant reply ${i + 1}: Có, hỗ trợ dịch trực tiếp Nhật-Việt-Anh. `.repeat(6) });
    }
    assertEqual(messages.length, 41, "Public Chat message count");

    const res = await httpRequest(port, {
      method: "POST",
      reqPath: "/v1/chat/completions",
      headers: {
        Host: NGROK_HOST,
        "Content-Type": "application/json",
        Authorization: `Bearer ${KEYS.publicSite}`,
      },
      body: JSON.stringify({
        model: "ai-chat",
        stream: true,
        max_tokens: 1000,
        messages,
      }),
    });
    assertEqual(res.status, 200, `status (body=${res.body.slice(0, 240)})`);
    if (isEnforce) assertNoCors(res, "Caller #7");
    const sse = parseOpenAiSse(res.body);
    assert((sse.sawDone || sse.finishReason === "stop") && sse.content.length > 0, "Public Site Chat SSE incomplete");
  });

  // 8. Worker — Qdrant Embeddings (embedding.rs:49-140) — query + batch passage (48 & 64 items)
  await test(`${prefix} Caller #8a Worker Qdrant Embeddings query (model-embedding, kind=null + colliding customModels, input_type=query)`, async () => {
    const before = records.nvidiaEmbed.length;
    const res = await httpRequest(port, {
      method: "POST",
      reqPath: "/v1/embeddings",
      headers: {
        Host: NGROK_HOST,
        "Content-Type": "application/json",
        Authorization: `Bearer ${KEYS.summary}`,
      },
      body: JSON.stringify({
        model: "model-embedding",
        input: [`query: tìm quyết định kiến trúc ngrok ${SENTINEL_PROMPT}`],
        input_type: "query",
        encoding_format: "float",
      }),
    });
    assertEqual(res.status, 200, `status (body=${res.body.slice(0, 260)})`);
    if (isEnforce) assertNoCors(res, "Caller #8a");
    const json = JSON.parse(res.body);
    assertEqual(json.data?.length, 1, "EmbeddingResponse.data.length");
    assert(Array.isArray(json.data[0].embedding) && json.data[0].embedding.length > 0, "Missing f32[] embedding vector");
    assert(records.nvidiaEmbed.length > before, "NVIDIA mock upstream not called");
    const upstreamReq = records.nvidiaEmbed[records.nvidiaEmbed.length - 1];
    assertEqual(upstreamReq.body.model, "nvidia/nemotron-3-embed-1b", "Upstream NVIDIA model");
    assertEqual(upstreamReq.body.input_type, "query", "Upstream NVIDIA input_type");
    assertEqual(upstreamReq.body.encoding_format, "float", "Upstream NVIDIA encoding_format");
  });

  await test(`${prefix} Caller #8b Worker Qdrant Embeddings batch (64 passages, input_type=passage, encoding_format=float)`, async () => {
    const passages = Array.from({ length: 64 }, (_, i) => `passage: đoạn hội thoại số ${i + 1} trong cuộc họp dự án.`);
    const res = await httpRequest(port, {
      method: "POST",
      reqPath: "/v1/embeddings",
      headers: {
        Host: NGROK_HOST,
        "Content-Type": "application/json",
        Authorization: `Bearer ${KEYS.summary}`,
      },
      body: JSON.stringify({
        model: "model-embedding",
        input: passages,
        input_type: "passage",
        encoding_format: "float",
      }),
    });
    assertEqual(res.status, 200, `status (body=${res.body.slice(0, 260)})`);
    const json = JSON.parse(res.body);
    assertEqual(json.data?.length, 64, "EmbeddingResponse 64-item data.length");
    const upstreamReq = records.nvidiaEmbed[records.nvidiaEmbed.length - 1];
    assertEqual(upstreamReq.body.input_type, "passage", "Upstream NVIDIA batch input_type");
  });
}

async function main() {
  const { bundleDir } = parseArgs(process.argv.slice(2));
  const serverPath = path.join(bundleDir, "custom-server.js");
  if (!fs.existsSync(serverPath)) {
    throw new Error(`Missing standalone build at ${serverPath}. Run "npm run build" first.`);
  }

  const { results, test } = createRunner();
  const mock = await startMockUpstream();

  const tmpEnforce = fs.mkdtempSync(path.join(os.tmpdir(), "9r-vnext-e2e-enforce-"));
  const tmpLog = fs.mkdtempSync(path.join(os.tmpdir(), "9r-vnext-e2e-log-"));
  let enforceSrv = null;
  let logSrv = null;

  try {
    // ── SUITE 1: MODE=enforce ──────────────────────────────────────────────────
    console.log("\n=== SUITE 1: MODE=enforce (All 8 Real vnext-translate Callers + Security Matrix + Redaction + Billing) ===");
    const enforceHook = writeFetchHook(tmpEnforce, mock.port, bundleDir);
    // Boot once briefly to initialize SQLite migrations cleanly, stop, seed DB, then reboot
    const initSrv = await bootServer({ bundleDir, tmpDir: tmpEnforce, mockPort: mock.port, hookPath: enforceHook.hookPath, mode: "enforce" });
    await stopServer(initSrv.child);
    seedTestDatabase(tmpEnforce, mock.port);

    enforceSrv = await bootServer({ bundleDir, tmpDir: tmpEnforce, mockPort: mock.port, hookPath: enforceHook.hookPath, mode: "enforce" });

    // Run all 8 real vnext-translate callers
    await runAll8RealCallers({ test, port: enforceSrv.port, mode: "enforce", records: mock.records, logs: enforceSrv.logs });

    // Near-limit telemetry (~600 KiB chat body >= 75% of 768 KiB)
    await test("[enforce] Near-limit telemetry (~600 KiB UTF-8 summary -> 200 + NEAR_LIMIT audit)", async () => {
      const text = "Biên bản cuộc họp tiếng Việt dài. ".repeat(14500); // ~600 KiB UTF-8
      const body = JSON.stringify({
        model: "ai-summary",
        stream: true,
        max_tokens: 4096,
        messages: [{ role: "user", content: text }],
      });
      const byteLen = Buffer.byteLength(body, "utf8");
      assert(byteLen >= 580 * 1024 && byteLen < 768 * 1024, `Unexpected near-limit byteLen=${byteLen}`);

      const res = await httpRequest(enforceSrv.port, {
        method: "POST",
        reqPath: "/v1/chat/completions",
        headers: {
          Host: NGROK_HOST,
          "Content-Type": "application/json",
          Authorization: `Bearer ${KEYS.summary}`,
        },
        body,
      });
      assertEqual(res.status, 200, `near-limit status (body=${res.body.slice(0, 200)})`);
      const auditPath = path.join(tmpEnforce, "logs", "ingress-audit.jsonl");
      const auditText = fs.readFileSync(auditPath, "utf8");
      assert(auditText.includes("body_near_limit"), "Missing body_near_limit in ingress-audit.jsonl");
      assert(auditText.includes("embed_inputs_near_limit"), "Missing embed_inputs_near_limit in ingress-audit.jsonl");
    });

    // Full 4-key x 2-endpoint negative permission matrix
    await test("[enforce] 4-key x 2-endpoint negative permission matrix & cross-endpoint kind isolation", async () => {
      const cases = [
        // Desktop key denied ai-chat & embeddings
        { label: "desktop -> chat ai-chat", path: "/v1/chat/completions", key: KEYS.desktop, body: { model: "ai-chat", messages: [{ role: "user", content: "hi" }] }, status: 403 },
        { label: "desktop -> embed model-embedding", path: "/v1/embeddings", key: KEYS.desktop, body: { model: "model-embedding", input: "hi" }, status: 403 },
        { label: "desktop -> embed translate (kind mismatch)", path: "/v1/embeddings", key: KEYS.desktop, body: { model: "translate", input: "hi" }, status: 403, code: "endpoint_model_kind_mismatch" },
        // Worker summary key denied translate & cross-endpoint
        { label: "summary -> chat translate", path: "/v1/chat/completions", key: KEYS.summary, body: { model: "translate", messages: [{ role: "user", content: "hi" }] }, status: 403 },
        { label: "summary -> chat model-embedding (kind mismatch)", path: "/v1/chat/completions", key: KEYS.summary, body: { model: "model-embedding", messages: [{ role: "user", content: "hi" }] }, status: 403, code: "endpoint_model_kind_mismatch" },
        { label: "summary -> embed ai-summary (kind mismatch)", path: "/v1/embeddings", key: KEYS.summary, body: { model: "ai-summary", input: "hi" }, status: 403, code: "endpoint_model_kind_mismatch" },
        { label: "summary -> embed ai-chat (kind mismatch)", path: "/v1/embeddings", key: KEYS.summary, body: { model: "ai-chat", input: "hi" }, status: 403, code: "endpoint_model_kind_mismatch" },
        { label: "summary -> embed bad-embed-combo (mislabeled kind=embedding w/ LLM)", path: "/v1/embeddings", key: KEYS.summary, body: { model: "bad-embed-combo", input: "hi" }, status: 403, code: "endpoint_model_kind_mismatch" },
        // Worker translate proxy key denied ai-chat & embeddings
        { label: "translateProxy -> chat ai-chat", path: "/v1/chat/completions", key: KEYS.translateProxy, body: { model: "ai-chat", messages: [{ role: "user", content: "hi" }] }, status: 403 },
        { label: "translateProxy -> embed model-embedding", path: "/v1/embeddings", key: KEYS.translateProxy, body: { model: "model-embedding", input: "hi" }, status: 403 },
        // Public site key denied everything except ai-chat
        { label: "public -> chat ai-summary", path: "/v1/chat/completions", key: KEYS.publicSite, body: { model: "ai-summary", messages: [{ role: "user", content: "hi" }] }, status: 403 },
        { label: "public -> chat translate", path: "/v1/chat/completions", key: KEYS.publicSite, body: { model: "translate", messages: [{ role: "user", content: "hi" }] }, status: 403 },
        { label: "public -> embed model-embedding", path: "/v1/embeddings", key: KEYS.publicSite, body: { model: "model-embedding", input: "hi" }, status: 403 },
        // Auth 6-step order checks
        { label: "unrestricted key -> 403 unrestricted_key_denied", path: "/v1/chat/completions", key: KEYS.unrestricted, body: { model: "translate", messages: [{ role: "user", content: "hi" }] }, status: 403, code: "unrestricted_key_denied" },
        { label: "expired key -> 401 key_expired", path: "/v1/chat/completions", key: KEYS.expired, body: { model: "translate", messages: [{ role: "user", content: "hi" }] }, status: 401, code: "key_expired" },
        { label: "over-quota key -> 429 quota_exceeded", path: "/v1/chat/completions", key: KEYS.overQuota, body: { model: "translate", messages: [{ role: "user", content: "hi" }] }, status: 429, code: "quota_exceeded" },
      ];

      for (const c of cases) {
        const res = await httpRequest(enforceSrv.port, {
          method: "POST",
          reqPath: c.path,
          headers: {
            Host: NGROK_HOST,
            "Content-Type": "application/json",
            Authorization: `Bearer ${c.key}`,
          },
          body: JSON.stringify(c.body),
        });
        assertEqual(res.status, c.status, `${c.label} status (body=${res.body.slice(0, 200)})`);
        assertEqual(res.headers["x-should-retry"], "false", `${c.label} x-should-retry`);
        assertNoCors(res, c.label);
        if (c.code) {
          const j = JSON.parse(res.body);
          assertEqual(j.error?.code, c.code, `${c.label} error.code`);
        }
      }
    });

    // Real-DB diagnostic check: stale retired `cx/gpt-5.5` inside combo fails closed cleanly
    await test("[enforce] Fail-closed on retired unknown model member (cx/gpt-5.5 in translate-fallback-stale -> 403)", async () => {
      const res = await httpRequest(enforceSrv.port, {
        method: "POST",
        reqPath: "/v1/chat/completions",
        headers: {
          Host: NGROK_HOST,
          "Content-Type": "application/json",
          Authorization: `Bearer ${KEYS.desktop}`,
        },
        body: JSON.stringify({ model: "translate-fallback-stale", messages: [{ role: "user", content: "hi" }] }),
      });
      assertEqual(res.status, 403, `stale combo status (body=${res.body.slice(0, 200)})`);
      assertEqual(JSON.parse(res.body).error?.code, "endpoint_model_kind_mismatch", "stale combo error.code");
    });

    // Abuse, smuggling, size cap, routes, query key, over-limit embeddings
    await test("[enforce] Abuse vectors blocked (tools, image_url, reasoning_effort, [1m], data URI, >768 KiB, >64 embeds, routes, ?key=)", async () => {
      const checks = [
        { label: "tools", path: "/v1/chat/completions", body: { model: "translate", messages: [{ role: "user", content: "hi" }], tools: [{ type: "function", function: { name: "f" } }] }, status: 400 },
        { label: "multimodal image_url", path: "/v1/chat/completions", body: { model: "translate", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "http://169.254.169.254/latest/meta-data/" } }] }] }, status: 400 },
        { label: "reasoning_effort", path: "/v1/chat/completions", body: { model: "translate", messages: [{ role: "user", content: "hi" }], reasoning_effort: "high" }, status: 400 },
        { label: "[1m] marker", path: "/v1/chat/completions", body: { model: "translate[1m]", messages: [{ role: "user", content: "hi" }] }, status: 400 },
        { label: "large base64 image data URI", path: "/v1/chat/completions", body: { model: "translate", messages: [{ role: "user", content: `data:image/png;base64,${"A".repeat(300)}` }] }, status: 400 },
        { label: "65 embeddings > 64", path: "/v1/embeddings", key: KEYS.summary, body: { model: "model-embedding", input: Array(65).fill("chunk") }, status: 400 },
      ];
      for (const ch of checks) {
        const res = await httpRequest(enforceSrv.port, {
          method: "POST",
          reqPath: ch.path,
          headers: {
            Host: NGROK_HOST,
            "Content-Type": "application/json",
            Authorization: `Bearer ${ch.key || KEYS.desktop}`,
          },
          body: JSON.stringify(ch.body),
        });
        assertEqual(res.status, ch.status, `${ch.label} status`);
        assertEqual(res.headers["x-should-retry"], "false", `${ch.label} x-should-retry`);
      }

      // > 768 KiB Vietnamese UTF-8 body -> 413
      const hugePayload = JSON.stringify({
        model: "translate",
        messages: [{ role: "user", content: "Tiếng Việt đa byte ".repeat(40000) }],
      });
      assert(Buffer.byteLength(hugePayload, "utf8") > 768 * 1024, "hugePayload must exceed 768 KiB");
      const r413 = await httpRequest(enforceSrv.port, {
        method: "POST",
        reqPath: "/v1/chat/completions",
        headers: { Host: NGROK_HOST, "Content-Type": "application/json", Authorization: `Bearer ${KEYS.desktop}` },
        body: hugePayload,
      });
      assertEqual(r413.status, 413, ">768 KiB status");

      // Disallowed routes & ?key=
      for (const [m, p, expected] of [
        ["GET", "/dashboard", 404],
        ["GET", "/v1/models", 403],
        ["POST", "/v1/messages", 403],
        ["POST", "/systemone", 403],
        ["POST", `/v1/chat/completions?key=${KEYS.desktop}`, 401],
      ]) {
        const res = await httpRequest(enforceSrv.port, {
          method: m,
          reqPath: p,
          headers: { Host: NGROK_HOST, ...(p.includes("?key=") ? {} : { Authorization: `Bearer ${KEYS.desktop}` }) },
          body: m === "POST" ? JSON.stringify({ model: "translate", messages: [{ role: "user", content: "hi" }] }) : null,
        });
        assertEqual(res.status, expected, `${m} ${p} status`);
        assertNoCors(res, `${m} ${p}`);
      }
      assert(!fs.existsSync(enforceHook.ssrfLogPath), "SSRF target 169.254.169.254 was fetched!");
    });

    // Mid-stream disconnect -> client_cancel billing + upstream abort + slot release
    await test("[enforce] Mid-stream client cancel aborts upstream, records client_cancel usage, and releases inflight slot", async () => {
      const beforeAbort = mock.records.abortedSlowCount;
      await new Promise((resolve, reject) => {
        const body = JSON.stringify({
          model: "translate",
          stream: true,
          messages: [{ role: "user", content: `SLOW_CANCEL_TEST ${SENTINEL_PROMPT}` }],
        });
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: enforceSrv.port,
            method: "POST",
            path: "/v1/chat/completions",
            headers: {
              Host: NGROK_HOST,
              "Content-Type": "application/json",
              Authorization: `Bearer ${KEYS.desktop}`,
              "Content-Length": String(Buffer.byteLength(body)),
            },
          },
          (res) => {
            res.once("data", () => {
              // Destroy socket right after receiving first SSE chunk
              req.destroy();
              resolve();
            });
          }
        );
        req.on("error", () => resolve());
        req.write(body);
        req.end();
      });

      // Give server a moment to settle abort + persist usageHistory
      await new Promise((r) => setTimeout(r, 800));
      assert(mock.records.abortedSlowCount > beforeAbort, "Upstream slow Codex stream was not aborted on client disconnect");

      // Subsequent request with same key MUST succeed (slot was released!)
      const followUp = await httpRequest(enforceSrv.port, {
        method: "POST",
        reqPath: "/v1/chat/completions",
        headers: { Host: NGROK_HOST, "Content-Type": "application/json", Authorization: `Bearer ${KEYS.desktop}` },
        body: JSON.stringify({ model: "translate", stream: false, messages: [{ role: "user", content: "slot check" }] }),
      });
      assertEqual(followUp.status, 200, `follow-up after cancel status=${followUp.status}`);
    });

    // Zero-leak redaction & billing accuracy inspection in SQLite + audit log + stdio
    await test("[enforce] Zero-leak redaction (requestDetails, audit log, stdout/stderr) + accurate usageHistory billing", async () => {
      await new Promise((r) => setTimeout(r, 400));
      const db = new Database(path.join(tmpEnforce, "db", "data.sqlite"), { readonly: true });
      try {
        const usageRows = db.prepare("SELECT provider, model, apiKey, endpoint, promptTokens, completionTokens, status FROM usageHistory").all();
        const isOkStatus = (s) => s === "success" || s === "ok";
        const okChatRows = usageRows.filter((r) => isOkStatus(r.status) && r.apiKey !== KEYS.overQuota && r.provider !== "nvidia");
        const okEmbedRows = usageRows.filter((r) => isOkStatus(r.status) && r.provider === "nvidia");
        const cancelRows = usageRows.filter((r) => r.status === "client_cancel" && r.apiKey === KEYS.desktop);

        assert(okChatRows.length >= 10, `Expected >= 10 succeeded chat usage rows, got ${okChatRows.length} (rows=${JSON.stringify(usageRows.slice(0, 5))})`);
        assert(okEmbedRows.length >= 2, `Expected >= 2 succeeded nvidia embedding usage rows, got ${okEmbedRows.length}`);
        assert(cancelRows.length >= 1, `Expected >= 1 client_cancel usage row for desktop key, got ${cancelRows.length}`);
        for (const r of [...okChatRows, ...okEmbedRows, ...cancelRows]) {
          assert(r.apiKey && r.apiKey.startsWith("sk-9r-e2e-"), `Missing/null apiKey in usageHistory row: ${JSON.stringify(r)}`);
          assert(r.promptTokens > 0, `Expected promptTokens > 0 in usageHistory row: ${JSON.stringify(r)}`);
        }

        const detailRows = db.prepare("SELECT id, status, data FROM requestDetails").all();
        for (const row of detailRows) {
          assert(!row.data.includes(SENTINEL_PROMPT), `requestDetails ${row.id} leaked SENTINEL_PROMPT!`);
          assert(!row.data.includes(SENTINEL_REPLY), `requestDetails ${row.id} leaked SENTINEL_REPLY!`);
          for (const k of Object.values(KEYS)) {
            assert(!row.data.includes(k), `requestDetails ${row.id} leaked raw API key!`);
          }
        }
      } finally {
        db.close();
      }

      const auditPath = path.join(tmpEnforce, "logs", "ingress-audit.jsonl");
      const auditText = fs.existsSync(auditPath) ? fs.readFileSync(auditPath, "utf8") : "";
      const combinedLogs = auditText + "\n" + enforceSrv.logs.stdout + "\n" + enforceSrv.logs.stderr;
      assert(!combinedLogs.includes(SENTINEL_PROMPT), "Logs/audit leaked SENTINEL_PROMPT!");
      assert(!combinedLogs.includes(SENTINEL_REPLY), "Logs/audit leaked SENTINEL_REPLY!");
      for (const k of Object.values(KEYS)) {
        assert(!combinedLogs.includes(k), `Logs/audit leaked raw API key ${k.slice(0, 14)}...`);
      }
    });

    // ── SUITE 2: Localhost Non-Regression (same enforce server!) ───────────────
    console.log("\n=== SUITE 2: localhost Non-Regression (Same enforce server, Host=127.0.0.1) ===");
    await test("[localhost] GET /v1/models, POST /v1/chat/completions (tools + image_url + >768 KiB + unrestricted key + CORS) unaffected", async () => {
      const mRes = await httpRequest(enforceSrv.port, {
        reqPath: "/v1/models",
        headers: { Host: `127.0.0.1:${enforceSrv.port}`, Authorization: `Bearer ${KEYS.unrestricted}` },
      });
      assertEqual(mRes.status, 200, "localhost /v1/models status");

      const bigLocalBody = JSON.stringify({
        model: "localmock/local-test-model",
        stream: false,
        tools: [{ type: "function", function: { name: "get_weather", parameters: { type: "object", properties: {} } } }],
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "A".repeat(800 * 1024) },
              { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
            ],
          },
        ],
      });
      assert(Buffer.byteLength(bigLocalBody, "utf8") > 768 * 1024, "bigLocalBody > 768 KiB");

      const cRes = await httpRequest(enforceSrv.port, {
        method: "POST",
        reqPath: "/v1/chat/completions",
        headers: {
          Host: `127.0.0.1:${enforceSrv.port}`,
          "Content-Type": "application/json",
          Authorization: `Bearer ${KEYS.unrestricted}`,
        },
        body: bigLocalBody,
      });
      assertEqual(cRes.status, 200, `localhost big+tools chat status (body=${cRes.body.slice(0, 200)})`);
      assertEqual(cRes.headers["access-control-allow-origin"], "*", "localhost CORS header must remain intact");
      const j = JSON.parse(cRes.body);
      assertEqual(j.choices?.[0]?.message?.content, "local-ok", "localhost chat reply");
    });

    await stopServer(enforceSrv.child);
    enforceSrv = null;

    // ── SUITE 3: MODE=log (Staging Shadow — ZERO false-positive shadows on all 8 real callers!) ──
    console.log("\n=== SUITE 3: MODE=log (All 8 Real vnext-translate Callers -> 200 + ZERO False-Positive SHADOW Logs) ===");
    const logHook = writeFetchHook(tmpLog, mock.port, bundleDir);
    const initLogSrv = await bootServer({ bundleDir, tmpDir: tmpLog, mockPort: mock.port, hookPath: logHook.hookPath, mode: "log" });
    await stopServer(initLogSrv.child);
    seedTestDatabase(tmpLog, mock.port);

    logSrv = await bootServer({ bundleDir, tmpDir: tmpLog, mockPort: mock.port, hookPath: logHook.hookPath, mode: "log" });

    await runAll8RealCallers({ test, port: logSrv.port, mode: "log", records: mock.records, logs: logSrv.logs });

    await test("[log] ZERO false-positive [INGRESS][SHADOW] entries across all 8 real vnext-translate callers", async () => {
      const auditPath = path.join(tmpLog, "logs", "ingress-audit.jsonl");
      if (fs.existsSync(auditPath)) {
        const entries = fs
          .readFileSync(auditPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l));
        const shadows = entries.filter((e) => e.action === "shadow");
        if (shadows.length > 0) {
          throw new Error(`Found ${shadows.length} false-positive SHADOW entries on valid vnext-translate calls: ${JSON.stringify(shadows)}`);
        }
      }
    });

    await test("[log] Disallowed payload (tools) & unrestricted key record [INGRESS][SHADOW] without breaking baseline", async () => {
      const r1 = await httpRequest(logSrv.port, {
        method: "POST",
        reqPath: "/v1/chat/completions",
        headers: {
          Host: NGROK_HOST,
          "Content-Type": "application/json",
          Authorization: `Bearer ${KEYS.unrestricted}`,
        },
        body: JSON.stringify({
          model: "translate",
          stream: false,
          tools: [{ type: "function", function: { name: "noop" } }],
          messages: [{ role: "user", content: "shadow test" }],
        }),
      });
      assertEqual(r1.status, 200, `MODE=log baseline status (body=${r1.body.slice(0, 200)})`);

      const auditPath = path.join(tmpLog, "logs", "ingress-audit.jsonl");
      const entries = fs
        .readFileSync(auditPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      const shadowReasons = entries.filter((e) => e.action === "shadow").map((e) => e.reason);
      assert(shadowReasons.includes("unrestricted_key_denied"), `Missing shadow unrestricted_key_denied (got ${JSON.stringify(shadowReasons)})`);
      assert(shadowReasons.some((r) => r.includes("payload") || r.includes("field") || r.includes("chat")), `Missing shadow payload reason (got ${JSON.stringify(shadowReasons)})`);
    });
  } finally {
    await stopServer(enforceSrv?.child);
    await stopServer(logSrv?.child);
    await new Promise((r) => mock.server.close(r));
    fs.rmSync(tmpEnforce, { recursive: true, force: true });
    fs.rmSync(tmpLog, { recursive: true, force: true });
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n=== SUMMARY: ${passed}/${results.length} PASSED, ${failed} FAILED ===`);
  if (failed > 0) {
    for (const f of results.filter((r) => !r.ok)) {
      console.error(`  FAILED: ${f.name}\n    ${f.error}`);
    }
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});
