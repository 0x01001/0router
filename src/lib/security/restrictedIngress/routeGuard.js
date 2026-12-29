import {
  getRestrictedIngressConfig,
  matchesRestrictedIngress,
  getRequestHostForAudit,
  stripCorsFromResponse,
  restrictedErrorResponse,
  auditRestrictedEvent,
} from "./index.js";
import { readJsonBodyWithLimit } from "./payloadValidator.js";
import { recordUserText } from "@/lib/auditPayload.js";

const NO_RETRY_ENFORCE_STATUSES = new Set([400, 401, 403, 413, 415]);

/**
 * Shared OPTIONS preflight handler for restricted-ingress-aware endpoints.
 * Preserves baseline wildcard CORS on localhost/non-restricted or MODE != enforce,
 * and denies preflight (403, no CORS) on restricted ingress when enforce + ALLOW_CORS=false.
 */
export function handleRestrictedOptions(request, allowedMethods = "POST, OPTIONS") {
  if (request) {
    const config = getRestrictedIngressConfig(process.env, { dedupeWarnings: true });
    if (matchesRestrictedIngress(request, config) && config.mode === "enforce" && !config.allowCors) {
      return restrictedErrorResponse(403, "CORS preflight not allowed on restricted ingress", {
        type: "forbidden",
        allowCors: false,
        mode: "enforce",
      });
    }
  }
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": allowedMethods,
      "Access-Control-Allow-Headers": "*",
    },
  });
}

/**
 * Shared POST wrapper for restricted-ingress Layer 3 endpoints (/v1/chat/completions, /v1/embeddings):
 *   - Fast path: non-restricted or MODE=off runs `runBaseline()` untouched.
 *   - Reads JSON body via `readJsonBodyWithLimit` (Group 1/2 safety + byte cap + near-limit telemetry).
 *   - Runs endpoint-specific Group 3 `validatePayload` (deny 400 in enforce, shadow audit in log).
 *   - Invokes `runRestricted(restrictedOptions)` with pre-parsed body and config.
 *   - Post-processes response in enforce mode (strip CORS when !allowCors; ensure x-should-retry: false on 4xx denials).
 */
export async function withRestrictedIngressRoute({
  request,
  defaultPathname,
  validatePayload,
  runBaseline,
  runRestricted,
}) {
  const config = getRestrictedIngressConfig(process.env, { dedupeWarnings: true });
  const isRestricted = matchesRestrictedIngress(request, config);

  // Fast path: non-restricted or MODE=off runs 100% baseline behavior untouched
  if (!isRestricted || config.mode === "off") {
    return await runBaseline();
  }

  const pathname = (() => {
    try {
      return new URL(request.url).pathname;
    } catch {
      return defaultPathname;
    }
  })();
  const host = getRequestHostForAudit(request, config);

  // Read body with byte limit + Group 1/2 safety validation
  const parsed = await readJsonBodyWithLimit(request, config, { pathname, host });
  if (!parsed.ok) {
    auditRestrictedEvent({
      mode: config.mode,
      action: "deny",
      reason: parsed.reason,
      method: "POST",
      pathname,
      host,
      bytes: parsed.bytes,
      status: parsed.status,
    });
    return restrictedErrorResponse(parsed.status, parsed.message, {
      type:
        parsed.status === 413
          ? "payload_too_large"
          : parsed.status === 415
            ? "unsupported_media_type"
            : "invalid_request_error",
      code: parsed.reason,
      allowCors: config.allowCors,
      mode: config.mode,
      closeConnection: parsed.group === 1,
    });
  }

  recordUserText(request, parsed.body);
  if (parsed.exceededLimit) {
    auditRestrictedEvent({
      mode: config.mode,
      action: "shadow",
      reason: "body_too_large",
      method: "POST",
      pathname,
      host,
      bytes: parsed.bytes,
      model: parsed.body?.model,
    });
  }

  // Group 3: Strict endpoint payload validation
  const validation = validatePayload(parsed.body, config, { pathname, host });
  if (!validation.valid) {
    if (config.mode === "enforce") {
      auditRestrictedEvent({
        mode: "enforce",
        action: "deny",
        reason: validation.reason,
        method: "POST",
        pathname,
        host,
        bytes: parsed.bytes,
        model: parsed.body?.model,
        status: 400,
      });
      return restrictedErrorResponse(400, validation.message, {
        type: "invalid_request_error",
        code: validation.reason,
        allowCors: config.allowCors,
        mode: "enforce",
      });
    }
    auditRestrictedEvent({
      mode: "log",
      action: "shadow",
      reason: validation.reason,
      method: "POST",
      pathname,
      host,
      bytes: parsed.bytes,
      model: parsed.body?.model,
    });
  }

  const response = await runRestricted({
    preParsedBody: parsed.body,
    restrictedIngress: true,
    restrictedIngressMode: config.mode,
    restrictedIngressConfig: config,
  });

  let out = response;
  if (config.mode === "enforce") {
    if (!config.allowCors) {
      out = stripCorsFromResponse(out);
    }
    if (NO_RETRY_ENFORCE_STATUSES.has(out.status) && !out.headers.get("x-should-retry")) {
      const headers = new Headers(out.headers);
      headers.set("x-should-retry", "false");
      out = new Response(out.body, { status: out.status, statusText: out.statusText, headers });
    }
  }
  return out;
}
