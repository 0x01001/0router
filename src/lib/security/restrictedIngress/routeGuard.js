import crypto from "node:crypto";
import {
  getRestrictedIngressConfig,
  matchesRestrictedIngress,
  getRequestHostForAudit,
  sanitizeRestrictedClientHeaders,
  stripCorsFromResponse,
  restrictedErrorResponse,
  auditRestrictedEvent,
  maskKeyForAudit,
  acquireInflightSlot,
  wrapResponseWithInflightRelease,
} from "./index.js";
import { readJsonBodyWithLimit } from "./payloadValidator.js";
import { authorizeRestrictedEndpointRequest } from "./authorizeEndpoint.js";
import { verifyResolvedLeafTarget } from "./endpointKindGuard.js";
import { recordUserText } from "@/lib/auditPayload.js";
import { getSettings } from "@/lib/localDb";
import { saveRequestUsage } from "@/lib/usageDb.js";
import * as log from "@/sse/utils/logger.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { createUsageCommitter } from "open-sse/utils/usageCommitter.js";
import { getIngressContext, runWithIngressContext, formatSafeErrorForLog } from "open-sse/utils/restrictedLogContext.js";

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

const DEFAULT_PATHNAMES = { chat: "/v1/chat/completions", embeddings: "/v1/embeddings" };

function pathnameOf(request, endpoint) {
  try {
    return new URL(request.url).pathname;
  } catch {
    return DEFAULT_PATHNAMES[endpoint];
  }
}

/**
 * Runs a chat/embeddings handler with the request's ingress state in context, local traffic
 * included (all flags off). The handler and the engine read it with getIngressContext().
 * An in-flight slot taken by authorizeIngress() is held until the response has ended and its
 * usage is stored.
 */
export function withIngress(endpoint, request, options, handler) {
  const config = options?.restrictedIngressConfig || getRestrictedIngressConfig(process.env, { dedupeWarnings: true });
  const restricted = options?.restrictedIngress ?? matchesRestrictedIngress(request, config);
  const mode = options?.restrictedIngressMode ?? config.mode;
  const active = restricted && mode !== "off";
  const enforce = restricted && mode === "enforce";
  const pathname = pathnameOf(request, endpoint);
  // Audit requestId (withRequestAudit) doubles as the usage requestId.
  const requestId = options?.requestId || (enforce ? crypto.randomUUID() : null);
  const persistPromises = [];
  const onPersistError = enforce
    ? (err, entry) => {
        auditRestrictedEvent({
          mode: "enforce",
          action: "usage_persist_error",
          reason: "db_write_failed",
          method: request?.method || "POST",
          pathname,
          host: getRequestHostForAudit(request, config),
          model: entry?.model,
          maskedKey: maskKeyForAudit(entry?.apiKey),
          message: formatSafeErrorForLog(err, null, true),
        });
      }
    : null;

  return runWithIngressContext({
    endpoint,
    config,
    pathname,
    restricted,
    enforce,
    // In log mode only the two guarded routes are checked; other callers of the handlers are not.
    needsAuthorization: active && (enforce || endpoint === "embeddings" || options?.restrictedIngress === true),
    preParsedBody: options?.preParsedBody,
    skipRemoteImagePrefetch: active,
    clientSignal: enforce ? request?.signal || null : null,
    requestId,
    apiKey: null,
    keyAccess: undefined,
    combos: null,
    slot: null,
    usageCommitter: null,
    createUsageCommitter: enforce && endpoint === "chat"
      ? () => createUsageCommitter({
          commitFn: (entry) => saveRequestUsage(entry, { throwOnError: true }),
          requestId,
          onPersistError,
        })
      : null,
    onPersistError,
    trackPersistPromise: enforce ? (job) => { if (job) persistPromises.push(job); } : null,
  }, async (ctx) => {
    const waitForPersistence = async () => {
      let seen = 0;
      while (true) {
        await ctx.usageCommitter?.waitForPersistence();
        if (seen >= persistPromises.length) break;
        const slice = persistPromises.slice(seen);
        seen = persistPromises.length;
        await Promise.allSettled(slice);
      }
    };

    let response;
    try {
      response = await handler();
    } catch (err) {
      try {
        if (ctx.slot) await waitForPersistence();
      } finally {
        ctx.slot?.releaseOnce();
      }
      throw err;
    }
    if (!ctx.slot) return response;
    return wrapResponseWithInflightRelease(response, { releaseOnce: ctx.slot.releaseOnce, waitForPersistence });
  });
}

