import { randomUUID } from "node:crypto";
import { callResult, createErrorReader, recordedUserText } from "./auditPayload.js";
import { saveCompletedAudit } from "./db/repos/auditWriter.js";
import { extractRestrictedApiKey, getRestrictedIngressConfig, matchesRestrictedIngress } from "./security/restrictedIngress/index.js";

const pending = new Set();
// Each open audit holds up to 64 KiB of its response.
const MAX_AUDITS = 1000;
const CANCELLED = "Cancelled by the client";
let active = 0;

const reason = (error) => String(error?.message || error || "Unknown error");

// Only maintenance/tests wait for writes. Never use this barrier in a route.
export function drainRequestAudits() {
  return Promise.all([...pending]);
}

export async function withRequestAudit(request, handler) {
  const requestId = randomUUID();
  const config = getRestrictedIngressConfig(process.env, { dedupeWarnings: true });
  const restricted = config.mode !== "off" && matchesRestrictedIngress(request, config);
  const url = new URL(request.url);
  const key = extractRestrictedApiKey(request) || (!restricted && (request.headers.get("x-goog-api-key") || url.searchParams.get("key")));
  if (!key) return handler(requestId);

  if (active >= MAX_AUDITS) {
    console.warn("[requestAudit] Capacity reached, skipping", requestId);
    return handler(requestId);
  }
  active++;
  const timestamp = new Date().toISOString();
  const signal = request.signal;
  const errors = createErrorReader();
  let response = null;
  let reader = null;
  let settled = false;
  /** `error`: what stopped the call, or undefined when the response itself tells. */
  function settle(error) {
    if (settled) return;
    settled = true;
    active--;
    signal?.removeEventListener("abort", onAbort);
    const cancelled = signal?.aborted || error === CANCELLED;
    const failed = Boolean(response && !response.ok);
    let reported = null;
    // The client is still waiting for the end of its response: a log problem must not reach it.
    if (!cancelled && error === undefined) try { reported = errors.error(failed); } catch { /* Falls back to the HTTP status. */ }
    const message = cancelled ? CANCELLED : error ?? reported ?? (failed ? `HTTP ${response.status}` : null);
    const status = cancelled ? "client_cancel" : message ? "error" : "success";
    const job = saveCompletedAudit(key, {
      requestId, timestamp, endpoint: url.pathname, status, httpStatus: response?.status ?? null,
      request: recordedUserText(request), response: callResult(status, message),
    }).catch(() => {
      console.error("[requestAudit] Audit not persisted", requestId);
    }).finally(() => pending.delete(job));
    pending.add(job);
  }
  // A client abort settles the record and stops upstream even if the body is never pulled.
  function onAbort() {
    settle(CANCELLED);
    reader?.cancel(signal.reason).catch(() => {});
  }
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    response = await handler(requestId);
  } catch (error) {
    settle(reason(error));
    throw error;
  }
  if (!response.body) {
    settle();
    return response;
  }
  reader = response.body.getReader();
  if (signal?.aborted) onAbort();
  // Forward on demand: teeing the response would keep upstream alive after cancellation.
  return new Response(new ReadableStream({
    async pull(controller) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (error) {
        settle(reason(error));
        controller.error(error);
        return;
      }
      if (chunk.done) {
        settle();
        controller.close();
        return;
      }
      if (!settled) try { errors.push(chunk.value); } catch { /* The log loses its error detail, the client nothing. */ }
      controller.enqueue(chunk.value);
    },
    async cancel(why) {
      settle(CANCELLED);
      await reader.cancel(why);
    },
  }), response);
}
