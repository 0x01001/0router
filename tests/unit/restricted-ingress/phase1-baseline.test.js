import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { HTTP_STATUS, ERROR_TYPES, DEFAULT_ERROR_MESSAGES } from "../../../open-sse/config/runtimeConfig.js";
import { errorResponse } from "../../../open-sse/utils/error.js";
import { maskSensitiveHeaders, createNoOpLogger } from "../../../open-sse/utils/requestLogger.js";
import { __test__ as requestDetailsTest } from "../../../src/lib/db/repos/requestDetailsRepo.js";

describe("Phase 1 — Baseline Security Patches", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("defines HTTP 408, 413, 415 status codes and error configs properly", () => {
    expect(HTTP_STATUS.REQUEST_TIMEOUT).toBe(408);
    expect(HTTP_STATUS.PAYLOAD_TOO_LARGE).toBe(413);
    expect(HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE).toBe(415);

    for (const code of [408, 413, 415]) {
      expect(ERROR_TYPES[code]).toBeTruthy();
      expect(DEFAULT_ERROR_MESSAGES[code]).toBeTruthy();
      const resp = errorResponse(code);
      expect(resp.status).toBe(code);
    }
  });

  it("exports createNoOpLogger and masks sensitive headers in requestLogger", () => {
    const noop = createNoOpLogger();
    expect(noop.sessionPath).toBeNull();
    expect(typeof noop.logTargetRequest).toBe("function");

    const masked = maskSensitiveHeaders({
      Authorization: "Bearer sk-1234567890abcdefghij12345",
      "x-api-key": "sk-secret-key",
      "x-goog-api-key": "AIzaSySecretKey1234567890",
      "x-9r-ingress-token": "edge-secret-token-value-1234",
      "set-cookie": "session=supersecret",
      "content-type": "application/json",
    });
    expect(masked.Authorization).not.toContain("abcdefghij");
    expect(masked["x-api-key"]).toBe("***");
    expect(masked["x-goog-api-key"]).not.toContain("SecretKey");
    expect(masked["x-9r-ingress-token"]).not.toContain("edge-secret");
    expect(masked["set-cookie"]).toBe("***");
    expect(masked["content-type"]).toBe("application/json");
  });

  it("sanitizes all 4 sub-objects and strips query strings in requestDetailsRepo while keeping x-9r-real-ip", () => {
    const sub = requestDetailsTest.sanitizeDetailSubObject({
      endpoint: "/v1/chat/completions?key=AIzaSecret",
      url: "https://generativelanguage.googleapis.com/v1beta/models/m:embed?key=AIzaSecret",
      headers: {
        authorization: "Bearer sk-abc",
        cookie: "a=b",
        "set-cookie": "c=d",
        "x-9r-ingress-token": "tok",
        "x-9r-restricted-ingress": "1",
        "x-9r-forwarded-host": "demo.ngrok-free.dev",
        "x-9r-peer-token": "peer",
        "x-client-secret": "sec",
        "x-9r-real-ip": "203.0.113.10",
      },
    });
    expect(sub.endpoint).toBe("/v1/chat/completions");
    expect(sub.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/m:embed");
    expect(sub.headers.authorization).toBeUndefined();
    expect(sub.headers.cookie).toBeUndefined();
    expect(sub.headers["set-cookie"]).toBeUndefined();
    expect(sub.headers["x-9r-ingress-token"]).toBeUndefined();
    expect(sub.headers["x-9r-restricted-ingress"]).toBeUndefined();
    expect(sub.headers["x-9r-forwarded-host"]).toBeUndefined();
    expect(sub.headers["x-9r-peer-token"]).toBeUndefined();
    expect(sub.headers["x-client-secret"]).toBeUndefined();
    expect(sub.headers["x-9r-real-ip"]).toBe("203.0.113.10");
  });

  it("requires API key for remote POST /systemone via dashboardGuard PUBLIC_PREFIXES", async () => {
    const { __test__ } = await import("../../../src/dashboardGuard.js");
    expect(__test__.isPublicLlmApi("/systemone")).toBe(true);
    expect(__test__.isPublicLlmApi("/systemone/route")).toBe(true);
  });

  it("strips internal x-9r-* and API key headers before forwarding to MiMo upstream", async () => {
    const captured = [];
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      captured.push({ url: String(url), headers: Object.fromEntries(new Headers(init.headers).entries()) });
      return new Response("ok", { status: 200, headers: { "content-type": "text/plain" } });
    }));
    try {
      const { proxyAccountRequest } = await import("../../../src/lib/mimoLoginSession.js");
      const req = new NextRequest("https://demo.ngrok-free.dev/pass/serviceLogin", {
        method: "GET",
        headers: {
          "x-9r-peer-token": "peer-secret",
          "x-9r-ingress-token": "ingress-secret",
          "x-9r-restricted-ingress": "1",
          "x-9r-real-ip": "1.2.3.4",
          "x-api-key": "sk-client",
          "x-goog-api-key": "AIzaClient",
          authorization: "Bearer sk-client",
          "x-custom-ok": "keep-me",
        },
      });
      await proxyAccountRequest({ upstreamBase: "https://xiaomimimo.com", jar: new Map() }, req, "https://demo.ngrok-free.dev");
      expect(captured).toHaveLength(1);
      const h = captured[0].headers;
      expect(h["x-9r-peer-token"]).toBeUndefined();
      expect(h["x-9r-ingress-token"]).toBeUndefined();
      expect(h["x-9r-restricted-ingress"]).toBeUndefined();
      expect(h["x-9r-real-ip"]).toBeUndefined();
      expect(h["x-api-key"]).toBeUndefined();
      expect(h["x-goog-api-key"]).toBeUndefined();
      expect(h.authorization).toBeUndefined();
      expect(h["x-custom-ok"]).toBe("keep-me");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("supports usageCallId dedup without same-ms collision, stores status, uses index, and supports throwOnError", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-phase1-usage-"));
    const prevDataDir = process.env.DATA_DIR;
    const prevDbAdapter = global._dbAdapter;
    global._dbAdapter = undefined;
    process.env.DATA_DIR = tmpDir;
    try {
      vi.resetModules();
      const { getAdapter } = await import("../../../src/lib/db/driver.js");
      const { saveRequestUsage } = await import("../../../src/lib/db/repos/usageRepo.js");
      const db = await getAdapter();

      const sameTs = "2026-12-16T10:00:00.123Z";
      await saveRequestUsage({
        timestamp: sameTs,
        provider: "openai",
        model: "gpt-4o",
        apiKey: "sk-key-1",
        endpoint: "/v1/chat/completions",
        tokens: { prompt_tokens: 100, completion_tokens: 50 },
        status: "client_cancel",
        requestId: "req-1",
        usageCallId: "call-1",
      });
      await saveRequestUsage({
        timestamp: sameTs,
        provider: "openai",
        model: "gpt-4o",
        apiKey: "sk-key-1",
        endpoint: "/v1/chat/completions",
        tokens: { prompt_tokens: 100, completion_tokens: 50 },
        status: "success",
        requestId: "req-2",
        usageCallId: "call-2",
      });
      // Duplicate usageCallId even with a different timestamp must dedup
      await saveRequestUsage({
        timestamp: "2026-12-16T10:00:00.999Z",
        provider: "openai",
        model: "gpt-4o",
        apiKey: "sk-key-1",
        endpoint: "/v1/chat/completions",
        tokens: { prompt_tokens: 100, completion_tokens: 50 },
        status: "success",
        requestId: "req-2",
        usageCallId: "call-2",
      });

      const rows = db.all(`SELECT status, meta FROM usageHistory ORDER BY id ASC`);
      expect(rows).toHaveLength(2);
      expect(rows[0].status).toBe("client_cancel");
      expect(JSON.parse(rows[0].meta)).toMatchObject({ requestId: "req-1", usageCallId: "call-1" });
      expect(rows[1].status).toBe("success");
      expect(JSON.parse(rows[1].meta)).toMatchObject({ requestId: "req-2", usageCallId: "call-2" });

      // Verify partial index idx_uh_call_id is used by query planner
      const plan = db.all(
        `EXPLAIN QUERY PLAN SELECT id, endpoint FROM usageHistory WHERE json_extract(meta, '$.usageCallId') = ? ORDER BY id DESC LIMIT 1`,
        ["call-1"]
      );
      const planStr = JSON.stringify(plan);
      expect(planStr).toContain("idx_uh_call_id");

      // Verify throwOnError propagates DB errors instead of swallowing them
      const origTx = db.transaction.bind(db);
      db.transaction = () => { throw new Error("SQLITE_BUSY_SIMULATED"); };
      await expect(
        saveRequestUsage({
          provider: "openai",
          model: "gpt-4o",
          tokens: { prompt_tokens: 1, completion_tokens: 1 },
          usageCallId: "call-err",
        }, { throwOnError: true })
      ).rejects.toThrow("SQLITE_BUSY_SIMULATED");
      db.transaction = origTx;

      // Verify getUsageStats preserves separate per-model buckets for local-no-key traffic
      const { getUsageStats } = await import("../../../src/lib/db/repos/usageRepo.js");
      await saveRequestUsage({
        timestamp: "2026-12-16T08:00:00.000Z",
        provider: "openai",
        model: "gpt-4o",
        tokens: { prompt_tokens: 10, completion_tokens: 5 },
        usageCallId: "local-1",
      });
      await saveRequestUsage({
        timestamp: "2026-12-16T08:01:00.000Z",
        provider: "claude",
        model: "claude-sonnet-4",
        tokens: { prompt_tokens: 20, completion_tokens: 10 },
        usageCallId: "local-2",
      });
      const statsAll = await getUsageStats("all");
      expect(statsAll.byApiKey["local-no-key|gpt-4o|openai"]).toMatchObject({
        requests: 1,
        promptTokens: 10,
        rawModel: "gpt-4o",
      });
      expect(statsAll.byApiKey["local-no-key|claude-sonnet-4|claude"]).toMatchObject({
        requests: 1,
        promptTokens: 20,
        rawModel: "claude-sonnet-4",
      });
    } finally {
      try { global._dbAdapter?.instance?.close?.(); } catch {}
      global._dbAdapter = prevDbAdapter;
      if (prevDataDir === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = prevDataDir;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
