import { describe, it, expect, vi, afterEach } from "vitest";
import http from "node:http";
import {
  abortableSleep,
  isClientAbortError,
  FUSION_PANEL_CANCELLED,
} from "open-sse/utils/abortUtils.js";
import { createStreamController } from "open-sse/utils/streamHandler.js";
import { refreshWithRetry } from "open-sse/services/tokenRefresh.js";
import { peekStreamForContent } from "open-sse/services/emptyFailover.js";
import { handleComboChat, handleFusionChat } from "open-sse/services/combo.js";
import { BaseExecutor } from "open-sse/executors/base.js";
import { CommandCodeExecutor } from "open-sse/executors/commandcode.js";
import { CodexExecutor } from "open-sse/executors/codex.js";
import { KiroExecutor } from "open-sse/executors/kiro.js";
import { handleEmbeddingsCore } from "open-sse/handlers/embeddingsCore.js";
import { getIngressContext, runWithIngressContext } from "open-sse/utils/restrictedLogContext.js";

// What withIngress() sets up for a request on enforce ingress.
const inEnforce = (ctx, fn) =>
  runWithIngressContext({ restricted: true, enforce: true, skipRemoteImagePrefetch: true, ...ctx }, fn);

const silentLog = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  line: () => {},
  errorLine: () => {},
};

function makeResponseAborted() {
  const err = new Error("ResponseAborted");
  err.name = "ResponseAborted";
  return err;
}

describe("Phase 5A — Unified Cancellation, abortableSleep & FUSION_PANEL_CANCELLED", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("recognizes AbortError and Next.js ResponseAborted while excluding FUSION_PANEL_CANCELLED", async () => {
    const abortErr = new Error("aborted");
    abortErr.name = "AbortError";
    expect(isClientAbortError(abortErr)).toBe(true);
    expect(isClientAbortError(makeResponseAborted())).toBe(true);
    expect(isClientAbortError(FUSION_PANEL_CANCELLED)).toBe(false);

    const fusionCtrl = new AbortController();
    fusionCtrl.abort(FUSION_PANEL_CANCELLED);
    expect(isClientAbortError(new Error("other"), fusionCtrl.signal)).toBe(false);

    const clientCtrl = new AbortController();
    clientCtrl.abort(makeResponseAborted());
    expect(isClientAbortError(new Error("other"), clientCtrl.signal)).toBe(true);

    // abortableSleep exits immediately on abort without hanging 60s timer
    const ctrl = new AbortController();
    const t0 = Date.now();
    setTimeout(() => ctrl.abort(makeResponseAborted()), 25);
    await expect(abortableSleep(60000, ctrl.signal)).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(300);
  });

  it("drops 500ms abort delay in streamHandler on enforce ingress while preserving it for localhost", async () => {
    const enforceCtrl = inEnforce({}, () => createStreamController({ log: silentLog, provider: "openai", model: "gpt-4o" }));
    expect(enforceCtrl.signal.aborted).toBe(false);
    enforceCtrl.handleDisconnect("client_cancel");
    expect(enforceCtrl.signal.aborted).toBe(true);

    const localCtrl = createStreamController({ log: silentLog, provider: "openai", model: "gpt-4o" });
    localCtrl.handleDisconnect("client_closed");
    expect(localCtrl.signal.aborted).toBe(false); // delayed 500ms for localhost
    localCtrl.abort(); // clean up
  });

  it("cancels BaseExecutor, CommandCodeExecutor, CodexExecutor, KiroExecutor & refreshWithRetry immediately during backoff", async () => {
    // 1. refreshWithRetry cancels immediately during 1000ms backoff
    const refreshCtrl = new AbortController();
    let refreshCalls = 0;
    const t0 = Date.now();
    setTimeout(() => refreshCtrl.abort(makeResponseAborted()), 30);
    await expect(
      refreshWithRetry(async () => {
        refreshCalls++;
        return null; // triggers retry backoff
      }, 3, silentLog, refreshCtrl.signal)
    ).rejects.toThrow();
    expect(refreshCalls).toBe(1);
    expect(Date.now() - t0).toBeLessThan(300);

    // 2. BaseExecutor cancels immediately during 503 backoff
    let upstreamHits = 0;
    const srv = http.createServer((req, res) => {
      upstreamHits++;
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end('{"error":"overloaded"}');
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;

    try {
      const exec = new BaseExecutor("openai-compatible-abort-test", {
        baseUrl: `http://127.0.0.1:${port}/v1/chat/completions`,
        retry: { 503: { attempts: 3, delayMs: 10000 } },
      });
      const baseCtrl = new AbortController();
      const t1 = Date.now();
      setTimeout(() => baseCtrl.abort(makeResponseAborted()), 40);
      await expect(
        exec.execute({
          model: "gpt-4o",
          body: { messages: [] },
          stream: false,
          credentials: { apiKey: "k", providerSpecificData: { baseUrl: `http://127.0.0.1:${port}/v1` } },
          signal: baseCtrl.signal,
          log: silentLog,
        })
      ).rejects.toThrow();
      expect(upstreamHits).toBe(1);
      expect(Date.now() - t1).toBeLessThan(400);

      // 3. Pre-aborted signal short-circuits CommandCodeExecutor, CodexExecutor & KiroExecutor before any fetch
      const preAborted = new AbortController();
      preAborted.abort(makeResponseAborted());

      const ccExec = new CommandCodeExecutor();
      await expect(ccExec.execute({ model: "m", body: {}, stream: true, credentials: {}, signal: preAborted.signal, log: silentLog })).rejects.toThrow();

      const codexExec = new CodexExecutor();
      vi.spyOn(codexExec, "prefetchImages").mockResolvedValue(undefined);
      await expect(codexExec.execute({ model: "gpt-5", body: {}, stream: true, credentials: {}, signal: preAborted.signal, log: silentLog })).rejects.toThrow();

      const kiroExec = new KiroExecutor();
      await expect(kiroExec.executeCreateResponse({ model: "claude", body: { messages: [] }, credentials: {}, signal: preAborted.signal, log: silentLog })).rejects.toThrow();
    } finally {
      srv.closeAllConnections?.();
      await new Promise((r) => srv.close(r));
    }
  });

  it("cancels handleEmbeddingsCore across initial fetch, refreshWithRetry, and post-refresh retry fetch", async () => {
    const ctrl = new AbortController();
    let fetchCalls = 0;

    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      fetchCalls++;
      if (fetchCalls === 1) {
        return new Response('{"error":"unauthorized"}', { status: 401 });
      }
      // 2nd fetch (retry after refresh): verify signal was passed and aborts promptly
      expect(init.signal).toBeTruthy();
      return await new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(makeResponseAborted()), { once: true });
      });
    }));

    const { getExecutor } = await import("open-sse/executors/index.js");
    const exec = getExecutor("openai");
    vi.spyOn(exec, "refreshCredentials").mockResolvedValue({ apiKey: "sk-refreshed" });

    setTimeout(() => ctrl.abort(makeResponseAborted()), 40);
    const t0 = Date.now();
    const res = await handleEmbeddingsCore({
      body: { model: "openai/text-embedding-3-small", input: "hello" },
      modelInfo: { provider: "openai", model: "text-embedding-3-small" },
      credentials: { apiKey: "sk-old" },
      log: silentLog,
      signal: ctrl.signal,
    });

    expect(res.success).toBe(false);
    expect(res.status).toBe(499);
    expect(fetchCalls).toBe(2);
    expect(Date.now() - t0).toBeLessThan(400);
  });

  it("cancels peekStreamForContent immediately (not waiting 45s) and invokes stream cancel('client_cancel')", async () => {
    let cancelReason = null;
    const stalledStream = new ReadableStream({
      start() {
        // Never enqueues content; simulates slow upstream waiting before first token
      },
      cancel(reason) {
        cancelReason = reason;
      },
    });

    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(makeResponseAborted()), 30);
    const t0 = Date.now();
    const peek = await peekStreamForContent(stalledStream, { deadlineMs: 45000, signal: ctrl.signal });
    expect(Date.now() - t0).toBeLessThan(300);
    expect(peek.outcome).toBe("aborted");
    expect(peek.aborted).toBe(true);
    expect(cancelReason).toBe("client_cancel");
  });

  it("stops handleComboChat immediately during 503 cooldown backoff on clientSignal abort", async () => {
    const ctrl = new AbortController();
    let calls = 0;
    const t0 = Date.now();

    const res = await runWithIngressContext({ clientSignal: ctrl.signal }, () => handleComboChat({
      body: { model: "c1", messages: [{ role: "user", content: "hi" }] },
      models: ["claude/claude-sonnet-4", "openai/m2"],
      handleSingleModel: async () => {
        calls++;
        setTimeout(() => ctrl.abort(makeResponseAborted()), 25);
        // Claude 503 with retry-after: 3 yields cooldownMs=3000 (<= 5000), hitting combo.js:618 abortableSleep
        return new Response('{"error":{"type":"overloaded_error","message":"overloaded"}}', {
          status: 503,
          headers: { "retry-after": "3", "content-type": "application/json" },
        });
      },
      log: silentLog,
      comboName: "c1",
      comboStrategy: "fallback",
      autoSwitch: false,
    }));

    expect(res.status).toBe(499);
    expect(calls).toBe(1); // NEVER tried m2 after abort!
    expect(Date.now() - t0).toBeLessThan(300);
  });

  it("separates FUSION_PANEL_CANCELLED (straggler abort; judge runs) from clientSignal abort (all panels abort; judge skipped)", async () => {
    // Case A: Quorum reached -> straggler aborted with FUSION_PANEL_CANCELLED, judge STILL runs!
    let stragglerReason = null;
    let judgeCalled = false;

    const quorumRes = await handleFusionChat({
      body: { model: "f1", messages: [{ role: "user", content: "hi" }] },
      models: ["openai/fast1", "openai/fast2", "openai/slow3"],
      judgeModel: "openai/judge",
      tuning: { minPanel: 2, stragglerGraceMs: 30, panelHardTimeoutMs: 5000 },
      log: silentLog,
      comboName: "f1",
      handleSingleModel: async (_body, model, isPanel) => {
        const { clientSignal: signal } = getIngressContext();
        if (!isPanel) {
          judgeCalled = true;
          return new Response(
            JSON.stringify({ choices: [{ message: { content: "final synthesized answer" } }] }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        if (model === "openai/slow3") {
          return await new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => {
              stragglerReason = signal.reason;
              reject(signal.reason);
            }, { once: true });
          });
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: `answer from ${model}` } }] }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      },
    });

    expect(quorumRes.status).toBe(200);
    expect(judgeCalled).toBe(true);
    expect(stragglerReason).toBe(FUSION_PANEL_CANCELLED);

    // Case B: Client disconnects mid-fan-out -> all panels abort, judge SKIPPED, returns 499!
    const clientCtrl = new AbortController();
    let abortedPanels = 0;
    let judgeCalledOnAbort = false;

    setTimeout(() => clientCtrl.abort(makeResponseAborted()), 30);
    const t0 = Date.now();
    const abortRes = await runWithIngressContext({ clientSignal: clientCtrl.signal }, () => handleFusionChat({
      body: { model: "f1", messages: [{ role: "user", content: "hi" }] },
      models: ["openai/p1", "openai/p2"],
      judgeModel: "openai/judge",
      tuning: { minPanel: 2, stragglerGraceMs: 1000, panelHardTimeoutMs: 10000 },
      log: silentLog,
      comboName: "f1",
      handleSingleModel: async (_body, _model, isPanel) => {
        const { clientSignal: signal } = getIngressContext();
        if (!isPanel) {
          judgeCalledOnAbort = true;
          return new Response("ok", { status: 200 });
        }
        return await new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            abortedPanels++;
            reject(signal.reason);
          }, { once: true });
        });
      },
    }));

    expect(abortRes.status).toBe(499);
    expect(abortedPanels).toBe(2);
    expect(judgeCalledOnAbort).toBe(false);
    expect(Date.now() - t0).toBeLessThan(300);
  });
});