/** The request's JSON body: the one the route already read and validated, or read here. Throws on invalid JSON. */
export async function readIngressBody(request) {
  const { preParsedBody } = getIngressContext();
  if (preParsedBody !== undefined) return preParsedBody;
  const body = await request.json();
  recordUserText(request, body);
  return body;
}

/** Drops what a restricted client may not hand to the engine (credentials, x-9r-*, CLI fingerprints). */
export function cleanIngressClientRequest(clientRawRequest) {
  const { restricted, enforce } = getIngressContext();
  if (!restricted) return clientRawRequest;
  return { ...clientRawRequest, headers: sanitizeRestrictedClientHeaders(clientRawRequest.headers, { enforce }) };
}

/**
 * Layer 3 checks for restricted ingress: key, endpoint kind, model allow-lists, then the per-key
 * in-flight cap. Returns the denial, or null. Afterwards extractApiKey() and getKeyAccessContext()
 * answer with the key verified here, so the handler's own checks run on that same key.
 */
export async function authorizeIngress(request, body, { beforeModelPolicyCheck = null } = {}) {
  const ctx = getIngressContext();
  if (!ctx.needsAuthorization) return null;
  const { enforce, config, endpoint, pathname } = ctx;
  const { model: modelStr, contextMarker } = endpoint === "chat" ? stripModelContextMarker(body.model) : body;
  if (enforce && contextMarker) {
    return restrictedErrorResponse(400, "Context marker [1m] is not allowed on restricted ingress", {
      type: "invalid_request_error",
      code: "context_marker_disallowed",
      allowCors: config.allowCors,
      mode: "enforce",
    });
  }

  const auth = await authorizeRestrictedEndpointRequest({
    endpoint,
    request,
    pathname,
    modelStr,
    settings: await getSettings(),
    restrictedConfig: config,
    isEnforceRestricted: enforce,
    log,
    beforeModelPolicyCheck,
  });
  if (auth.deniedResponse) return auth.deniedResponse;
  ctx.apiKey = auth.apiKey;
  ctx.keyAccess = auth.keyAccess;
  ctx.combos = auth.combosSnapshot;

  if (!enforce || !(config.maxInflightPerKey >= 1)) return null;
  const slot = acquireInflightSlot(auth.apiKey, config.maxInflightPerKey);
  if (slot.acquired) {
    ctx.slot = slot;
    return null;
  }
  auditRestrictedEvent({
    mode: "enforce",
    action: "deny",
    reason: "inflight_limit_exceeded",
    method: request?.method || "POST",
    pathname,
    host: getRequestHostForAudit(request, config),
    model: modelStr,
    maskedKey: maskKeyForAudit(auth.apiKey),
    status: 429,
  });
  return restrictedErrorResponse(429, "Too many concurrent requests for this API key", {
    type: "rate_limit_error",
    code: "inflight_limit_exceeded",
    allowCors: config.allowCors,
    mode: "enforce",
  });
}

/** Defense in depth: the model a request finally resolved to, checked right before the credential lookup. */
export async function checkIngressTarget(modelStr, provider, model) {
  const { enforce, config, endpoint, combos } = getIngressContext();
  if (!enforce) return null;
  const { allowed } = await verifyResolvedLeafTarget(endpoint, provider, model, config, { combos, targetLabel: modelStr });
  if (allowed) return null;
  return restrictedErrorResponse(403, `Model is not allowed on ${endpoint} endpoint`, {
    type: "forbidden",
    code: "endpoint_model_kind_mismatch",
    allowCors: config.allowCors,
    mode: "enforce",
  });
}
