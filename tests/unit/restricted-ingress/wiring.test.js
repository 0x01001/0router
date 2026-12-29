import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../../..");

// The ingress layer lives in restricted-ingress-core.cjs, src/lib/security/restrictedIngress/ and
// open-sse/utils/restrictedLogContext.js. Upstream files only call it, so a merge can drop a call
// without any conflict: when a case fails, put the call back rather than editing this table.
const WIRING = {
  // Layer 1: raw HTTP server
  "custom-server.js": [
    "ingress.loadRestrictedIngressEnv(",
    "ingress.wrapIngressHandler(",
    "ingress.interceptIngressUpgrades(",
    "ingress.logBootIngressConfig(",
  ],
  "src/instrumentation.js": ["checkRestrictedIngressBootReadiness("],
  // Layer 2: Next proxy and dashboard guard
  "src/proxy.js": ["withIngressProxyGuard("],
  "src/dashboardGuard.js": ["matchesRestrictedIngress("],
  // Layer 3: the two public endpoints
  "src/app/api/v1/chat/completions/route.js": [
    "withRestrictedIngressRoute(", "validateRestrictedChatPayload(", "handleRestrictedOptions(",
  ],
  "src/app/api/v1/embeddings/route.js": [
    "withRestrictedIngressRoute(", "validateRestrictedEmbeddingsPayload(", "handleRestrictedOptions(",
  ],
  "src/lib/requestAudit.js": ["matchesRestrictedIngress("],
  "src/sse/handlers/chat.js": [
    'withIngress("chat"',
    "readIngressBody(",
    "cleanIngressClientRequest(",
    "await authorizeIngress(",
    "await checkIngressTarget(",
    "enforce ? FORMATS.OPENAI",
    "clientSignal?.aborted",
  ],
  "src/sse/handlers/embeddings.js": [
    'withIngress("embeddings"',
    "readIngressBody(",
    "await authorizeIngress(",
    "await checkIngressTarget(",
    "signal: clientSignal",
    '"client_cancel"',
  ],
  "src/sse/services/auth.js": ["getIngressContext()"],
  "src/sse/services/keyAccess.js": ["getIngressContext()"],
  // Engine: what restricted traffic must not reach
  "open-sse/handlers/chatCore.js": ["getIngressContext()", "stripIngressHeaders(", "!isEnforceRestricted && providerThinking"],
  "open-sse/translator/concerns/prefetch.js": ["getIngressContext().skipRemoteImagePrefetch"],
  "open-sse/utils/bypassHandler.js": ["getIngressContext().enforce"],
  "open-sse/utils/clientDetector.js": ["getIngressContext().enforce"],
  // Engine: cancellation, and usage recorded when the client disconnects
  "open-sse/handlers/chatCore/requestDetail.js": ["ingress = getIngressContext()", "usageCommitter.record("],
  "open-sse/handlers/chatCore/streamingHandler.js": ["ingress = getIngressContext()", "commitOnClientCancel("],
  "open-sse/handlers/chatCore/nonStreamingHandler.js": [
    "getIngressContext()", "recordStage2ClientCancelUsage(", "handleAbort(err)", "ensureEnforceUsageFallback(",
  ],
  "open-sse/handlers/chatCore/sseToJsonHandler.js": [
    "getIngressContext()", "recordStage2ClientCancelUsage(", "handleAbort(err)", "ensureEnforceUsageFallback(",
  ],
  "open-sse/services/combo.js": [
    "getIngressContext().enforce",
    "getIngressContext().clientSignal",
    "usageCommitter } = openComboIngress()",
    "runWithIngressContext({ usageCommitter: candCommitter }",
    "clientSignal: panelControllers[idx].signal",
    "candCommitter?.discard()",
    "candCommitter.accept()",
    "candCommitter?.commitOnClientCancel()",
    "abortableSleep(cooldownMs, clientSignal)",
    "return answerWith(judgeBody, judge)",
  ],
  "open-sse/utils/stream.js": ["getIngressContext()", "bindRestrictedMethods(", "ts.finalizeOnDisconnect ="],
  "open-sse/utils/streamHandler.js": [
    "getIngressContext()",
    "bindRestrictedMethods(",
    "transformStream.finalizeOnDisconnect?.(reason)",
    "finalizeOnDisconnect: transformStream.finalizeOnDisconnect",
  ],
  "open-sse/executors/base.js": ["abortableSleep(", "isClientAbortError("],
  "open-sse/executors/codex.js": ["isInRestrictedLogContext(", "abortableSleep("],
  "open-sse/executors/commandcode.js": ["abortableSleep(", "isClientAbortError("],
  "open-sse/executors/cursor.js": ["isInRestrictedLogContext(", "abortableSleep(", "isClientAbortError("],
  "open-sse/executors/kiro.js": ["abortableSleep(", "isClientAbortError("],
  "open-sse/handlers/embeddingsCore.js": ["isInRestrictedLogContext(", "isClientAbortError("],
  "open-sse/services/tokenRefresh.js": ["isInRestrictedLogContext(", "abortableSleep(", "isClientAbortError("],
  // Layer 4: nothing sensitive in logs
  "open-sse/utils/proxyFetch.js": ["isInRestrictedLogContext(", "isClientAbortError("],
  "open-sse/utils/usageTracking.js": ["isInRestrictedLogContext("],
  "open-sse/utils/debugLog.js": ["isInRestrictedLogContext("],
  "open-sse/utils/requestLogger.js": ["!LOGGING_ENABLED || isInRestrictedLogContext(", "!LOGS_DIR || isInRestrictedLogContext("],
  "src/sse/utils/logger.js": ["cleanForRestricted(message, data)", "isInRestrictedLogContext("],
};

function codeOf(file) {
  return fs.readFileSync(path.join(ROOT, file), "utf8")
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line)) // a commented-out call does not count
    .join("\n");
}

describe("restricted ingress wiring", () => {
  it.each(Object.entries(WIRING))("%s still calls the ingress layer", (file, hooks) => {
    const code = codeOf(file);
    const missing = hooks.filter((hook) => !code.includes(hook));
    expect(missing, `${file} lost ingress calls (dropped in a merge?)`).toEqual([]);
  });
});