describe("Phase 5B — Deferred Billing (usageCommitter), 4 client_cancel Stages, Gemini Embeddings & MAX_INFLIGHT_PER_KEY (SQLite)", () => {
  let tmpDataDir;
  let savedEnv;
  let prevDbAdapter;

  async function initTempSqlite() {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-phase5b-"));
    savedEnv = { ...process.env };
    prevDbAdapter = global._dbAdapter;
    global._dbAdapter = undefined;
    process.env.DATA_DIR = tmpDataDir;
    process.env.RESTRICTED_INGRESS_MODE = "enforce";
    process.env.RESTRICTED_INGRESS_REQUIRE_RESTRICTED_KEY = "true";
    vi.resetModules();
    const { getAdapter } = await import("../../../src/lib/db/driver.js");
    const { saveRequestUsage } = await import("../../../src/lib/db/repos/usageRepo.js");
    const db = await getAdapter();
    return { db, saveRequestUsage, fs, path };
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    try { global._dbAdapter?.instance?.close?.(); } catch {}
    global._dbAdapter = prevDbAdapter;
    if (savedEnv) {
      for (const k of Object.keys(process.env)) {
        if (!(k in savedEnv)) delete process.env[k];
      }
      Object.assign(process.env, savedEnv);
      savedEnv = null;
    }
    if (tmpDataDir) {
      const fs = await import("node:fs");
      fs.rmSync(tmpDataDir, { recursive: true, force: true });
      tmpDataDir = null;
    }
  });

  it("handles Stage 1..4 client_cancel accurately on SQLite without +2000 BUFFER_TOKENS inflation & keeps [DONE] idempotent", async () => {
    const { db, saveRequestUsage } = await initTempSqlite();
    const { handleChatCore } = await import("open-sse/handlers/chatCore.js");
    const { createUsageCommitter } = await import("open-sse/utils/usageCommitter.js");
    const { createSSETransformStreamWithLogger } = await import("open-sse/utils/stream.js");

    const shortBody = {
      model: "openai-compatible-billing-test/gpt-4o",
      stream: true,
      messages: [{ role: "user", content: "Hello world, translate this short sentence." }],
    };

    // Mock upstream server supporting: /slow-headers (Stage 2), /slow-sse (Stage 3/4), /done-sse ([DONE])
    let mode = "slow-headers";
    const upstream = http.createServer((req, res) => {
      req.resume();
      if (mode === "slow-headers") {
        // Hold before sending headers until client aborts/disconnects
        res.on("close", () => { try { res.end(); } catch {} });
        return;
      }
      if (mode === "slow-sse") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('data: {"id":"1","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}\n\n');
        // Never finishes on its own
        return;
      }
      if (mode === "done-sse") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('data: {"id":"2","choices":[{"index":0,"delta":{"content":"Hi"}}]}\n\n');
        res.write('data: {"id":"2","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":4,"total_tokens":16}}\n\n');
        res.write("data: [DONE]\n\n");
        res.end();
      }
    });
    await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${upstream.address().port}/v1`;
    const creds = { apiKey: "sk-up", providerSpecificData: { baseUrl } };

    try {
      // STAGE 1 (Mốc 1): pre-aborted BEFORE fetch -> 0 rows
      const preCtrl = new AbortController();
      preCtrl.abort(makeResponseAborted());
      const r1 = await inEnforce({ clientSignal: preCtrl.signal, requestId: "req-stage1" }, () => handleChatCore({
        body: { ...shortBody },
        modelInfo: { provider: "openai-compatible-billing-test", model: "gpt-4o" },
        credentials: creds,
        log: silentLog,
        clientRawRequest: { endpoint: "/v1/chat/completions", headers: {} },
        apiKey: "sk-stage1",
      }));
      expect(r1.status).toBe(499);
      expect(db.all(`SELECT * FROM usageHistory WHERE apiKey = ?`, ["sk-stage1"])).toHaveLength(0);

      // STAGE 2 (Mốc 2): aborted AFTER fetch sent, BEFORE SSE transform (through nested combo committer!) -> 1 row client_cancel, NO +2000 buffer
      mode = "slow-headers";
      const s2Ctrl = new AbortController();
      const s2Root = createUsageCommitter({
        commitFn: (e) => saveRequestUsage(e, { throwOnError: true }),
        requestId: "req-stage2",
      });
      const s2Nested = s2Root.createChild();
      setTimeout(() => s2Ctrl.abort(makeResponseAborted()), 40);
      const r2 = await inEnforce({ clientSignal: s2Ctrl.signal, usageCommitter: s2Nested, requestId: "req-stage2" }, () => handleChatCore({
        body: { ...shortBody },
        modelInfo: { provider: "openai-compatible-billing-test", model: "gpt-4o" },
        credentials: creds,
        log: silentLog,
        clientRawRequest: { endpoint: "/v1/chat/completions", headers: {} },
        apiKey: "sk-stage2",
      }));
      await s2Root.waitForPersistence();
      expect(r2.status).toBe(499);
      const s2Rows = db.all(`SELECT status, promptTokens, completionTokens FROM usageHistory WHERE apiKey = ?`, ["sk-stage2"]);
      expect(s2Rows).toHaveLength(1);
      expect(s2Rows[0].status).toBe("client_cancel");
      expect(s2Rows[0].promptTokens).toBeGreaterThan(0);
      expect(s2Rows[0].promptTokens).toBeLessThan(200); // NO +2000 BUFFER_TOKENS!
      expect(s2Rows[0].completionTokens).toBe(0);

      // STAGE 3 (Mốc 3): aborted AFTER SSE transform created, BEFORE combo accept() (inside peekComboResponse) -> 1 row client_cancel, NO +2000 buffer
      mode = "slow-sse";
      const s3Ctrl = new AbortController();
      const s3Root = createUsageCommitter({
        commitFn: (e) => saveRequestUsage(e, { throwOnError: true }),
        requestId: "req-stage3",
      });
      setTimeout(() => s3Ctrl.abort(makeResponseAborted()), 50);
      const r3 = await inEnforce({ clientSignal: s3Ctrl.signal, usageCommitter: s3Root, requestId: "req-stage3" }, () => handleComboChat({
        body: { ...shortBody },
        models: ["openai-compatible-billing-test/gpt-4o"],
        handleSingleModel: async (b) => {
          const coreRes = await handleChatCore({
            body: b,
            modelInfo: { provider: "openai-compatible-billing-test", model: "gpt-4o" },
            credentials: creds,
            log: silentLog,
            clientRawRequest: { endpoint: "/v1/chat/completions", headers: {} },
            apiKey: "sk-stage3",
          });
          return coreRes.response;
        },
        log: silentLog,
        comboName: "c-stage3",
        comboStrategy: "fallback",
        autoSwitch: false,
      }));
      await s3Root.waitForPersistence();
      expect(r3.status).toBe(499);
      const s3Rows = db.all(`SELECT status, promptTokens FROM usageHistory WHERE apiKey = ?`, ["sk-stage3"]);
      expect(s3Rows).toHaveLength(1);
      expect(s3Rows[0].status).toBe("client_cancel");
      expect(s3Rows[0].promptTokens).toBeGreaterThan(0);
      expect(s3Rows[0].promptTokens).toBeLessThan(200); // NO +2000 BUFFER_TOKENS!

      // STAGE 4 (Mốc 4): aborted mid-SSE stream AFTER accept() via reader.cancel() -> 1 row client_cancel, NO +2000 buffer
      mode = "slow-sse";
      const s4Ctrl = new AbortController();
      const s4Promises = [];
      const r4 = await inEnforce({ clientSignal: s4Ctrl.signal, requestId: "req-stage4", trackPersistPromise: (p) => s4Promises.push(p) }, () => handleChatCore({
        body: { ...shortBody },
        modelInfo: { provider: "openai-compatible-billing-test", model: "gpt-4o" },
        credentials: creds,
        log: silentLog,
        clientRawRequest: { endpoint: "/v1/chat/completions", headers: {} },
        apiKey: "sk-stage4",
      }));
      expect(r4.success).toBe(true);
      const reader = r4.response.body.getReader();
      await reader.read(); // receive first frame
      await reader.cancel("client_cancel");
      await Promise.allSettled(s4Promises);
      const s4Rows = db.all(`SELECT status, promptTokens FROM usageHistory WHERE apiKey = ?`, ["sk-stage4"]);
      expect(s4Rows).toHaveLength(1);
      expect(s4Rows[0].status).toBe("client_cancel");
      expect(s4Rows[0].promptTokens).toBeGreaterThan(0);
      expect(s4Rows[0].promptTokens).toBeLessThan(200);

      // [DONE] idempotency: normal completion + late finalizeOnDisconnect writes ONLY 1 row (status="success")
      let completeCount = 0;
      const ts = inEnforce({}, () => createSSETransformStreamWithLogger(
        "openai", "openai", "openai", null, null, "gpt-4o", null, shortBody,
        (_c, u, _t, meta) => { completeCount++; expect(meta.status).toBe("success"); expect(u.prompt_tokens).toBe(12); },
        "sk-done", null, null
      ));
      const w = ts.writable.getWriter();
      const r = ts.readable.getReader();
      const drain = (async () => { while (!(await r.read()).done) {} })();
      await w.write(new TextEncoder().encode('data: {"id":"1","choices":[{"delta":{"content":"ok"}}],"usage":{"prompt_tokens":12,"completion_tokens":3}}\n\ndata: [DONE]\n\n'));
      await w.close();
      await drain;
      ts.finalizeOnDisconnect("client_cancel"); // late disconnect after [DONE] must be no-op!
      expect(completeCount).toBe(1);
    } finally {
      upstream.closeAllConnections?.();
      await new Promise((r) => upstream.close(r));
    }
  });

  it("commits ONLY accepted candidates across combo failover, nested combo, fusion (incl. panel=1, answers=0 503 & pass-through SSE) on SQLite", async () => {
    const { db, saveRequestUsage } = await initTempSqlite();
    const { createUsageCommitter } = await import("open-sse/utils/usageCommitter.js");

    // 1. Combo failover: Candidate 1 zero-content JSON discarded -> 0 rows; Candidate 2 accepted -> 1 row
    const c1Root = createUsageCommitter({ commitFn: (e) => saveRequestUsage(e, { throwOnError: true }), requestId: "req-combo1" });
    const c1Res = await runWithIngressContext({ usageCommitter: c1Root }, () => handleComboChat({
      body: { model: "c1", messages: [{ role: "user", content: "hi" }] },
      models: ["openai/empty-m1", "openai/good-m2"],
      handleSingleModel: async (_b, model) => {
        const { usageCommitter: committer } = getIngressContext();
        if (model === "openai/empty-m1") {
          await committer.record({ provider: "openai", model: "empty-m1", apiKey: "sk-combo1", tokens: { prompt_tokens: 50, completion_tokens: 0 } });
          return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "" } }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        await committer.record({ provider: "openai", model: "good-m2", apiKey: "sk-combo1", tokens: { prompt_tokens: 50, completion_tokens: 20 } });
        return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "real answer" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      log: silentLog,
      comboName: "c1",
      comboStrategy: "fallback",
      autoSwitch: false,
    }));
    await c1Root.waitForPersistence();
    expect(c1Res.status).toBe(200);
    const c1Rows = db.all(`SELECT model, completionTokens FROM usageHistory WHERE apiKey = ?`, ["sk-combo1"]);
    expect(c1Rows).toHaveLength(1);
    expect(c1Rows[0].model).toBe("good-m2");

    // 2. Fusion success (2 panels + 1 SSE judge whose usage arrives AFTER accept() via pass-through!) -> 3 distinct rows!
    const fRoot = createUsageCommitter({ commitFn: (e) => saveRequestUsage(e, { throwOnError: true }), requestId: "req-fusion" });
    let lateJudgeCommitter = null;
    const fRes = await runWithIngressContext({ usageCommitter: fRoot }, () => handleFusionChat({
      body: { model: "f1", stream: true, messages: [{ role: "user", content: "compare" }] },
      models: ["openai/p1", "openai/p2"],
      judgeModel: "openai/judge",
      log: silentLog,
      comboName: "f1",
      handleSingleModel: async (_b, model, isPanel) => {
        const { usageCommitter: committer } = getIngressContext();
        if (isPanel) {
          await committer.record({ provider: "openai", model, apiKey: "sk-fusion", tokens: { prompt_tokens: 30, completion_tokens: 15 } });
          return new Response(JSON.stringify({ choices: [{ message: { content: `panel ${model}` } }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        // Judge returns SSE stream immediately; usage is recorded AFTER accept()!
        lateJudgeCommitter = committer;
        return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    }));
    expect(fRes.status).toBe(200);
    // Simulate late SSE completion recording after handleFusionChat already called accept()
    await lateJudgeCommitter.record({ provider: "openai", model: "openai/judge", apiKey: "sk-fusion", tokens: { prompt_tokens: 100, completion_tokens: 40 } });
    await fRoot.waitForPersistence();
    const fRows = db.all(`SELECT model FROM usageHistory WHERE apiKey = ? ORDER BY id ASC`, ["sk-fusion"]);
    expect(fRows).toHaveLength(3);

    // 3. Fusion edge cases: answers.length === 0 (503) -> 0 rows; panel.length === 1 -> 1 row
    const f0Root = createUsageCommitter({ commitFn: (e) => saveRequestUsage(e, { throwOnError: true }), requestId: "req-f0" });
    const f0Res = await runWithIngressContext({ usageCommitter: f0Root }, () => handleFusionChat({
      body: { model: "f0", messages: [{ role: "user", content: "hi" }] },
      models: ["openai/p1", "openai/p2"],
      log: silentLog,
      comboName: "f0",
      handleSingleModel: async (_b, model) => {
        const { usageCommitter: committer } = getIngressContext();
        await committer.record({ provider: "openai", model, apiKey: "sk-f0", tokens: { prompt_tokens: 20, completion_tokens: 5 } });
        return new Response("not-json", { status: 200, headers: { "content-type": "application/json" } });
      },
    }));
    await f0Root.waitForPersistence();
    expect(f0Res.status).toBe(503);
    expect(db.all(`SELECT * FROM usageHistory WHERE apiKey = ?`, ["sk-f0"])).toHaveLength(0);

    const f1Root = createUsageCommitter({ commitFn: (e) => saveRequestUsage(e, { throwOnError: true }), requestId: "req-f1" });
    const f1Res = await runWithIngressContext({ usageCommitter: f1Root }, () => handleFusionChat({
      body: { model: "f-single", messages: [{ role: "user", content: "hi" }] },
      models: ["openai/only1"],
      log: silentLog,
      comboName: "f-single",
      handleSingleModel: async (_b, model) => {
        const { usageCommitter: committer } = getIngressContext();
        await committer.record({ provider: "openai", model, apiKey: "sk-f1", tokens: { prompt_tokens: 25, completion_tokens: 10 } });
        return new Response(JSON.stringify({ choices: [{ message: { content: "solo ok" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    }));
    await f1Root.waitForPersistence();
    expect(f1Res.status).toBe(200);
    expect(db.all(`SELECT * FROM usageHistory WHERE apiKey = ?`, ["sk-f1"])).toHaveLength(1);

    // 4. Nested combo discarded by outer combo -> 0 DB rows (even though inner accepted & promoted!)
    const outerRoot = createUsageCommitter({ commitFn: (e) => saveRequestUsage(e, { throwOnError: true }), requestId: "req-nested-discard" });
    const inner = outerRoot.createChild();
    const innerLeaf = inner.createChild();
    await innerLeaf.record({ provider: "openai", model: "inner-m", apiKey: "sk-nested-discard", tokens: { prompt_tokens: 10, completion_tokens: 5 } });
    await innerLeaf.accept(); // promotes to inner
    await inner.accept(); // promotes to outerRoot (preserving usageCallId; NOT in DB yet!)
    outerRoot.discard(); // outer rejects nested combo -> 0 DB rows!
    await outerRoot.waitForPersistence();
    expect(db.all(`SELECT * FROM usageHistory WHERE apiKey = ?`, ["sk-nested-discard"])).toHaveLength(0);
  });

  it("estimates Gemini embedding tokens ONLY in enforce mode, prevents same-ms dedup, and holds MAX_INFLIGHT_PER_KEY across SSE + slow DB + DB errors", async () => {
    const { db, saveRequestUsage, fs, path } = await initTempSqlite();
    const {
      acquireInflightSlot,
      wrapResponseWithInflightRelease,
      getInflightCount,
      resetInflightCounts,
    } = await import("../../../src/lib/security/restrictedIngress/inflightLimiter.js");
    const { createApiKey, updateApiKey } = await import("../../../src/lib/db/repos/apiKeysRepo.js");
    const { createProviderConnection } = await import("../../../src/lib/db/repos/connectionsRepo.js");
    const { updateSettings } = await import("../../../src/lib/db/repos/settingsRepo.js");
    const { handleEmbeddings } = await import("../../../src/sse/handlers/embeddings.js");
    const { NextRequest } = await import("next/server");

    // 1. Same-ms identical requests with distinct usageCallId produce 2 history rows & 2x usageDaily totals
    const sameTs = "2026-12-16T12:00:00.500Z";
    await saveRequestUsage({ timestamp: sameTs, provider: "openai", model: "gpt-4o", apiKey: "sk-same-ms", tokens: { prompt_tokens: 10, completion_tokens: 5 }, usageCallId: "c-1" });
    await saveRequestUsage({ timestamp: sameTs, provider: "openai", model: "gpt-4o", apiKey: "sk-same-ms", tokens: { prompt_tokens: 10, completion_tokens: 5 }, usageCallId: "c-2" });
    const sameMsRows = db.all(`SELECT * FROM usageHistory WHERE apiKey = ?`, ["sk-same-ms"]);
    expect(sameMsRows).toHaveLength(2);
    const sameTsDate = new Date(sameTs);
    const localDateKey = `${sameTsDate.getFullYear()}-${String(sameTsDate.getMonth() + 1).padStart(2, "0")}-${String(sameTsDate.getDate()).padStart(2, "0")}`;
    const dailyRow = db.get(`SELECT data FROM usageDaily WHERE dateKey = ?`, [localDateKey]);
    const dailyData = JSON.parse(dailyRow.data);
    expect(dailyData.requests).toBe(2);
    expect(dailyData.promptTokens).toBe(20);

    // 2. Gemini embeddings (returns 0 prompt_tokens): restricted enforce records estimated tokens; localhost records 0
    await updateSettings({ requireApiKey: false });
    const restrictedKey = await createApiKey("EmbedKey", "m1");
    await updateApiKey(restrictedKey.id, { access: { restricted: true, allow: ["gemini/gemini-embedding-001"] } });
    await createProviderConnection({
      provider: "gemini",
      authType: "apikey",
      name: "GemKey",
      apiKey: "AIzaFake",
      isActive: true,
    });

    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ embedding: { values: [0.1, 0.2] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    ));

    // Localhost -> 0 rows
    const localEmbReq = new NextRequest("http://localhost:20128/v1/embeddings", {
      method: "POST",
      headers: { host: "localhost:20128", "content-type": "application/json" },
      body: JSON.stringify({ model: "gemini/gemini-embedding-001", input: "local embed text" }),
    });
    const localEmbRes = await handleEmbeddings(localEmbReq);
    expect(localEmbRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 40));
    expect(db.all(`SELECT * FROM usageHistory WHERE provider = 'gemini'`)).toHaveLength(0);

    // Restricted enforce -> 1 row with estimated prompt_tokens > 0 (NO +2000 buffer)
    const restrictedEmbReq = new NextRequest("https://demo.ngrok-free.dev/v1/embeddings", {
      method: "POST",
      headers: {
        host: "demo.ngrok-free.dev",
        "content-type": "application/json",
        authorization: `Bearer ${restrictedKey.key}`,
      },
      body: JSON.stringify({ model: "gemini/gemini-embedding-001", input: "restricted embed text" }),
    });
    const restrictedEmbRes = await handleEmbeddings(restrictedEmbReq, {
      preParsedBody: { model: "gemini/gemini-embedding-001", input: "restricted embed text" },
      restrictedIngress: true,
      restrictedIngressMode: "enforce",
    });
    expect(restrictedEmbRes.status).toBe(200);
    const gemRows = db.all(`SELECT promptTokens, completionTokens FROM usageHistory WHERE provider = 'gemini'`);
    expect(gemRows).toHaveLength(1);
    expect(gemRows[0].promptTokens).toBeGreaterThan(0);
    expect(gemRows[0].promptTokens).toBeLessThan(100);
    expect(gemRows[0].completionTokens).toBe(0);

    // 3. MAX_INFLIGHT_PER_KEY holds slot across slow SSE stream + slow DB persistence + DB throw!
    resetInflightCounts();
    const slot1 = acquireInflightSlot("sk-cap", 1);
    expect(slot1.acquired).toBe(true);
    expect(getInflightCount("sk-cap")).toBe(1);

    let streamCtrl;
    const slowSSE = new Response(
      new ReadableStream({ start(c) { streamCtrl = c; } }),
      { status: 200, headers: { "content-type": "text/event-stream" } }
    );
    let resolveDbPersist;
    const slowDbPromise = new Promise((r) => { resolveDbPersist = r; });

    const wrapped = await wrapResponseWithInflightRelease(slowSSE, {
      releaseOnce: slot1.releaseOnce,
      waitForPersistence: () => slowDbPromise,
    });

    // Response returned at TTFB -> slot MUST STILL BE HELD!
    expect(getInflightCount("sk-cap")).toBe(1);
    expect(acquireInflightSlot("sk-cap", 1).acquired).toBe(false);

    // Stream closes, but DB persistence is still in flight -> slot MUST STILL BE HELD!
    const reader = wrapped.body.getReader();
    streamCtrl.enqueue(new TextEncoder().encode("data: hi\n\n"));
    await reader.read();
    streamCtrl.close();
    const endReadPromise = reader.read();
    await new Promise((r) => setTimeout(r, 20));
    expect(getInflightCount("sk-cap")).toBe(1);

    // DB finishes -> slot releases cleanly!
    resolveDbPersist();
    await endReadPromise;
    expect(getInflightCount("sk-cap")).toBe(0);
    expect(acquireInflightSlot("sk-cap", 1).acquired).toBe(true);
    resetInflightCounts();

    // 4. DB throw during persistence: NOT swallowed (writes audit event) AND releases slot cleanly in finally!
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const slotErr = acquireInflightSlot("sk-db-err", 1);
    const { auditRestrictedEvent } = await import("../../../src/lib/security/restrictedIngress/index.js");
    db.exec("ALTER TABLE usageDaily RENAME TO hidden");
    const persistWithError = saveRequestUsage(
      { provider: "openai", model: "gpt-4o", apiKey: "sk-db-err", tokens: { prompt_tokens: 5, completion_tokens: 5 }, usageCallId: "c-err" },
      { throwOnError: true }
    ).catch((err) => {
      auditRestrictedEvent({ mode: "enforce", action: "usage_persist_error", reason: "db_write_failed", message: err.name });
    });

    await wrapResponseWithInflightRelease(new Response("ok", { status: 200 }), {
      releaseOnce: slotErr.releaseOnce,
      waitForPersistence: () => persistWithError,
    });
    db.exec("ALTER TABLE hidden RENAME TO usageDaily");

    expect(getInflightCount("sk-db-err")).toBe(0);
    const auditFile = path.join(tmpDataDir, "logs", "ingress-audit.jsonl");
    expect(fs.readFileSync(auditFile, "utf8")).toContain("usage_persist_error");
  });

  it("ignores commitOnClientCancel on discarded child committers, drains chained persistence, and discards fusion root committer on judge/single failure", async () => {
    const { createUsageCommitter } = await import("open-sse/utils/usageCommitter.js");

    // 1. Discarded child committer MUST NOT trigger root cancel while sibling candidate 2 is active
    const committed = [];
    let chainedDone = false;
    const root = createUsageCommitter({
      requestId: "req-r2-child-guard",
      commitFn: async (entry) => {
        committed.push(entry);
        // Simulate delayed persistence + chained write pushed while awaiting
        await new Promise((r) => setTimeout(r, 15));
        if (entry.usageCallId === "cand2-call") {
          chainedDone = true;
        }
      },
    });

    const cand1 = root.createChild();
    cand1.record({ provider: "openai", model: "m1", usageCallId: "cand1-call" });
    cand1.discard();
    // Late abort callback on discarded cand1 must be a complete no-op!
    await cand1.commitOnClientCancel({ provider: "openai", model: "m1", usageCallId: "cand1-late" });
    expect(committed).toHaveLength(0);

    // Candidate 2 succeeds and accepts normally — root MUST still be unsettled and accept cand2!
    const cand2 = root.createChild();
    cand2.record({ provider: "openai", model: "m2", usageCallId: "cand2-call" });
    await cand2.accept();
    await root.accept();
    await root.waitForPersistence();
    expect(chainedDone).toBe(true);
    expect(committed.map((e) => e.usageCallId)).toEqual(["cand2-call"]);

    // 2. Fusion judge failure discards root usageCommitter so promoted panel entries are NOT leaked/left unsettled
    const fusionCommitted = [];
    const fusionRoot = createUsageCommitter({
      requestId: "req-r2-fusion-judge-fail",
      commitFn: async (entry) => { fusionCommitted.push(entry); },
    });

    const judgeFailRes = await runWithIngressContext({ usageCommitter: fusionRoot }, () => handleFusionChat({
      body: { model: "f-fail", messages: [{ role: "user", content: "hi" }] },
      models: ["openai/p1", "openai/p2"],
      judgeModel: "openai/judge",
      tuning: { minPanel: 2, stragglerGraceMs: 50, panelHardTimeoutMs: 5000 },
      log: silentLog,
      comboName: "f-fail",
      handleSingleModel: async (_body, model, isPanel) => {
        const { usageCommitter: committer } = getIngressContext();
        if (isPanel) {
          committer?.record({ provider: "openai", model, usageCallId: `panel-${model}` });
          return new Response(
            JSON.stringify({ choices: [{ message: { content: `ans-${model}` } }] }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        // Judge fails with 502
        committer?.record({ provider: "openai", model, usageCallId: "judge-fail" });
        return new Response("bad gateway", { status: 502 });
      },
    }));
    expect(judgeFailRes.status).toBe(502);
    // Calling accept() afterward must still commit 0 rows because fusionRoot was discarded!
    await fusionRoot.accept();
    await fusionRoot.waitForPersistence();
    expect(fusionCommitted).toHaveLength(0);

    // 3. Fusion single-survivor failure also discards root usageCommitter
    const singleCommitted = [];
    const singleRoot = createUsageCommitter({
      requestId: "req-r2-fusion-single-fail",
      commitFn: async (entry) => { singleCommitted.push(entry); },
    });
    let pCalls = 0;
    const singleFailRes = await runWithIngressContext({ usageCommitter: singleRoot }, () => handleFusionChat({
      body: { model: "f-single-fail", messages: [{ role: "user", content: "hi" }] },
      models: ["openai/p1", "openai/p2"],
      judgeModel: "openai/judge",
      tuning: { minPanel: 2, stragglerGraceMs: 50, panelHardTimeoutMs: 5000 },
      log: silentLog,
      comboName: "f-single-fail",
      handleSingleModel: async (_body, model, isPanel) => {
        const { usageCommitter: committer } = getIngressContext();
        if (isPanel) {
          pCalls++;
          if (pCalls === 1) {
            committer?.record({ provider: "openai", model, usageCallId: "p1-ok" });
            return new Response(
              JSON.stringify({ choices: [{ message: { content: "only-one" } }] }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
          return new Response("err", { status: 500 });
        }
        return new Response("final-err", { status: 503 });
      },
    }));
    expect(singleFailRes.status).toBe(503);
    await singleRoot.accept();
    await singleRoot.waitForPersistence();
    expect(singleCommitted).toHaveLength(0);
  });

  it("returns 499 cleanly in handleEmbeddingsCore when client aborts mid-error-body or mid-JSON read", async () => {
    const { handleEmbeddingsCore } = await import("open-sse/handlers/embeddingsCore.js");
    const origFetch = globalThis.fetch;

    try {
      // Case 1: Client aborts while reading upstream error body (parseUpstreamError)
      const errCtrl = new AbortController();
      globalThis.fetch = vi.fn(async () => ({
        ok: false,
        status: 500,
        headers: new Headers(),
        text: async () => {
          const abortErr = new Error("Request aborted");
          abortErr.name = "AbortError";
          errCtrl.abort(abortErr);
          throw abortErr;
        },
      }));
      const errRes = await handleEmbeddingsCore({
        body: { model: "openai/text-embedding-3-small", input: "hello" },
        modelInfo: { provider: "openai", model: "text-embedding-3-small" },
        credentials: { apiKey: "sk-up" },
        log: silentLog,
        signal: errCtrl.signal,
      });
      expect(errRes.success).toBe(false);
      expect(errRes.status).toBe(499);

      // Case 2: Client aborts while reading upstream 200 JSON body
      const jsonCtrl = new AbortController();
      globalThis.fetch = vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => {
          const abortErr = new Error("Request aborted");
          abortErr.name = "AbortError";
          jsonCtrl.abort(abortErr);
          throw abortErr;
        },
      }));
      const jsonRes = await handleEmbeddingsCore({
        body: { model: "openai/text-embedding-3-small", input: "hello" },
        modelInfo: { provider: "openai", model: "text-embedding-3-small" },
        credentials: { apiKey: "sk-up" },
        log: silentLog,
        signal: jsonCtrl.signal,
      });
      expect(jsonRes.success).toBe(false);
      expect(jsonRes.status).toBe(499);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("Round 4 fixes: no +2000 SSE inflation, nested combo discard without double-billing, fusion cancel waits for Stage 2, embeddings Stage 2 cancel, non-stream fallback usage & abortUtils guard", async () => {
    const { db, saveRequestUsage } = await initTempSqlite();
    const { createPassthroughStreamWithLogger } = await import("open-sse/utils/stream.js");
    const { createUsageCommitter } = await import("open-sse/utils/usageCommitter.js");
    const { handleChatCore } = await import("open-sse/handlers/chatCore.js");
    const { handleEmbeddings } = await import("../../../src/sse/handlers/embeddings.js");
    const { createApiKey, updateApiKey } = await import("../../../src/lib/db/repos/apiKeysRepo.js");
    const { createProviderConnection } = await import("../../../src/lib/db/repos/connectionsRepo.js");
    const { isClientAbortError } = await import("open-sse/utils/abortUtils.js");

    // 1. P3 #7: isClientAbortError does NOT misclassify internal AbortError when clientSignal is NOT aborted
    const liveCtrl = new AbortController();
    const internalAbort = new Error("Internal timeout");
    internalAbort.name = "AbortError";
    expect(isClientAbortError(internalAbort, liveCtrl.signal)).toBe(false);

    // 2. P1 #2: Passthrough SSE finish_reason (no usage) followed by chunk N+1 real usage=50 in enforce mode
    //    MUST NOT inflate prompt_tokens with +2000 BUFFER_TOKENS (must remain 50, NOT 2017!).
    let capturedUsage = null;
    const stream = inEnforce({}, () => createPassthroughStreamWithLogger(
      "openai",
      null,
      "gpt-4o",
      "conn-1",
      { model: "gpt-4o", messages: [{ role: "user", content: "hi" }] },
      (_out, u) => { capturedUsage = u; },
      "sk-r4-sse",
      null
    ));
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    const enc = new TextEncoder();
    const readAll = (async () => {
      while (!(await reader.read()).done) {}
    })();
    await writer.write(enc.encode('data: {"id":"c1","choices":[{"index":0,"delta":{"content":"Hello"},"finish_reason":"stop"}]}\n\n'));
    await writer.write(enc.encode('data: {"id":"c1","choices":[],"usage":{"prompt_tokens":50,"completion_tokens":5,"total_tokens":55}}\n\n'));
    await writer.write(enc.encode("data: [DONE]\n\n"));
    await writer.close();
    await readAll;
    expect(capturedUsage?.prompt_tokens).toBe(50);
    expect(capturedUsage?.completion_tokens).toBe(5);

    // 3. P1 #3: Nested combo discards empty inner combo without double-billing, and ancestor discard propagates
    const nestedCommitted = [];
    const outerRoot = createUsageCommitter({
      requestId: "req-r4-nested-discard",
      commitFn: async (entry) => { nestedCommitted.push(entry); },
    });
    const nestedRes = await runWithIngressContext({ usageCommitter: outerRoot }, () => handleComboChat({
      body: { model: "outer", messages: [{ role: "user", content: "hi" }] },
      models: ["inner-combo", "openai/gpt-4o"],
      comboName: "outer",
      log: silentLog,
      handleSingleModel: async (b, m) => {
        const { usageCommitter: outerCandCommitter } = getIngressContext();
        if (m === "inner-combo") {
          return handleComboChat({
            body: b,
            models: ["bad/empty-model"],
            comboName: "inner-combo",
            log: silentLog,
            handleSingleModel: async (_b2, m2) => {
              const { usageCommitter: innerCandCommitter } = getIngressContext();
              innerCandCommitter?.record({ provider: "bad", model: m2, usageCallId: "inner-empty-call" });
              return new Response(
                JSON.stringify({ choices: [{ message: { content: "" }, finish_reason: "in_progress" }] }),
                { status: 200, headers: { "Content-Type": "application/json" } }
              );
            },
          });
        }
        outerCandCommitter?.record({ provider: "openai", model: "gpt-4o", usageCallId: "outer-good-call" });
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "Good answer" }, finish_reason: "stop" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    }));
    expect(nestedRes.status).toBe(200);
    await outerRoot.waitForPersistence();
    expect(nestedCommitted.map((e) => e.usageCallId)).toEqual(["outer-good-call"]);

    // Ancestor discard propagation even if root later cancels
    const propCommitted = [];
    const propRoot = createUsageCommitter({ requestId: "req-prop", commitFn: async (e) => propCommitted.push(e) });
    const parentC = propRoot.createChild();
    const grandChildC = parentC.createChild();
    parentC.discard();
    await propRoot.commitOnClientCancel();
    await grandChildC.record({ provider: "openai", model: "m", usageCallId: "late-grandchild" });
    await propRoot.waitForPersistence();
    expect(propCommitted).toHaveLength(0);

    // 4. P1 #5: Fusion client abort waits for unwinding panel call to record Stage-2 client_cancel before returning 499
    const fusionCancelCommitted = [];
    const fusionCancelRoot = createUsageCommitter({
      requestId: "req-r4-fusion-unwind",
      commitFn: async (e) => { fusionCancelCommitted.push(e); },
    });
    const fCtrl = new AbortController();
    setTimeout(() => fCtrl.abort(makeResponseAborted()), 25);
    const fAbortRes = await runWithIngressContext({ clientSignal: fCtrl.signal, usageCommitter: fusionCancelRoot }, () => handleFusionChat({
      body: { model: "f-unwind", messages: [{ role: "user", content: "hi" }] },
      models: ["openai/p1", "openai/p2"],
      judgeModel: "openai/judge",
      tuning: { minPanel: 2, stragglerGraceMs: 500, panelHardTimeoutMs: 5000 },
      log: silentLog,
      comboName: "f-unwind",
      handleSingleModel: async (_b, model) =>
        new Promise((resolve) => {
          const { clientSignal: sig, usageCommitter: pCommitter } = getIngressContext();
          sig.addEventListener("abort", () => {
            // Simulate async unwinding (40ms) before Stage-2 cancel entry is recorded
            setTimeout(() => {
              pCommitter?.record({ provider: "openai", model, status: "client_cancel", usageCallId: `stage2-${model}` });
              resolve(new Response(null, { status: 499 }));
            }, 40);
          }, { once: true });
        }),
    }));
    expect(fAbortRes.status).toBe(499);
    await fusionCancelRoot.waitForPersistence();
    expect(fusionCancelCommitted.map((e) => e.usageCallId).sort()).toEqual(["stage2-openai/p1", "stage2-openai/p2"]);

    // 5. P2 #10: Non-streaming response omitting `usage` in enforce mode falls back to unbuffered estimation
    const noUsageUpstream = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: "cmpl-nou",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "Fallback usage reply." }, finish_reason: "stop" }],
      }));
    });
    await new Promise((r) => noUsageUpstream.listen(0, "127.0.0.1", r));
    const noUsageUrl = `http://127.0.0.1:${noUsageUpstream.address().port}/v1`;
    try {
      const noUsageRes = await inEnforce({ requestId: "req-r4-nou" }, () => handleChatCore({
        body: { model: "openai-compatible-nou/gpt-4o", stream: false, messages: [{ role: "user", content: "Hello world!" }] },
        modelInfo: { provider: "openai-compatible-nou", model: "gpt-4o" },
        credentials: { apiKey: "sk-up", providerSpecificData: { baseUrl: noUsageUrl } },
        log: silentLog,
        clientRawRequest: { endpoint: "/v1/chat/completions", headers: {} },
        apiKey: "sk-r4-nonstream-fallback",
      }));
      expect(noUsageRes.success).toBe(true);
      await new Promise((r) => setTimeout(r, 30));
      const nouRows = db.all(`SELECT promptTokens, completionTokens FROM usageHistory WHERE apiKey = ?`, ["sk-r4-nonstream-fallback"]);
      expect(nouRows).toHaveLength(1);
      expect(nouRows[0].promptTokens).toBeGreaterThan(0);
      expect(nouRows[0].promptTokens).toBeLessThan(200);
      expect(nouRows[0].completionTokens).toBeGreaterThan(0);
    } finally {
      noUsageUpstream.closeAllConnections?.();
      await new Promise((r) => noUsageUpstream.close(r));
    }

    // 6. P2 #6: /v1/embeddings post-fetch abort in enforce mode records Stage-2 client_cancel usage
    const slowEmbUpstream = http.createServer((req, res) => {
      req.resume();
      res.on("close", () => { try { res.end(); } catch {} });
    });
    await new Promise((r) => slowEmbUpstream.listen(0, "127.0.0.1", r));
    const slowEmbUrl = `http://127.0.0.1:${slowEmbUpstream.address().port}/v1/embeddings`;
    try {
      await createProviderConnection({
        provider: "selfhosted-embedding",
        authType: "apikey",
        name: "SlowEmb",
        apiKey: "sk-emb",
        isActive: true,
        providerSpecificData: { baseUrl: slowEmbUrl },
      });
      const embKey = await createApiKey("EmbCancelKey", "m1");
      await updateApiKey(embKey.id, { access: { restricted: true, allow: ["selfhosted-embedding/e1"] } });
      const embCtrl = new AbortController();
      setTimeout(() => embCtrl.abort(makeResponseAborted()), 40);
      const embAbortReq = new Request("https://demo.ngrok-free.dev/v1/embeddings", {
        method: "POST",
        headers: { host: "demo.ngrok-free.dev", authorization: `Bearer ${embKey.key}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "selfhosted-embedding/e1", input: ["text one", "text two"] }),
        signal: embCtrl.signal,
      });
      const embAbortRes = await handleEmbeddings(embAbortReq, {
        preParsedBody: { model: "selfhosted-embedding/e1", input: ["text one", "text two"] },
        restrictedIngress: true,
        restrictedIngressMode: "enforce",
      });
      expect(embAbortRes.status).toBe(499);
      const embCancelRows = db.all(
        `SELECT status, promptTokens, completionTokens FROM usageHistory WHERE apiKey = ?`,
        [embKey.key]
      );
      expect(embCancelRows).toHaveLength(1);
      expect(embCancelRows[0].status).toBe("client_cancel");
      expect(embCancelRows[0].promptTokens).toBeGreaterThan(0);
      expect(embCancelRows[0].completionTokens).toBe(0);
    } finally {
      slowEmbUpstream.closeAllConnections?.();
      await new Promise((r) => slowEmbUpstream.close(r));
    }

    // 7. Round 5 P1 #2: Translate-mode Responses/Codex stream accumulates output_text/reasoning deltas
    //    so Mốc 4 client_cancel before response.completed charges non-zero completion_tokens!
    const { createSSETransformStreamWithLogger } = await import("open-sse/utils/stream.js");
    const { FORMATS } = await import("open-sse/translator/formats.js");
    let codexCancelUsage = null;
    const codexStream = inEnforce({}, () => createSSETransformStreamWithLogger(
      FORMATS.OPENAI_RESPONSES,
      FORMATS.OPENAI,
      "codex",
      null,
      null,
      "gpt-5",
      "conn-codex",
      { model: "codex/gpt-5", messages: [{ role: "user", content: "Write a paragraph." }] },
      (_out, u) => { codexCancelUsage = u; },
      "sk-r5-codex",
      null,
      null
    ));
    const cWriter = codexStream.writable.getWriter();
    const cReader = codexStream.readable.getReader();
    const drainCodex = (async () => {
      try {
        while (!(await cReader.read()).done) {}
      } catch {}
    })();
    await cWriter.write(enc.encode('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"This is a multi-word Codex output delta that must be billed on client cancel."}\n\n'));
    await cWriter.write(enc.encode('event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"Reasoning tokens also counted."}\n\n'));
    // Simulate Mốc 4 client cancel before response.completed arrives
    codexStream.finalizeOnDisconnect("client_cancel");
    await cWriter.close().catch(() => {});
    await drainCodex;
    expect(codexCancelUsage?.prompt_tokens).toBeGreaterThan(0);
    expect(codexCancelUsage?.completion_tokens).toBeGreaterThan(10);

    // 8. Round 6 P2 #2, #3, #4:
    //    - CommandCode inspectAndWrapCommandCodeResponse rethrows AbortError on signal abort
    //    - Kiro execute() rethrows AbortError from executeCreateResponse on 429 fallback
    //    - Cursor transformProtobufToJSON avoids +2000 BUFFER_TOKENS inside restricted ALS
    const { inspectAndWrapCommandCodeResponse } = await import("open-sse/executors/commandcode.js");
    const { KiroExecutor } = await import("open-sse/executors/kiro.js");
    const { CursorExecutor } = await import("open-sse/executors/cursor.js");
    const { runWithRestrictedLogContext } = await import("open-sse/utils/restrictedLogContext.js");

    // 8a. CommandCode peek abort rethrows
    const ccCtrl = new AbortController();
    const ccAbortErr = new Error("Request aborted");
    ccAbortErr.name = "AbortError";
    const ccFakeRes = {
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          read: async () => {
            ccCtrl.abort(ccAbortErr);
            throw ccAbortErr;
          },
          releaseLock: () => {},
        }),
      },
    };
    await expect(inspectAndWrapCommandCodeResponse(ccFakeRes, "m", ccCtrl.signal)).rejects.toThrow("Request aborted");

    // 8b. Kiro auto 429 fallback rethrows client AbortError from executeCreateResponse
    const kiroExec = new KiroExecutor();
    const kiroCtrl = new AbortController();
    const kiroAbortErr = new Error("Client disconnected");
    kiroAbortErr.name = "AbortError";
    const origSuperExec = Object.getPrototypeOf(KiroExecutor.prototype).execute;
    Object.getPrototypeOf(KiroExecutor.prototype).execute = async () => ({
      response: new Response("USER_REQUEST_RATE_EXCEEDED", { status: 429 }),
      url: "https://kiro.example",
      headers: {},
      transformedBody: {},
    });
    kiroExec.executeCreateResponse = async () => {
      kiroCtrl.abort(kiroAbortErr);
      throw kiroAbortErr;
    };
    try {
      await expect(
        kiroExec.execute({
          model: "claude-sonnet-4",
          body: { conversationState: {} },
          stream: true,
          credentials: { providerSpecificData: {} },
          signal: kiroCtrl.signal,
          log: silentLog,
        })
      ).rejects.toThrow("Client disconnected");
    } finally {
      Object.getPrototypeOf(KiroExecutor.prototype).execute = origSuperExec;
    }

    // 8c. Cursor transformProtobufToJSON avoids +2000 BUFFER_TOKENS inside restricted ALS, keeps baseline outside
    const { wrapConnectRPCFrame, encodeField } = await import("open-sse/utils/cursorProtobuf.js");
    const cursorFrame = Buffer.from(wrapConnectRPCFrame(encodeField(2, 2, encodeField(1, 2, "Hello from Cursor"))));
    const cursorExec = new CursorExecutor();
    const cursorBody = { model: "cursor/default", messages: [{ role: "user", content: "hi" }] };
    const restrictedCursorRes = runWithRestrictedLogContext(() =>
      cursorExec.transformProtobufToJSON(cursorFrame, "default", cursorBody)
    );
    const restrictedCursorJson = await restrictedCursorRes.json();
    expect(restrictedCursorJson.usage.prompt_tokens).toBeGreaterThan(0);
    expect(restrictedCursorJson.usage.prompt_tokens).toBeLessThan(200);

    const localCursorRes = cursorExec.transformProtobufToJSON(cursorFrame, "default", cursorBody);
    const localCursorJson = await localCursorRes.json();
    expect(localCursorJson.usage.prompt_tokens).toBeGreaterThan(2000);

    // 9. Round 7 P1 #1, P1 #2, P2 #3:
    //    - CursorExecutor.execute() rethrows AbortError on abort instead of returning HTTP 500
    //    - proxyAwareFetch() rethrows AbortError immediately on MITM bypass host without opening direct socket
    //    - PASSTHROUGH flush() parses unterminated trailing data: JSON & bills prompt tokens on 0-content content_filter
    const { proxyAwareFetch } = await import("open-sse/utils/proxyFetch.js");
    const preAbortCtrl = new AbortController();
    preAbortCtrl.abort(makeResponseAborted());

    await expect(
      cursorExec.execute({
        model: "default",
        body: { model: "cursor/default", messages: [{ role: "user", content: "hi" }] },
        stream: true,
        credentials: { accessToken: "tok", providerSpecificData: {} },
        signal: preAbortCtrl.signal,
        log: silentLog,
      })
    ).rejects.toThrow();

    await expect(
      proxyAwareFetch("https://api2.cursor.sh/test", { method: "POST", signal: preAbortCtrl.signal })
    ).rejects.toThrow();

    // PASSTHROUGH flush() parses unterminated trailing data: chunk (no final \n)
    let tailUsage = null;
    const tailStream = inEnforce({}, () => createPassthroughStreamWithLogger(
      "openai", null, "gpt-4o", "c-tail",
      { model: "gpt-4o", messages: [{ role: "user", content: "hello" }] },
      (_out, u) => { tailUsage = u; }, "sk-tail", null
    ));
    const tw = tailStream.writable.getWriter();
    const tr = tailStream.readable.getReader();
    const drainTail = (async () => { while (!(await tr.read()).done) {} })();
    await tw.write(enc.encode('data: {"choices":[{"delta":{"content":"tail-only"}}],"usage":{"prompt_tokens":33,"completion_tokens":4}}'));
    await tw.close();
    await drainTail;
    expect(tailUsage?.prompt_tokens).toBe(33);
    expect(tailUsage?.completion_tokens).toBe(4);

    // Accepted 0-content content_filter stream without usage still bills prompt_tokens in enforce mode
    let cfUsage = null;
    const cfStream = inEnforce({}, () => createPassthroughStreamWithLogger(
      "openai", null, "gpt-4o", "c-cf",
      { model: "gpt-4o", messages: [{ role: "user", content: "A prompt that gets content filtered by upstream." }] },
      (_out, u) => { cfUsage = u; }, "sk-cf", null
    ));
    const cw = cfStream.writable.getWriter();
    const cr = cfStream.readable.getReader();
    const drainCf = (async () => { while (!(await cr.read()).done) {} })();
    await cw.write(enc.encode('data: {"choices":[{"index":0,"delta":{},"finish_reason":"content_filter"}]}\n\ndata: [DONE]\n\n'));
    await cw.close();
    await drainCf;
    expect(cfUsage?.prompt_tokens).toBeGreaterThan(0);
    expect(cfUsage?.completion_tokens).toBe(0);
  });
});
