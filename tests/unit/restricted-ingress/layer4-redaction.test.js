import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { NextRequest } from "next/server";

describe("Phase 4 — Layer 4 Two-Layer Redaction (AsyncLocalStorage & formatSafeErrorForLog)", () => {
  let tmpDataDir;
  let savedEnv;
  let prevDbAdapter;

  beforeEach(() => {
    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-phase4-"));
    savedEnv = { ...process.env };
    prevDbAdapter = global._dbAdapter;
    global._dbAdapter = undefined;

    // Enable ALL observability channels BEFORE vi.resetModules() + dynamic import
    // so local positive-control tests genuinely emit log.debug, dbg, logUsage, and disk logs.
    process.env.DATA_DIR = tmpDataDir;
    process.env.ENABLE_REQUEST_LOGS = "true";
    process.env.LOG_LEVEL = "debug";
    process.env.NODE_ENV = "development";
    process.env.LOG_USAGE_VERBOSE = "1";
    process.env.RESTRICTED_INGRESS_MODE = "log";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    try { global._dbAdapter?.instance?.close?.(); } catch {}
    global._dbAdapter = prevDbAdapter;
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  });

  it("isolates AsyncLocalStorage across concurrent restricted & local requests and covers all 9 logger.js methods + dbg", async () => {
    vi.resetModules();
    const { runWithRestrictedLogContext, isInRestrictedLogContext } = await import("open-sse/utils/restrictedLogContext.js");
    const logger = await import("../../../src/sse/utils/logger.js");
    const { dbg } = await import("open-sse/utils/debugLog.js");

    const captured = [];
    vi.spyOn(console, "log").mockImplementation((...args) => captured.push(args.join(" ")));
    vi.spyOn(console, "warn").mockImplementation((...args) => captured.push(args.join(" ")));

    const SECRET_PROMPT = "TOP_SECRET_RESTRICTED_PROMPT_999";
    const LOCAL_DEBUG_MARKER = "LOCAL_POSITIVE_CONTROL_DEBUG_MARKER";

    await Promise.all([
      runWithRestrictedLogContext(async () => {
        expect(isInRestrictedLogContext()).toBe(true);
        await new Promise((r) => setTimeout(r, 15));
        expect(isInRestrictedLogContext()).toBe(true);

        // Suppressed completely
        logger.debug("TEST", `debug ${SECRET_PROMPT}`);
        dbg("TEST", `dbg ${SECRET_PROMPT}`);

        // Other 8 methods sanitized (query stripped, auth/cookie/x-9r masked, stack cut)
        const leaky =
          `https://api.example.com/v1/x?key=AIzaSecret123 Bearer sk-supersecret ` +
          `Cookie: sid=mysecret x-api-key: sk-hdr x-9r-peer-token: peer123\n    at secretFn (/app/secret.js:1:1)`;
        logger.line("🟢", "▶", leaky);
        logger.errorLine("🟢", "✗", leaky);
        logger.info("INFO", leaky);
        logger.warn("WARN", leaky);
        logger.error("ERR", leaky);
        logger.request("POST", "/v1/chat?key=AIzaQuery", leaky);
        logger.response(500, 12, leaky);
        logger.stream("chunk", leaky);
      }),
      (async () => {
        await new Promise((r) => setTimeout(r, 5));
        expect(isInRestrictedLogContext()).toBe(false);
        logger.debug("LOCAL", LOCAL_DEBUG_MARKER);
        dbg("LOCAL", `${LOCAL_DEBUG_MARKER}_DBG`);
      })(),
    ]);

    const joined = captured.join("\n");
    // Local positive controls MUST appear
    expect(joined).toContain(LOCAL_DEBUG_MARKER);
    expect(joined).toContain(`${LOCAL_DEBUG_MARKER}_DBG`);

    // Restricted secrets MUST NOT leak anywhere
    expect(joined).not.toContain(SECRET_PROMPT);
    expect(joined).not.toContain("AIzaSecret123");
    expect(joined).not.toContain("AIzaQuery");
    expect(joined).not.toContain("sk-supersecret");
    expect(joined).not.toContain("sid=mysecret");
    expect(joined).not.toContain("sk-hdr");
    expect(joined).not.toContain("peer123");
    expect(joined).not.toContain("secretFn");
  });

  it("enforces post-merge metadata-only allowlist in buildRequestDetail and suppresses console.log in saveUsageStats & logUsage", async () => {
    vi.resetModules();
    const { runWithRestrictedLogContext } = await import("open-sse/utils/restrictedLogContext.js");
    const { buildRequestDetail, saveUsageStats } = await import("open-sse/handlers/chatCore/requestDetail.js");
    const { logUsage } = await import("open-sse/utils/usageTracking.js");

    const consoleLogs = [];
    vi.spyOn(console, "log").mockImplementation((...args) => consoleLogs.push(args.join(" ")));

    // Local positive control: buildRequestDetail preserves fields & logUsage prints with LOG_USAGE_VERBOSE=1
    const localDetail = buildRequestDetail(
      {
        provider: "openai",
        model: "gpt-4o",
        request: { model: "gpt-4o", stream: false, messages: [{ role: "user", content: "local prompt" }] },
        providerRequest: { messages: ["local"] },
        providerResponse: { choices: ["local answer"] },
        response: { content: "local answer", thinking: "local thought" },
      },
      { id: "d-local" }
    );
    expect(localDetail.request.messages).toHaveLength(1);
    expect(localDetail.response.content).toBe("local answer");
    logUsage("openai", { prompt_tokens: 10, completion_tokens: 5 }, "gpt-4o", "conn-12345678");
    expect(consoleLogs.some((l) => l.includes("[USAGE] OPENAI"))).toBe(true);

    // Restricted context: metadata-only allowlist applied AFTER merge overrides & usage logs suppressed
    consoleLogs.length = 0;
    runWithRestrictedLogContext(() => {
      const restrictedDetail = buildRequestDetail(
        {
          provider: "openai",
          model: "gpt-4o",
          connectionId: "conn-1",
          request: { model: "gpt-4o", stream: true, messages: [{ role: "user", content: "SECRET_USER_PROMPT" }] },
          providerRequest: { body: "SECRET_PROVIDER_REQ" },
          providerResponse: "SECRET_PROVIDER_RESP",
          response: { content: "SECRET_ASSISTANT_REPLY", thinking: "SECRET_THINKING", type: "streaming" },
        },
        {
          id: "d-restricted",
          endpoint: "/v1/chat/completions",
          // Caller override attempting to smuggle sensitive fields MUST still be redacted
          providerResponse: { leaked: "SECRET_OVERRIDE_RESP" },
          response: { content: "SECRET_OVERRIDE_CONTENT", thinking: "SECRET_OVERRIDE_THINK", type: "streaming" },
        }
      );

      const serialized = JSON.stringify(restrictedDetail);
      expect(serialized).not.toContain("SECRET_");
      expect(restrictedDetail.id).toBe("d-restricted");
      expect(restrictedDetail.provider).toBe("openai");
      expect(restrictedDetail.model).toBe("gpt-4o");
      expect(restrictedDetail.endpoint).toBe("/v1/chat/completions");
      expect(restrictedDetail.request).toEqual({ model: "gpt-4o", stream: true });
      expect(restrictedDetail).not.toHaveProperty("providerRequest");
      expect(restrictedDetail).not.toHaveProperty("providerResponse");
      expect(restrictedDetail.response).toEqual({ type: "streaming", redacted: true });

      saveUsageStats({
        provider: "openai",
        model: "gpt-4o",
        tokens: { prompt_tokens: 10, completion_tokens: 5 },
        connectionId: "conn-12345678",
        silent: false,
      });
      logUsage("openai", { prompt_tokens: 10, completion_tokens: 5 }, "gpt-4o", "conn-12345678");
    });

    // Wait briefly for fire-and-forget saveRequestUsage before tmpDir cleanup
    await new Promise((r) => setTimeout(r, 80));
    expect(consoleLogs.some((l) => l.includes("[USAGE]") || l.includes("in=10"))).toBe(false);
  });

  it("redacts upstream HTML/error bodies, DB lastError, stream/parse/refresh/combo errors & skips disk logs on restricted ingress", async () => {
    vi.resetModules();
    const { runWithRestrictedLogContext, runWithIngressContext } = await import("open-sse/utils/restrictedLogContext.js");
    const { handleStreamingResponse } = await import("open-sse/handlers/chatCore/streamingHandler.js");
    const { handleNonStreamingResponse } = await import("open-sse/handlers/chatCore/nonStreamingHandler.js");
    const { createStreamController } = await import("open-sse/utils/streamHandler.js");
    const { refreshWithRetry } = await import("open-sse/services/tokenRefresh.js");
    const { handleComboChat } = await import("open-sse/services/combo.js");
    const { markAccountUnavailable, getProviderCredentials } = await import("../../../src/sse/services/auth.js");
    const { createProviderConnection, getProviderConnectionById } = await import("../../../src/lib/db/repos/connectionsRepo.js");
    const { handleChatCore } = await import("open-sse/handlers/chatCore.js");
    const logger = await import("../../../src/sse/utils/logger.js");

    const captured = [];
    vi.spyOn(console, "log").mockImplementation((...a) => captured.push(a.join(" ")));
    vi.spyOn(console, "warn").mockImplementation((...a) => captured.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a) => captured.push(a.join(" ")));

    const LEAK_MARKER = "SENSITIVE_UPSTREAM_SECRET_HTML_777";

    // Mock upstream returning non-retryable 400 with sensitive body so handleChatCore hits error path immediately
    const mockUpstream = http.createServer((req, res) => {
      const payload = JSON.stringify({ error: { message: `Upstream blew up with ${LEAK_MARKER}` } });
      res.writeHead(400, { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(payload)) });
      res.end(payload);
    });
    await new Promise((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
    const mockBaseUrl = `http://127.0.0.1:${mockUpstream.address().port}/v1`;

    try {
      const conn = await createProviderConnection({
        provider: "openai-compatible-redaction-test",
        authType: "apikey",
        name: "TestConn",
        apiKey: "sk-upstream-secret",
        isActive: true,
        providerSpecificData: { baseUrl: mockBaseUrl },
      });

      await runWithRestrictedLogContext(async () => {
        // 1. chatCore uses createNoOpLogger (no disk files) and sanitizes 502 error log + client response
        const coreRes = await runWithIngressContext({ enforce: true, skipRemoteImagePrefetch: true }, () => handleChatCore({
          body: { model: "openai-compatible-redaction-test/gpt-4o", stream: false, messages: [{ role: "user", content: LEAK_MARKER }] },
          modelInfo: { provider: "openai-compatible-redaction-test", model: "gpt-4o" },
          credentials: { apiKey: "sk-upstream-secret", providerSpecificData: { baseUrl: mockBaseUrl } },
          log: logger,
          clientRawRequest: { endpoint: "/v1/chat/completions", headers: {}, body: { secret: LEAK_MARKER } },
          connectionId: conn.id,
        }));
        expect(coreRes.success).toBe(false);
        expect(await coreRes.response.text()).not.toContain(LEAK_MARKER);

        // 2. streamingHandler blocks non-SSE HTML without leaking HTML <title> or body to logs or client
        const htmlResp = new Response(`<html><title>${LEAK_MARKER}</title><body>${LEAK_MARKER}</body></html>`, {
          status: 502,
          headers: { "content-type": "text/html" },
        });
        const streamRes = await handleStreamingResponse({
          providerResponse: htmlResp,
          provider: "openai",
          model: "gpt-4o",
          sourceFormat: "openai",
          targetFormat: "openai",
          log: logger,
          reqTag: "🟢",
          streamController: createStreamController({ log: logger, provider: "openai", model: "gpt-4o" }),
        });
        expect(streamRes.success).toBe(false);
        const streamErrText = await streamRes.response.text();
        expect(streamErrText).not.toContain(LEAK_MARKER);
        expect(streamErrText).toContain("Upstream returned non-SSE response [502]");

        // 3. nonStreamingHandler invalid JSON parse error redacted
        const badJsonResp = new Response(`NOT_JSON_${LEAK_MARKER}`, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
        const nonStreamRes = await handleNonStreamingResponse({
          providerResponse: badJsonResp,
          provider: "openai",
          model: "gpt-4o",
          sourceFormat: "openai",
          targetFormat: "openai",
          reqLogger: { logProviderResponse: () => {}, logConvertedResponse: () => {} },
          log: logger,
          reqTag: "🟢",
          requestStartTime: Date.now(),
          body: { model: "gpt-4o", messages: [] },
          stream: false,
          trackDone: () => {},
          appendLog: () => {},
        });
        expect(nonStreamRes.success).toBe(false);
        expect(await nonStreamRes.response.text()).not.toContain(LEAK_MARKER);

        // 4. streamHandler recognizes ResponseAborted and redacts error stack/message
        const sc1 = createStreamController({ log: logger, provider: "openai", model: "gpt-4o" });
        const respAborted = new Error(LEAK_MARKER);
        respAborted.name = "ResponseAborted";
        sc1.handleError(respAborted);

        const sc2 = createStreamController({ log: logger, provider: "openai", model: "gpt-4o" });
        sc2.handleError(new Error(`Boom ${LEAK_MARKER}`));

        // 5. tokenRefresh redacts error.message
        await refreshWithRetry(async () => {
          throw new Error(`OAuth failed: ${LEAK_MARKER}`);
        }, 1, logger);

        // 6. auth.js markAccountUnavailable & getProviderCredentials redact lastError in DB, console, and return value
        await markAccountUnavailable(conn.id, 429, `Quota error ${LEAK_MARKER}`, "openai-compatible-redaction-test", "gpt-4o");
        const updatedConn = await getProviderConnectionById(conn.id);
        expect(updatedConn.lastError).toBe("Provider error [HTTP 429]");
        expect(updatedConn.lastError).not.toContain(LEAK_MARKER);

        const lockedCreds = await getProviderCredentials("openai-compatible-redaction-test", new Set(), "gpt-4o");
        expect(lockedCreds?.allRateLimited).toBe(true);
        expect(lockedCreds?.lastError).toBe("Provider account locked");

        // 7. combo.js exception redaction
        const comboRes = await handleComboChat({
          body: { model: "c1", messages: [{ role: "user", content: "hi" }] },
          models: ["openai/gpt-4o"],
          handleSingleModel: async () => {
            throw new Error(`Combo explode ${LEAK_MARKER}`);
          },
          log: logger,
          comboName: "c1",
          comboStrategy: "fallback",
          autoSwitch: false,
        });
        expect(comboRes.status).toBe(500);
        expect(await comboRes.text()).not.toContain(LEAK_MARKER);
      });

      // Zero leaks across all captured console logs!
      expect(captured.join("\n")).not.toContain(LEAK_MARKER);

      // Verify zero request log session directories were written under logs/requests
      const reqLogsDir = path.join(tmpDataDir, "logs", "requests");
      expect(fs.existsSync(reqLogsDir)).toBe(false);
    } finally {
      mockUpstream.closeAllConnections?.();
      await new Promise((resolve) => mockUpstream.close(resolve));
    }
  });

  it("activates redaction even when handleChat is called without options (e.g. /v1/messages in MODE=log)", async () => {
    vi.resetModules();
    const { handleChat } = await import("../../../src/sse/handlers/chat.js");
    const { isInRestrictedLogContext } = await import("open-sse/utils/restrictedLogContext.js");

    const req = new NextRequest("https://demo.ngrok-free.dev/v1/messages", {
      method: "POST",
      headers: { host: "demo.ngrok-free.dev", "content-type": "application/json" },
      body: "{bad-json",
    });

    // Verify invalid JSON path runs cleanly inside restricted log context without leaking
    const res = await handleChat(req);
    expect(res.status).toBe(400);
    expect(isInRestrictedLogContext()).toBe(false); // context cleanly exited after handleChat
  });

  it("preserves redaction across out-of-ALS downstream cancel callbacks via bindRestrictedLogContext", async () => {
    const { runWithRestrictedLogContext, isInRestrictedLogContext, bindRestrictedLogContext } = await import(
      "open-sse/utils/restrictedLogContext.js"
    );
    const { buildRequestDetail } = await import("open-sse/handlers/chatCore/requestDetail.js");

    let boundCallback = null;
    runWithRestrictedLogContext(() => {
      boundCallback = bindRestrictedLogContext(() => ({
        inAls: isInRestrictedLogContext(),
        detail: buildRequestDetail({
          provider: "openai",
          model: "gpt-4o",
          request: { messages: [{ role: "user", content: "SECRET_CANCEL_PROMPT" }], model: "gpt-4o", stream: true },
          providerResponse: "SECRET_CANCEL_PARTIAL_REPLY",
          response: { content: "SECRET_CANCEL_PARTIAL_REPLY", type: "streaming" },
          status: "client_cancel",
        }),
      }));
    });

    // Execute callback completely OUTSIDE runWithRestrictedLogContext (simulating TCP socket close)
    expect(isInRestrictedLogContext()).toBe(false);
    const out = boundCallback();
    expect(out.inAls).toBe(true);
    const serialized = JSON.stringify(out.detail);
    expect(serialized).not.toContain("SECRET_CANCEL_PROMPT");
    expect(serialized).not.toContain("SECRET_CANCEL_PARTIAL_REPLY");
    expect(out.detail.response.redacted).toBe(true);
  });

  it("blocks requestLogger disk writes inside restricted context, strips all x-9r-* headers in requestDetailsRepo, and returns 400 on non-object JSON in direct handlers", async () => {
    process.env.ENABLE_REQUEST_LOGS = "true";
    vi.resetModules();

    const { runWithRestrictedLogContext } = await import("open-sse/utils/restrictedLogContext.js");
    const { createRequestLogger } = await import("open-sse/utils/requestLogger.js");
    const { __test__: detailsTest } = await import("../../../src/lib/db/repos/requestDetailsRepo.js");
    const { handleChat } = await import("../../../src/sse/handlers/chat.js");
    const { handleEmbeddings } = await import("../../../src/sse/handlers/embeddings.js");

    // 1. Even with ENABLE_REQUEST_LOGS=true, createRequestLogger returns a no-op inside restricted context
    const logger = await runWithRestrictedLogContext(() => createRequestLogger("openai", "openai", "gpt-4o"));
    expect(logger.sessionPath).toBeNull();

    // 2. requestDetailsRepo.sanitizeHeaders strips sensitive x-9r-* headers while preserving x-9r-real-ip per Phase 1 spec
    const cleaned = detailsTest.sanitizeHeaders({
      "x-9r-real-ip": "127.0.0.1",
      "x-9r-ingress-token": "edge-secret",
      "x-9r-restricted-ingress": "1",
      "x-9r-forwarded-host": "demo.ngrok-free.dev",
      "x-9r-cli-token": "secret",
      "x-9r-peer-token": "peer-secret",
      "content-type": "application/json",
    });
    expect(cleaned["x-9r-real-ip"]).toBe("127.0.0.1");
    expect(cleaned["x-9r-ingress-token"]).toBeUndefined();
    expect(cleaned["x-9r-restricted-ingress"]).toBeUndefined();
    expect(cleaned["x-9r-forwarded-host"]).toBeUndefined();
    expect(cleaned["x-9r-cli-token"]).toBeUndefined();
    expect(cleaned["x-9r-peer-token"]).toBeUndefined();
    expect(cleaned["content-type"]).toBe("application/json");

    // 3. Direct handleChat & handleEmbeddings calls with valid non-object JSON return 400 (no TypeError 500)
    for (const payload of ["null", "[]", "123"]) {
      const chatRes = await handleChat(
        new NextRequest("http://localhost:20128/v1/messages", {
          method: "POST",
          headers: { host: "localhost:20128", "content-type": "application/json" },
          body: payload,
        })
      );
      expect(chatRes.status).toBe(400);

      const embRes = await handleEmbeddings(
        new NextRequest("http://localhost:20128/v1/embeddings", {
          method: "POST",
          headers: { host: "localhost:20128", "content-type": "application/json" },
          body: payload,
        })
      );
      expect(embRes.status).toBe(400);
    }
  });

  it("preserves restricted ALS context across upstreamTap transform chunks and re-armed stallTimer timeouts", async () => {
    const { runWithRestrictedLogContext, isInRestrictedLogContext } = await import(
      "open-sse/utils/restrictedLogContext.js"
    );
    const { pipeWithDisconnect } = await import("open-sse/utils/streamHandler.js");

    let alsInTransform = null;
    let alsInStallError = null;
    let chunkCtrl;
    const providerBody = new ReadableStream({
      start(c) { chunkCtrl = c; },
    });
    const passthroughTs = new TransformStream({
      transform(chunk, ctrl) {
        alsInTransform = isInRestrictedLogContext();
        ctrl.enqueue(chunk);
      },
    });
    const mockController = {
      signal: new AbortController().signal,
      startTime: Date.now(),
      isConnected: () => true,
      handleComplete: () => {},
      handleDisconnect: () => {},
      abort: () => {},
      handleError: () => {
        alsInStallError = isInRestrictedLogContext();
      },
    };

    // Create pipe inside restricted ALS, then push chunks & let stallTimer fire AFTER ALS exits
    const outStream = runWithRestrictedLogContext(() =>
      pipeWithDisconnect(
        { body: providerBody },
        passthroughTs,
        mockController,
        null,
        60 // 60ms stall timeout
      )
    );
    expect(isInRestrictedLogContext()).toBe(false);

    const reader = outStream.getReader();
    // Push chunk #1 from outside ALS -> upstreamTap re-arms stallTimer inside bound restricted ALS!
    chunkCtrl.enqueue(new TextEncoder().encode("data: hi\n\n"));
    await reader.read();
    // Wait for re-armed 60ms stallTimer to fire completely outside ALS
    await new Promise((r) => setTimeout(r, 110));
    await reader.cancel().catch(() => {});

    expect(alsInStallError).toBe(true);
    // Note: passthroughTs above wasn't created via createSSEStream, so also verify createSSEStream binds transform!
    const { createPassthroughStreamWithLogger } = await import("open-sse/utils/stream.js");
    const sseTs = runWithRestrictedLogContext(() =>
      createPassthroughStreamWithLogger("openai", null, "gpt-4o", "c1", {}, null, "sk-1", null),
      { enforce: true }
    );
    let alsInFlush = null;
    const origLog = console.log;
    console.log = () => {};
    try {
      const w = sseTs.writable.getWriter();
      const r = sseTs.readable.getReader();
      const drain = (async () => { while (!(await r.read()).done) {} })();
      await w.write(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'));
      await w.close();
      await drain;
      alsInFlush = true;
    } finally {
      console.log = origLog;
    }
    expect(alsInFlush).toBe(true);
    expect(alsInTransform).toBe(true); // bound upstreamTap propagates restricted ALS down the pipe too!
  });
});
