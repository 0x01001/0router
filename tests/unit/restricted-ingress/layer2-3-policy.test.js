import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

const require = createRequire(import.meta.url);
const core = require("../../../restricted-ingress-core.cjs");

function resetDbSingleton() {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  global._dbAdapter = undefined;
}

describe("Phase 3 — Layer 2 (proxy.js/dashboardGuard.js) & Layer 3A Policy Guard", () => {
  let tmpDataDir;
  let savedEnv;
  let prevDbAdapter;

  beforeEach(() => {
    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-phase3-"));
    savedEnv = { ...process.env };
    prevDbAdapter = global._dbAdapter;
    global._dbAdapter = undefined;
    process.env.DATA_DIR = tmpDataDir;
    process.env.NINEROUTER_PEER_TOKEN = "test-peer-secret-token";
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("RESTRICTED_INGRESS_")) delete process.env[k];
    }
    core.resetConfigWarningCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetDbSingleton();
    global._dbAdapter = prevDbAdapter;
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  });

  describe("Core parity, matchesRestrictedIngress & extractRestrictedApiKey", () => {
    it("matches core CJS parity and trusts x-9r-restricted-ingress ONLY with valid peer token", async () => {
      const idx = await import("../../../src/lib/security/restrictedIngress/index.js");

      expect(idx.normalizeHost("DEMO.NGROK-FREE.DEV.:443")).toBe(core.normalizeHost("DEMO.NGROK-FREE.DEV.:443"));
      expect(idx.isAllowedRestrictedRoute("POST", "/v1/chat/completions", { allowEmbeddings: true, allowCors: false }))
        .toBe(core.isAllowedRestrictedRoute("POST", "/v1/chat/completions", { allowEmbeddings: true, allowCors: false }));

      // Matching via ngrok host
      const ngrokReq = new NextRequest("https://demo.ngrok-free.dev/v1/chat/completions", {
        headers: { host: "demo.ngrok-free.dev" },
      });
      expect(idx.matchesRestrictedIngress(ngrokReq)).toBe(true);

      // Spoofed x-9r-restricted-ingress without valid peer token -> FALSE
      const spoofedReq = new NextRequest("http://localhost:20128/v1/chat/completions", {
        headers: { host: "localhost:20128", "x-9r-restricted-ingress": "1", "x-9r-peer-token": "wrong" },
      });
      expect(idx.matchesRestrictedIngress(spoofedReq)).toBe(false);

      // Trusted Layer 1 token-only marker with valid peer token -> TRUE
      const trustedTokenReq = new NextRequest("http://internal.local:20128/v1/chat/completions", {
        headers: {
          host: "internal.local:20128",
          "x-9r-restricted-ingress": "1",
          "x-9r-peer-token": process.env.NINEROUTER_PEER_TOKEN,
        },
      });
      expect(idx.matchesRestrictedIngress(trustedTokenReq)).toBe(true);
    });

    it("extractRestrictedApiKey accepts case-insensitive Bearer & x-api-key (trimmed), rejects blanks/?key=/x-goog-api-key", async () => {
      const { extractRestrictedApiKey } = await import("../../../src/lib/security/restrictedIngress/index.js");

      expect(extractRestrictedApiKey(new NextRequest("https://a.ngrok-free.dev/v1/chat/completions", {
        headers: { authorization: "bEaReR   sk-my-key  " },
      }))).toBe("sk-my-key");

      expect(extractRestrictedApiKey(new NextRequest("https://a.ngrok-free.dev/v1/chat/completions", {
        headers: { authorization: "Bearer    " },
      }))).toBeNull();

      expect(extractRestrictedApiKey(new NextRequest("https://a.ngrok-free.dev/v1/chat/completions", {
        headers: { "x-api-key": "  sk-hdr-key " },
      }))).toBe("sk-hdr-key");

      expect(extractRestrictedApiKey(new NextRequest("https://a.ngrok-free.dev/v1/chat/completions", {
        headers: { "x-api-key": "   " },
      }))).toBeNull();

      // Rejects ?key= and x-goog-api-key
      expect(extractRestrictedApiKey(new NextRequest("https://a.ngrok-free.dev/v1/chat/completions?key=sk-query", {
        headers: { "x-goog-api-key": "sk-goog" },
      }))).toBeNull();
    });
  });

  describe("Payload validation, anti-smuggling, data URI O(n) & readJsonBodyWithLimit", () => {
    it("isPlainObject rejects prototype-pollution keys and non-objects", async () => {
      const { isPlainObject } = await import("../../../src/lib/security/restrictedIngress/payloadValidator.js");
      expect(isPlainObject({ a: 1 })).toBe(true);
      expect(isPlainObject(null)).toBe(false);
      expect(isPlainObject([])).toBe(false);
      expect(isPlainObject("str")).toBe(false);
      expect(isPlainObject(JSON.parse('{"__proto__":{"x":1},"model":"m"}'))).toBe(false);
      expect(isPlainObject({ constructor: {} })).toBe(false);
      expect(isPlainObject({ prototype: {} })).toBe(false);
    });

    it("validates all 15 chat fields, rejects smuggling vectors, [1m] marker, tools, thinking and multimodal arrays", async () => {
      const { validateRestrictedChatPayload } = await import("../../../src/lib/security/restrictedIngress/payloadValidator.js");

      const validFull = {
        model: "translate",
        messages: [
          { role: "system", content: "Translate cleanly." },
          { role: "user", content: "Xin chào" },
        ],
        stream: true,
        stream_options: { include_usage: true },
        temperature: 0.3,
        top_p: 0.9,
        max_tokens: 4096,
        max_completion_tokens: 4096,
        stop: ["END"],
        presence_penalty: 0,
        frequency_penalty: 0,
        seed: 42,
        user: "desktop-user",
        response_format: { type: "json_object" },
        n: 1,
      };
      expect(validateRestrictedChatPayload(validFull).valid).toBe(true);

      // Rejects [1m] marker
      expect(validateRestrictedChatPayload({ ...validFull, model: "claude-sonnet-4[1m]" }).valid).toBe(false);
      // Rejects 5 smuggling vectors + tools + thinking/reasoning + modalities
      for (const extraKey of ["tools", "modalities", "audio", "web_search_options", "prediction", "store", "contents", "input", "request", "extra_body", "system", "thinking", "reasoning_effort", "enable_thinking"]) {
        expect(validateRestrictedChatPayload({ ...validFull, [extraKey]: {} }).valid, extraKey).toBe(false);
      }
      // Rejects content array (multimodal)
      expect(validateRestrictedChatPayload({
        model: "translate",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }).valid).toBe(false);
      // Rejects extra key inside message (e.g. tool_calls / name)
      expect(validateRestrictedChatPayload({
        model: "translate",
        messages: [{ role: "assistant", content: "hi", tool_calls: [] }],
      }).valid).toBe(false);
      // Rejects json_schema, n=2, out-of-bounds temperature/top_p
      expect(validateRestrictedChatPayload({ ...validFull, response_format: { type: "json_schema" } }).valid).toBe(false);
      expect(validateRestrictedChatPayload({ ...validFull, n: 2 }).valid).toBe(false);
      expect(validateRestrictedChatPayload({ ...validFull, temperature: 2.5 }).valid).toBe(false);
      expect(validateRestrictedChatPayload({ ...validFull, top_p: -0.1 }).valid).toBe(false);
    });

    it("detects embedded media data URIs in O(n) without false positives on prose", async () => {
      const { containsLargeMediaDataUri } = await import("../../../src/lib/security/restrictedIngress/payloadValidator.js");

      // Positive passes (normal prose)
      expect(containsLargeMediaDataUri(`Mentioning data:image/png;base64, ${"word ".repeat(100)}`)).toBe(false);
      expect(containsLargeMediaDataUri("Mentioning data:image/png in a translation")).toBe(false);
      expect(containsLargeMediaDataUri(`Small icon data:image/png;base64,${"A".repeat(100)}`)).toBe(false);

      // True positives (blocked)
      const b64 = "A".repeat(300);
      expect(containsLargeMediaDataUri(`data:image/svg+xml;charset=utf-8;base64,${b64}`)).toBe(true);
      const wrapped60 = Array.from({ length: 6 }, () => "A".repeat(60)).join("\n");
      expect(containsLargeMediaDataUri(`data:image/png; base64,${wrapped60}`)).toBe(true);
      expect(containsLargeMediaDataUri(`data:image/png;base64,${"a-_B".repeat(70)}`)).toBe(true);
      expect(containsLargeMediaDataUri(`data:application/octet-stream;base64,${b64}`)).toBe(true);
      expect(containsLargeMediaDataUri(`data:image/svg+xml,${"%3Csvg%3E".repeat(40)}`)).toBe(true);

      // O(n) performance check on 100 KB adversarial repeated "data:image/png;"
      const adversarial = "data:image/png;".repeat(7000);
      const t0 = Date.now();
      expect(containsLargeMediaDataUri(adversarial)).toBe(false);
      expect(Date.now() - t0).toBeLessThan(200);
    });

    it("readJsonBodyWithLimit enforces UTF-8 byte cap, 415 Content-Encoding, Group 1/2 errors in log & enforce, and NEAR_LIMIT telemetry", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const { readJsonBodyWithLimit, validateRestrictedEmbeddingsPayload } = await import("../../../src/lib/security/restrictedIngress/payloadValidator.js");

      const cfg = { mode: "enforce", maxBodyBytes: 200, logMaxBodyBytes: 400, maxEmbedInputs: 64 };

      // 415 Content-Encoding
      const gzipReq = new Request("https://demo.ngrok-free.dev/v1/chat/completions", {
        method: "POST",
        headers: { "content-encoding": "gzip" },
        body: "{}",
      });
      expect((await readJsonBodyWithLimit(gzipReq, cfg)).status).toBe(415);

      // 400 invalid Content-Length
      const badClReq = new Request("https://demo.ngrok-free.dev/v1/chat/completions", {
        method: "POST",
        headers: { "content-length": "100abc" },
        body: "{}",
      });
      expect((await readJsonBodyWithLimit(badClReq, cfg)).status).toBe(400);

      // 400 null body
      const nullBodyReq = new Request("https://demo.ngrok-free.dev/v1/chat/completions", { method: "POST" });
      expect((await readJsonBodyWithLimit(nullBodyReq, cfg)).status).toBe(400);

      // Group 2 errors in BOTH log and enforce (JSON null, [], non-string body.model)
      for (const mode of ["log", "enforce"]) {
        for (const raw of ["null", "[]", '{"model":123}', '{"model":{}}']) {
          const r = new Request("https://demo.ngrok-free.dev/v1/chat/completions", {
            method: "POST",
            body: raw,
          });
          const res = await readJsonBodyWithLimit(r, { ...cfg, mode });
          expect(res.ok, `${mode} ${raw}`).toBe(false);
          expect(res.status, `${mode} ${raw}`).toBe(400);
        }
      }

      // Vietnamese multi-byte UTF-8: .length < 200 but UTF-8 bytes > 200 -> 413
      const vnText = "Tiếng Việt có dấu ".repeat(10); // ~180 chars, > 210 bytes
      const vnJson = JSON.stringify({ model: "m", messages: [{ role: "user", content: vnText }] });
      expect(vnJson.length).toBeLessThan(300);
      expect(Buffer.byteLength(vnJson, "utf8")).toBeGreaterThan(200);
      const vnReq = new Request("https://demo.ngrok-free.dev/v1/chat/completions", { method: "POST", body: vnJson });
      expect((await readJsonBodyWithLimit(vnReq, cfg)).status).toBe(413);

      // Near-limit telemetry (>= 75% of maxBodyBytes) + embeddings >= 48 inputs
      const nearJson = JSON.stringify({ model: "m", text: "a".repeat(145) });
      const nearReq = new Request("https://demo.ngrok-free.dev/v1/chat/completions", { method: "POST", body: nearJson });
      const nearRes = await readJsonBodyWithLimit(nearReq, cfg, { pathname: "/v1/chat/completions", host: "demo.ngrok-free.dev" });
      expect(nearRes.ok).toBe(true);

      const embVal = validateRestrictedEmbeddingsPayload(
        { model: "emb", input: Array.from({ length: 48 }, (_, i) => `chunk ${i}`) },
        cfg,
        { pathname: "/v1/embeddings", host: "demo.ngrok-free.dev" }
      );
      expect(embVal.valid).toBe(true);
      expect(validateRestrictedEmbeddingsPayload({ model: "emb[1m]", input: "hi" }, cfg).valid).toBe(false);
      expect(validateRestrictedEmbeddingsPayload({ model: "emb", input: Array(65).fill("x") }, cfg).valid).toBe(false);

      const auditPath = path.join(tmpDataDir, "logs", "ingress-audit.jsonl");
      const lines = fs.readFileSync(auditPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(lines.some((r) => r.action === "near_limit" && r.reason === "body_near_limit")).toBe(true);
      expect(lines.some((r) => r.action === "near_limit" && r.reason === "embed_inputs_near_limit")).toBe(true);
    });
  });

  describe("Layer 2 (src/proxy.js & src/dashboardGuard.js)", () => {
    it("isLocalRequest always returns false on restricted ingress even when MODE=off", async () => {
      process.env.RESTRICTED_INGRESS_MODE = "off";
      const { isLocalRequest } = await import("../../../src/dashboardGuard.js");
      const req = new NextRequest("https://demo.ngrok-free.dev/dashboard", {
        headers: {
          host: "demo.ngrok-free.dev",
          "x-9r-real-ip": "127.0.0.1",
          "x-9r-peer-token": process.env.NINEROUTER_PEER_TOKEN,
        },
      });
      expect(isLocalRequest(req)).toBe(false);
    });

    it("blocks disallowed routes/static/CLI-token in enforce, handles CORS OPTIONS, preserves 401 key_expired, and falls through to dashboardProxy in MODE=log", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.resetModules();

      const { createApiKey, updateApiKey } = await import("../../../src/lib/db/repos/apiKeysRepo.js");
      const { default: proxy, config: proxyConfig } = await import("../../../src/proxy.js");
      const { __resetProxyTestState } = await import("../../../src/lib/security/restrictedIngress/proxyGuard.js");
      __resetProxyTestState();

      expect(proxyConfig.matcher).toEqual(["/:path*"]);

      const activeKey = await createApiKey("ValidKey", "m1");
      const expiredKey = await createApiKey("ExpiredKey", "m1");
      await updateApiKey(expiredKey.id, { expiresAt: "2020-01-01T00:00:00.000Z" });

      // 1. Localhost static fast-path works
      process.env.RESTRICTED_INGRESS_MODE = "enforce";
      const localStatic = await proxy(new NextRequest("http://localhost:20128/_next/static/app.js", {
        headers: { host: "localhost:20128" },
      }));
      expect(localStatic.headers.get("x-middleware-next")).toBe("1");

      // 2. Ngrok static/dashboard/disallowed routes blocked without /login redirect and without CORS
      for (const [method, p, expected] of [
        ["GET", "/_next/static/app.js", 404],
        ["GET", "/_next/image?url=x", 404],
        ["GET", "/favicon.ico", 404],
        ["GET", "/dashboard", 404],
        ["GET", "/v1/models", 403],
        ["POST", "/v1/messages", 403],
        ["POST", "/systemone", 403],
        ["OPTIONS", "/v1/chat/completions", 403],
      ]) {
        const res = await proxy(new NextRequest(`https://demo.ngrok-free.dev${p}`, {
          method,
          headers: { host: "demo.ngrok-free.dev", authorization: `Bearer ${activeKey.key}` },
        }));
        expect(res.status, `${method} ${p}`).toBe(expected);
        expect(res.headers.get("x-should-retry")).toBe("false");
        expect(res.headers.get("access-control-allow-origin")).toBeNull();
        expect(res.headers.get("location")).toBeNull();
      }

      // 3. OPTIONS with ALLOW_CORS=true returns 204 with full CORS headers
      process.env.RESTRICTED_INGRESS_ALLOW_CORS = "true";
      const optRes = await proxy(new NextRequest("https://demo.ngrok-free.dev/v1/chat/completions", {
        method: "OPTIONS",
        headers: { host: "demo.ngrok-free.dev", origin: "https://app.example.com" },
      }));
      expect(optRes.status).toBe(204);
      expect(optRes.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
      expect(optRes.headers.get("access-control-allow-methods")).toContain("POST");
      expect(optRes.headers.get("access-control-allow-headers")).toContain("Authorization");
      process.env.RESTRICTED_INGRESS_ALLOW_CORS = "false";

      // 4. Expired key in enforce returns 401 key_expired (NOT Invalid API key!)
      const expRes = await proxy(new NextRequest("https://demo.ngrok-free.dev/v1/chat/completions", {
        method: "POST",
        headers: { host: "demo.ngrok-free.dev", authorization: `Bearer ${expiredKey.key}` },
      }));
      expect(expRes.status).toBe(401);
      expect(expRes.headers.get("x-should-retry")).toBe("false");
      const expBody = await expRes.json();
      expect(expBody.error.code).toBe("key_expired");

      // 5. ?key= rejected in enforce even for valid key
      const queryKeyRes = await proxy(new NextRequest(`https://demo.ngrok-free.dev/v1/chat/completions?key=${activeKey.key}`, {
        method: "POST",
        headers: { host: "demo.ngrok-free.dev" },
      }));
      expect(queryKeyRes.status).toBe(401);

      // 6. MODE=log MUST NOT short-circuit: valid API key visiting /dashboard or /api/settings still hits dashboardProxy
      process.env.RESTRICTED_INGRESS_MODE = "log";
      const logDash = await proxy(new NextRequest("https://demo.ngrok-free.dev/dashboard", {
        method: "GET",
        headers: { host: "demo.ngrok-free.dev", authorization: `Bearer ${activeKey.key}` },
      }));
      expect(logDash.status).toBe(307); // redirected to /login by dashboardProxy!
      expect(logDash.headers.get("location")).toContain("/login");

      const logSettings = await proxy(new NextRequest("https://demo.ngrok-free.dev/api/settings", {
        method: "GET",
        headers: { host: "demo.ngrok-free.dev", authorization: `Bearer ${activeKey.key}` },
      }));
      expect(logSettings.status).toBe(401);

      // 7. Bare Next.js (!hasTrustedPeerHeaders) strips x-9r-ingress-token and warns once
      delete process.env.NINEROUTER_PEER_TOKEN;
      process.env.RESTRICTED_INGRESS_TOKEN = "secret-edge";
      const bareRes = await proxy(new NextRequest("http://localhost:20128/_next/static/x.js", {
        headers: { host: "localhost:20128", "x-9r-ingress-token": "secret-edge" },
      }));
      const overrideList = bareRes.headers.get("x-middleware-override-headers") || "";
      expect(overrideList).not.toContain("x-9r-ingress-token");
      const auditContent = fs.readFileSync(path.join(tmpDataDir, "logs", "ingress-audit.jsonl"), "utf8");
      expect(auditContent).toContain("bare_next_token_unsupported");
    });
  });

  describe("Layer 3A — 6-step auth order, recursive endpoint-kind matrix & route handlers", () => {
    it("enforces exact 6-step auth order and full vnext-translate 4-key x 2-endpoint matrix", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.resetModules();

      const { createApiKey, updateApiKey } = await import("../../../src/lib/db/repos/apiKeysRepo.js");
      const { createCombo } = await import("../../../src/lib/db/repos/combosRepo.js");
      const { addCustomModel, setModelAlias } = await import("../../../src/lib/db/repos/aliasRepo.js");
      const { updateSettings } = await import("../../../src/lib/db/repos/settingsRepo.js");
      const { saveRequestUsage } = await import("../../../src/lib/db/repos/usageRepo.js");
      const { assertEndpointTargetsAllowed } = await import("../../../src/lib/security/restrictedIngress/endpointKindGuard.js");
      const chatRoute = await import("../../../src/app/api/v1/chat/completions/route.js");
      const embedRoute = await import("../../../src/app/api/v1/embeddings/route.js");

      // Setup combos matching vnext-translate
      await createCombo({ name: "translate", kind: "llm", models: ["openai/gpt-4o-mini"] });
      await createCombo({ name: "translate-fallback", kind: "llm", models: ["openai/gpt-4o"] });
      await createCombo({ name: "ai-summary", kind: "llm", models: ["openai/gpt-4o"] });
      await createCombo({ name: "ai-chat", kind: "llm", models: ["openai/gpt-4o-mini"] });
      await createCombo({ name: "model-embedding", kind: "embedding", models: ["openai/text-embedding-3-small"] });
      // Mislabeled embedding combo containing an LLM member
      await createCombo({ name: "bad-embed-combo", kind: "embedding", models: ["openai/gpt-4o-mini"] });
      // Nested combo containing a wrong-kind member
      await createCombo({ name: "nested-bad-chat", kind: "llm", models: ["translate", "model-embedding"] });
      // Fusion combo with wrong-kind judgeModel
      await createCombo({ name: "fusion-bad-judge", kind: "llm", models: ["openai/gpt-4o-mini", "openai/gpt-4o"] });
      await updateSettings({
        requireApiKey: true,
        comboStrategies: {
          "fusion-bad-judge": { fallbackStrategy: "fusion", judgeModel: "openai/text-embedding-3-small" },
        },
      });
      // Model alias pointing to an embedding model
      await setModelAlias("sneaky-chat-alias", "openai/text-embedding-3-small");
      // Multi-kind custom model (both llm & embedding)
      await addCustomModel({ providerAlias: "openai", id: "dual-purpose-model", type: "llm" });
      await addCustomModel({ providerAlias: "openai", id: "dual-purpose-model", type: "embedding" });
      await createCombo({ name: "dual-combo", kind: "llm", models: ["openai/dual-purpose-model"] });

      // Test recursive endpoint-kind guard directly
      const baseCfg = { allowedChatModels: [], allowedEmbeddingModels: [] };
      expect((await assertEndpointTargetsAllowed("chat", "translate", baseCfg)).allowed).toBe(true);
      expect((await assertEndpointTargetsAllowed("embeddings", "model-embedding", baseCfg)).allowed).toBe(true);
      expect((await assertEndpointTargetsAllowed("embeddings", "translate", baseCfg)).allowed).toBe(false);
      expect((await assertEndpointTargetsAllowed("chat", "model-embedding", baseCfg)).allowed).toBe(false);
      expect((await assertEndpointTargetsAllowed("embeddings", "bad-embed-combo", baseCfg)).allowed).toBe(false);
      expect((await assertEndpointTargetsAllowed("chat", "nested-bad-chat", baseCfg)).allowed).toBe(false);
      expect((await assertEndpointTargetsAllowed("chat", "fusion-bad-judge", baseCfg)).allowed).toBe(false);
      expect((await assertEndpointTargetsAllowed("chat", "sneaky-chat-alias", baseCfg)).allowed).toBe(false);
      expect((await assertEndpointTargetsAllowed("chat", "custom-embedding-node1/e1", baseCfg)).allowed).toBe(false);
      expect((await assertEndpointTargetsAllowed("embeddings", "custom-embedding-node1/e1", baseCfg)).allowed).toBe(true);
      expect((await assertEndpointTargetsAllowed("chat", "openai-compatible-custom1/unknown-model", baseCfg)).allowed).toBe(false);

      // Multi-kind custom model: denied by default, NOT bypassed by outer combo name, allowed ONLY by explicit provider/model!
      expect((await assertEndpointTargetsAllowed("chat", "openai/dual-purpose-model", baseCfg)).allowed).toBe(false);
      expect((await assertEndpointTargetsAllowed("chat", "dual-combo", { allowedChatModels: ["dual-combo"], allowedEmbeddingModels: [] })).allowed).toBe(false);
      expect((await assertEndpointTargetsAllowed("chat", "dual-combo", { allowedChatModels: ["openai/dual-purpose-model"], allowedEmbeddingModels: [] })).allowed).toBe(true);

      // Real vnext-translate DB compatibility:
      // 1) Legacy/UI-default combo.kind === null on embedding combo with verified embedding member
      // 2) Built-in registry authoritative precedence over stale colliding customModels row (nvidia/nemotron-3-embed-1b)
      // 3) Suffix-aware built-in LLM variants: (medium)/(high), Codex -high/-xhigh/-high-fast/-review
      // 4) Non-LLM base models MUST NEVER inherit "llm" via suffixes (gpt-image-2.6-high, transcribe-fast, embed(low))
      await addCustomModel({ providerAlias: "nvidia", id: "nvidia/nemotron-3-embed-1b", type: "embedding" });
      await addCustomModel({ providerAlias: "nvidia", id: "nvidia/nemotron-3-embed-1b", type: "llm" });
      await createCombo({ name: "real-embed-null-kind", kind: null, models: ["nvidia/nvidia/nemotron-3-embed-1b"] });
      await createCombo({ name: "real-embed-explicit-llm", kind: "llm", models: ["nvidia/nvidia/nemotron-3-embed-1b"] });
      await createCombo({
        name: "real-vnext-summary",
        kind: null,
        models: [
          "cx/gpt-6.1-sol-high-fast",
          "cx/gpt-6.1-sol-high",
          "cx/gpt-5.6-sol-high",
          "cc/claude-opus-5-5(medium)",
          "cx/gpt-6-luna-high",
          "cx/gpt-5.6-luna-high",
          "cx/gpt-6.2-sol-high",
          "cx/gpt-6.1-terra-xhigh",
        ],
      });
      await createCombo({
        name: "real-vnext-translate",
        kind: null,
        models: ["cx/gpt-6-luna", "cx/gpt-5.6-luna", "cx/gpt-6-luna-review"],
      });
      expect((await assertEndpointTargetsAllowed("embeddings", "real-embed-null-kind", baseCfg)).allowed).toBe(true);
      expect((await assertEndpointTargetsAllowed("chat", "real-embed-null-kind", baseCfg)).allowed).toBe(false);
      expect((await assertEndpointTargetsAllowed("embeddings", "real-embed-explicit-llm", baseCfg)).allowed).toBe(false);
      expect((await assertEndpointTargetsAllowed("chat", "real-vnext-summary", baseCfg)).allowed).toBe(true);
      expect((await assertEndpointTargetsAllowed("embeddings", "real-vnext-summary", baseCfg)).allowed).toBe(false);
      expect((await assertEndpointTargetsAllowed("chat", "real-vnext-translate", baseCfg)).allowed).toBe(true);
      expect((await assertEndpointTargetsAllowed("chat", "cx/gpt-image-2.6(medium)", baseCfg)).allowed).toBe(false);
      expect((await assertEndpointTargetsAllowed("chat", "cx/gpt-image-2.6-high", baseCfg)).allowed).toBe(false);
      expect((await assertEndpointTargetsAllowed("chat", "cx/gpt-image-2.6-fast", baseCfg)).allowed).toBe(false);
      expect((await assertEndpointTargetsAllowed("chat", "cx/gpt-image-2.6-review", baseCfg)).allowed).toBe(false);
      expect((await assertEndpointTargetsAllowed("chat", "cx/transcribe-fast", baseCfg)).allowed).toBe(false);
      expect((await assertEndpointTargetsAllowed("chat", "nvidia/nvidia/nemotron-3-embed-1b(low)", baseCfg)).allowed).toBe(false);

      // Test 6-step auth order on POST /v1/chat/completions in enforce mode
      process.env.RESTRICTED_INGRESS_MODE = "enforce";
      process.env.RESTRICTED_INGRESS_REQUIRE_RESTRICTED_KEY = "true";

      const makeChatReq = (key, model = "translate") =>
        new NextRequest("https://demo.ngrok-free.dev/v1/chat/completions", {
          method: "POST",
          headers: {
            host: "demo.ngrok-free.dev",
            "content-type": "application/json",
            ...(key ? { authorization: `Bearer ${key}` } : {}),
          },
          body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
        });

      const makeEmbedReq = (key, model = "model-embedding") =>
        new NextRequest("https://demo.ngrok-free.dev/v1/embeddings", {
          method: "POST",
          headers: {
            host: "demo.ngrok-free.dev",
            "content-type": "application/json",
            ...(key ? { authorization: `Bearer ${key}` } : {}),
          },
          body: JSON.stringify({ model, input: "hello" }),
        });

      // Step 1: Disabled key -> 401 Invalid API key
      const disabledKey = await createApiKey("Disabled", "m1");
      await updateApiKey(disabledKey.id, { isActive: false });
      const rDisabled = await chatRoute.POST(makeChatReq(disabledKey.key));
      expect(rDisabled.status).toBe(401);
      expect(rDisabled.headers.get("x-should-retry")).toBe("false");
      expect(rDisabled.headers.get("access-control-allow-origin")).toBeNull();

      // Step 2a: Active expired unrestricted key -> 401 key_expired (NOT masked by Invalid API key!)
      const expUnrestricted = await createApiKey("ExpUnrestricted", "m1");
      await updateApiKey(expUnrestricted.id, { expiresAt: "2020-01-01T00:00:00.000Z" });
      const rExp = await chatRoute.POST(makeChatReq(expUnrestricted.key));
      expect(rExp.status).toBe(401);
      expect(rExp.headers.get("x-should-retry")).toBe("false");
      expect((await rExp.json()).error.code).toBe("key_expired");

      // Step 2b: Active over-quota unrestricted key -> 429 quota_exceeded BEFORE 403 unrestricted_key_denied!
      const overQuota = await createApiKey("OverQuota", "m1");
      await updateApiKey(overQuota.id, { limit: { type: "tokens", value: 10, reset: "never" } });
      await saveRequestUsage({
        provider: "openai",
        model: "gpt-4o",
        apiKey: overQuota.key,
        tokens: { prompt_tokens: 50, completion_tokens: 50 },
      });
      const rQuota = await chatRoute.POST(makeChatReq(overQuota.key));
      expect(rQuota.status).toBe(429);
      expect(rQuota.headers.get("x-should-retry")).toBe("false");
      expect((await rQuota.json()).error.code).toBe("quota_exceeded");

      // Step 3: Active valid unrestricted key -> 403 unrestricted_key_denied
      const validUnrestricted = await createApiKey("ValidUnrestricted", "m1");
      const rUnres = await chatRoute.POST(makeChatReq(validUnrestricted.key));
      expect(rUnres.status).toBe(403);
      expect((await rUnres.json()).error.code).toBe("unrestricted_key_denied");

      // Step 4 & 6: Desktop key vs Worker key vs Public key
      const desktopKey = await createApiKey("DesktopKey", "m1");
      await updateApiKey(desktopKey.id, {
        access: { restricted: true, allow: ["translate", "translate-fallback", "ai-summary"] },
      });
      const workerKey = await createApiKey("WorkerKey", "m1");
      await updateApiKey(workerKey.id, {
        access: { restricted: true, allow: ["ai-summary", "ai-chat", "model-embedding"] },
      });

      // Desktop key calling ai-chat -> 403 (Step 6 per-key allowlist)
      expect((await chatRoute.POST(makeChatReq(desktopKey.key, "ai-chat"))).status).toBe(403);
      // Desktop key calling /v1/embeddings with translate -> 403 (Step 4 endpoint kind mismatch BEFORE credentials)
      const rDeskEmbedTrans = await embedRoute.POST(makeEmbedReq(desktopKey.key, "translate"));
      expect(rDeskEmbedTrans.status).toBe(403);
      expect((await rDeskEmbedTrans.json()).error.code).toBe("endpoint_model_kind_mismatch");
      // Desktop key calling /v1/embeddings with model-embedding -> 403 (Step 6 per-key allowlist)
      expect((await embedRoute.POST(makeEmbedReq(desktopKey.key, "model-embedding"))).status).toBe(403);
      // Worker key calling /v1/chat/completions with model-embedding -> 403 (Step 4)
      const rWorkerChatEmbed = await chatRoute.POST(makeChatReq(workerKey.key, "model-embedding"));
      expect(rWorkerChatEmbed.status).toBe(403);
      expect((await rWorkerChatEmbed.json()).error.code).toBe("endpoint_model_kind_mismatch");
      // Worker key calling /v1/embeddings with ai-summary -> 403 (Step 4)
      const rWorkerEmbedChat = await embedRoute.POST(makeEmbedReq(workerKey.key, "ai-summary"));
      expect(rWorkerEmbedChat.status).toBe(403);
      expect((await rWorkerEmbedChat.json()).error.code).toBe("endpoint_model_kind_mismatch");

      // OPTIONS(request) on both routes rejects restricted ingress with 403 + no CORS when ALLOW_CORS=false
      for (const route of [chatRoute, embedRoute]) {
        const opt = await route.OPTIONS(new NextRequest("https://demo.ngrok-free.dev/v1/chat/completions", {
          method: "OPTIONS",
          headers: { host: "demo.ngrok-free.dev" },
        }));
        expect(opt.status).toBe(403);
        expect(opt.headers.get("x-should-retry")).toBe("false");
        expect(opt.headers.get("access-control-allow-origin")).toBeNull();
      }
    });

    it("blocks SSRF prefetchRemoteImages in log & enforce, strips x-9r-* & CLI headers, skips providerThinking & bypass in chatCore", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const http = await import("node:http");
      const fetchedUrls = [];
      let upstreamPayload = null;

      const mockUpstream = http.createServer((req, res) => {
        fetchedUrls.push(req.url);
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          try { upstreamPayload = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
          const body = JSON.stringify({
            id: "chatcmpl-1",
            object: "chat.completion",
            choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
          });
          res.writeHead(200, { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)) });
          res.end(body);
        });
      });
      await new Promise((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
      const mockBaseUrl = `http://127.0.0.1:${mockUpstream.address().port}/v1`;

      // Also track if global fetch is ever called with SSRF target
      const ssrfHits = [];
      const origFetch = globalThis.fetch;
      vi.stubGlobal("fetch", vi.fn(async (url, init) => {
        if (String(url).includes("169.254.169.254")) ssrfHits.push(String(url));
        return origFetch(url, init);
      }));

      try {
        const { handleChatCore } = await import("open-sse/handlers/chatCore.js");
        const { runWithIngressContext } = await import("open-sse/utils/restrictedLogContext.js");
        const { sanitizeRestrictedClientHeaders } = await import("../../../src/lib/security/restrictedIngress/index.js");

        // Header sanitization keeps X-9Router-Token-Saver and drops x-9r-* + CLI headers
        const cleanEnforce = sanitizeRestrictedClientHeaders(
          {
            "x-9r-peer-token": "secret-peer",
            "x-9r-real-ip": "1.2.3.4",
            authorization: "Bearer sk-abc",
            cookie: "sess=1",
            "user-agent": "claude-cli/1.0",
            "x-app": "cli",
            "anthropic-beta": "context-1m-2025-08-07",
            originator: "codex_cli_rs",
            "x-9router-token-saver": "off",
            "content-type": "application/json",
          },
          { enforce: true }
        );
        expect(cleanEnforce["x-9r-peer-token"]).toBeUndefined();
        expect(cleanEnforce["x-9r-real-ip"]).toBeUndefined();
        expect(cleanEnforce.authorization).toBeUndefined();
        expect(cleanEnforce.cookie).toBeUndefined();
        expect(cleanEnforce["user-agent"]).toBeUndefined();
        expect(cleanEnforce["x-app"]).toBeUndefined();
        expect(cleanEnforce["anthropic-beta"]).toBeUndefined();
        expect(cleanEnforce.originator).toBeUndefined();
        expect(cleanEnforce["x-9router-token-saver"]).toBe("off");
        expect(cleanEnforce["content-type"]).toBe("application/json");

        const creds = { apiKey: "sk-upstream", providerSpecificData: { baseUrl: mockBaseUrl } };
        const res = await runWithIngressContext({ restricted: true, enforce: true, skipRemoteImagePrefetch: true }, () => handleChatCore({
          body: {
            model: "openai-compatible-chat-mock/gpt-4o-mini",
            stream: false,
            messages: [
              {
                role: "user",
                content: [
                  { type: "text", text: "describe" },
                  { type: "image_url", image_url: { url: "http://169.254.169.254/latest/meta-data/" } },
                ],
              },
            ],
          },
          modelInfo: { provider: "openai-compatible-chat-mock", model: "gpt-4o-mini" },
          credentials: creds,
          log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
          clientRawRequest: {
            endpoint: "/v1/chat/completions",
            headers: {
              "x-9r-peer-token": "leaked-peer",
              authorization: "Bearer client-secret",
              cookie: "auth=secret",
              "user-agent": "claude-cli/1.0",
              "x-app": "cli",
            },
          },
          userAgent: "",
          providerThinking: { mode: "on" },
          sourceFormatOverride: "openai",
        }));

        expect(res.success).toBe(true);
        expect(ssrfHits).toEqual([]);
        expect(fetchedUrls.length).toBe(1);
        // credentials.rawHeaders must NOT contain x-9r-peer-token / authorization / cookie
        expect(creds.rawHeaders["x-9r-peer-token"]).toBeUndefined();
        expect(creds.rawHeaders.authorization).toBeUndefined();
        expect(creds.rawHeaders.cookie).toBeUndefined();
        // providerThinking must NOT inject thinking config
        expect(upstreamPayload).not.toBeNull();
        expect(upstreamPayload.thinking).toBeUndefined();
      } finally {
        vi.unstubAllGlobals();
        mockUpstream.closeAllConnections?.();
        await new Promise((resolve) => mockUpstream.close(resolve));
      }
    });
  });

  describe("Round 2 Security & Parity Regressions", () => {
    it("blocks Data URI prefix-smuggling attacks, rejects whitespace-in-mime false positives, and runs O(n) on repeated data: tokens", async () => {
      const { containsLargeMediaDataUri, validateRestrictedChatPayload } = await import(
        "../../../src/lib/security/restrictedIngress/payloadValidator.js"
      );

      // Prefix-smuggling attacks (previously bypassed by jumping pos = commaIdx + 1)
      expect(containsLargeMediaDataUri(`data: see data:image/png;base64,${"A".repeat(400)}`)).toBe(true);
      expect(containsLargeMediaDataUri(`data:image/png;foo data:image/svg+xml,${"X".repeat(300)}`)).toBe(true);
      expect(
        validateRestrictedChatPayload({
          model: "translate",
          messages: [{ role: "user", content: `data: see data:image/png;base64,${"B".repeat(300)}` }],
        }).valid
      ).toBe(false);

      // Whitespace inside MIME must NOT false-positive
      expect(containsLargeMediaDataUri(`data:image/png prose;base64,${"A".repeat(400)}`)).toBe(false);

      // O(n) DoS resilience: 20,000 repeated "data:" tokens with zero commas must finish in < 200ms
      const t0 = Date.now();
      expect(containsLargeMediaDataUri("data:".repeat(20000))).toBe(false);
      expect(containsLargeMediaDataUri("data:image/svg+xml,<svg>a\n\n".repeat(5000))).toBe(false);
      expect(Date.now() - t0).toBeLessThan(200);

      // Round 4 P2 #7: long MIME params (>256 chars), space after comma, and inline unencoded <svg>
      expect(containsLargeMediaDataUri(`data:image/png;x=${"a".repeat(300)};base64,${"A".repeat(300)}`)).toBe(true);
      expect(containsLargeMediaDataUri(`data:image/png;base64, ${"A".repeat(300)}`)).toBe(true);
      expect(
        containsLargeMediaDataUri(`data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"><path d="${"M0 0 L10 10 ".repeat(40)}"/></svg>`)
      ).toBe(true);
      // Zero false positives on prose or short SVG followed by long prose
      expect(
        containsLargeMediaDataUri(`An example is data:image/svg+xml, which embeds vector graphics in HTML documents. ${"normal prose ".repeat(40)}`)
      ).toBe(false);
      expect(containsLargeMediaDataUri(`data:image/svg+xml,<svg></svg> ${"normal prose ".repeat(40)}`)).toBe(false);
    });

    it("logs action=deny for Group 2 rejects in MODE=log and blocks known non-chat-only video models in Step A", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.resetModules();

      const { addCustomModel } = await import("../../../src/lib/db/repos/aliasRepo.js");
      const { verifyResolvedLeafTarget } = await import(
        "../../../src/lib/security/restrictedIngress/endpointKindGuard.js"
      );
      const chatRoute = await import("../../../src/app/api/v1/chat/completions/route.js");

      // P2 #11 + Round 5 P3 #2: video model & uppercase embedding model denied on chat even if listed in allowedChatModels
      await addCustomModel({ providerAlias: "openai", id: "sora-video-test", type: "video" });
      const videoCheck = await verifyResolvedLeafTarget("chat", "openai", "sora-video-test", {
        allowedChatModels: ["openai/sora-video-test"],
        allowedEmbeddingModels: [],
      });
      expect(videoCheck.allowed).toBe(false);
      const upperEmbCheck = await verifyResolvedLeafTarget("chat", "openai", "TEXT-EMBEDDING-3-SMALL", {
        allowedChatModels: ["openai/text-embedding-3-small"],
        allowedEmbeddingModels: [],
      });
      expect(upperEmbCheck.allowed).toBe(false);

      // P2 #8: MODE=log Group 2 invalid JSON body returns 400 and logs action="deny" (not "shadow")
      process.env.RESTRICTED_INGRESS_MODE = "log";
      const badJsonRes = await chatRoute.POST(
        new NextRequest("https://demo.ngrok-free.dev/v1/chat/completions", {
          method: "POST",
          headers: { host: "demo.ngrok-free.dev", "content-type": "application/json" },
          body: '{"model": 123}',
        })
      );
      expect(badJsonRes.status).toBe(400);
      const auditContent = fs.readFileSync(path.join(tmpDataDir, "logs", "ingress-audit.jsonl"), "utf8");
      const lines = auditContent.trim().split("\n").map((l) => JSON.parse(l));
      const match = lines.find((e) => e.reason === "invalid_model_field");
      expect(match?.action).toBe("deny");
    });

    it("always audits & strips CORS on enforce auth_failed even when requireApiKey=true, and matches custom models across provider aliases", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.resetModules();

      const { authorizeRestrictedEndpointRequest } = await import(
        "../../../src/lib/security/restrictedIngress/authorizeEndpoint.js"
      );
      const { addCustomModel } = await import("../../../src/lib/db/repos/aliasRepo.js");
      const { resolveModelServiceKinds } = await import(
        "../../../src/lib/security/restrictedIngress/endpointKindGuard.js"
      );
      const { getRestrictedIngressConfig } = await import(
        "../../../src/lib/security/restrictedIngress/index.js"
      );

      // 1. Enforce mode + requireApiKey=true + missing/invalid key MUST emit [INGRESS][DENY] auth_failed,
      //    set x-should-retry: false, and strip Access-Control-Allow-Origin when allowCors=false.
      process.env.RESTRICTED_INGRESS_MODE = "enforce";
      process.env.RESTRICTED_INGRESS_ALLOW_CORS = "false";
      const enforceCfg = getRestrictedIngressConfig(process.env);
      const authRes = await authorizeRestrictedEndpointRequest({
        endpoint: "chat",
        request: new NextRequest("https://demo.ngrok-free.dev/v1/chat/completions", {
          method: "POST",
          headers: { host: "demo.ngrok-free.dev", authorization: "Bearer sk-invalid-r2" },
        }),
        pathname: "/v1/chat/completions",
        modelStr: "openai/gpt-4o",
        settings: { requireApiKey: true },
        restrictedConfig: enforceCfg,
        isEnforceRestricted: true,
        log: { debug: () => {}, warn: () => {}, maskKey: () => "sk-***" },
        logTag: "CHAT",
      });
      expect(authRes.deniedResponse.status).toBe(401);
      expect(authRes.deniedResponse.headers.get("access-control-allow-origin")).toBeNull();
      expect(authRes.deniedResponse.headers.get("x-should-retry")).toBe("false");
      const auditPath = path.join(tmpDataDir, "logs", "ingress-audit.jsonl");
      const auditLines = fs.readFileSync(auditPath, "utf8");
      expect(auditLines).toContain('"action":"deny"');
      expect(auditLines).toContain('"reason":"auth_failed"');

      // 2. Log mode + requireApiKey=true + invalid strict key still emits shadow auth_failed before returning 401
      process.env.RESTRICTED_INGRESS_MODE = "log";
      const logCfg = getRestrictedIngressConfig(process.env);
      const logAuthRes = await authorizeRestrictedEndpointRequest({
        endpoint: "chat",
        request: new NextRequest("https://demo.ngrok-free.dev/v1/chat/completions", {
          method: "POST",
          headers: { host: "demo.ngrok-free.dev", authorization: "Bearer sk-invalid-log-r2" },
        }),
        pathname: "/v1/chat/completions",
        modelStr: "openai/gpt-4o",
        settings: { requireApiKey: true },
        restrictedConfig: logCfg,
        isEnforceRestricted: false,
        log: { debug: () => {}, warn: () => {}, maskKey: () => "sk-***" },
        logTag: "CHAT",
      });
      expect(logAuthRes.deniedResponse.status).toBe(401);
      expect(fs.readFileSync(auditPath, "utf8")).toContain('"action":"shadow"');

      // 3. endpointKindGuard custom model lookup matches across canonical provider id & alias ("claude" <-> "cc")
      await addCustomModel({ providerAlias: "claude", id: "custom-embed-via-canonical", type: "embedding" });
      const kindsFromAlias = await resolveModelServiceKinds("cc", "custom-embed-via-canonical");
      expect(kindsFromAlias.has("embedding")).toBe(true);
    });
  });
});
