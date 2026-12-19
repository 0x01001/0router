import coreMod from "../../../../restricted-ingress-core.cjs";
import { hasTrustedPeerHeaders } from "@/lib/auth/trustedPeer.js";

const core = coreMod.default || coreMod;

export const {
  getRestrictedIngressConfig,
  normalizeHost,
  matchesRestrictedDomain,
  parseForwardedHosts,
  extractHostCandidates,
  isAllowedRestrictedRoute,
  isApiLikePathname,
  writeIngressAuditEvent,
  maskKeyForAudit,
  sanitizeAuditString,
  resetConfigWarningCache,
} = core;

const ENFORCE_ALLOWED_CLIENT_HEADERS = new Set([
  "content-type",
  "accept",
  "accept-language",
  "x-9router-token-saver",
]);

function safeUrlHost(urlStr) {
  if (!urlStr || typeof urlStr !== "string") return "";
  try {
    return new URL(urlStr).host || "";
  } catch {
    return "";
  }
}

/**
 * Pure restricted-ingress detection (independent of RESTRICTED_INGRESS_MODE).
 * Uses the exact same host normalization & multi-source scanning as Layer 1.
 * Token-only recognition requires Layer 1's trusted internal marker
 * (`x-9r-restricted-ingress: "1"` + `hasTrustedPeerHeaders(request)`).
 */
export function matchesRestrictedIngress(request, configOverride = null) {
  if (!request) return false;
  const config = configOverride || core.getRestrictedIngressConfig(process.env, { dedupeWarnings: true });
  const trusted = hasTrustedPeerHeaders(request);

  if (trusted && request.headers?.get?.("x-9r-restricted-ingress") === "1") {
    return true;
  }

  const candidates = core.extractHostCandidates({
    headers: request.headers,
    includeTrustedX9r: trusted,
  });

  const all = [...candidates.allCandidates];
  if (candidates.hostValues.length === 0) {
    const urlHost = request.nextUrl?.host || safeUrlHost(request.url);
    if (urlHost) all.push(urlHost);
  }

  return all.some((h) => core.matchesRestrictedDomain(h, config.domains));
}

export function getRequestHostForAudit(request, configOverride = null) {
  if (!request) return "";
  const config = configOverride || core.getRestrictedIngressConfig(process.env, { dedupeWarnings: true });
  const trusted = hasTrustedPeerHeaders(request);
  const candidates = core.extractHostCandidates({
    headers: request.headers,
    includeTrustedX9r: trusted,
  });
  for (const h of candidates.allCandidates) {
    if (core.matchesRestrictedDomain(h, config.domains)) {
      return core.normalizeHost(h);
    }
  }
  const fallback = candidates.hostValues[0] || request.nextUrl?.host || safeUrlHost(request.url);
  return core.normalizeHost(fallback || "");
}

/**
 * Strict API key extractor for restricted ingress (enforce + shadow audit).
 * Accepts ONLY:
 *   - Authorization: Bearer <token> (case-insensitive scheme per RFC 7235, trimmed, non-empty)
 *   - x-api-key (trimmed, non-empty)
 * Explicitly rejects/ignores ?key= and x-goog-api-key.
 */
export function extractRestrictedApiKey(request) {
  const headers = request?.headers;
  if (!headers?.get) return null;

  const auth = headers.get("Authorization") || headers.get("authorization");
  if (typeof auth === "string") {
    const m = auth.trim().match(/^bearer\s+(.+)$/i);
    if (m) {
      const token = m[1].trim();
      if (token.length > 0) return token;
      return null;
    }
  }

  const xApiKey = headers.get("x-api-key");
  if (typeof xApiKey === "string") {
    const trimmed = xApiKey.trim();
    if (trimmed.length > 0) return trimmed;
  }

  return null;
}

/**
 * Sanitizes client headers before passing to chatCore (credentials.rawHeaders).
 * - Always (off/log/enforce): strips internal x-9r-*, authorization, cookie, x-api-key, x-goog-api-key.
 * - In enforce mode: applies strict header allowlist (drops all CLI detection headers
 *   like user-agent, x-app, anthropic-beta, originator, openai-intent, x-initiator;
 *   preserves X-9Router-Token-Saver, content-type, accept).
 */
export function sanitizeRestrictedClientHeaders(headersObj, { enforce = false } = {}) {
  if (!headersObj || typeof headersObj !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(headersObj)) {
    const lower = String(k).toLowerCase();
    if (
      lower.startsWith("x-9r-") ||
      lower === "authorization" ||
      lower === "cookie" ||
      lower === "x-api-key" ||
      lower === "x-goog-api-key"
    ) {
      continue;
    }
    if (enforce && !ENFORCE_ALLOWED_CLIENT_HEADERS.has(lower)) {
      continue;
    }
    out[lower] = v;
  }
  return out;
}

/**
 * Wraps a Response to strip Access-Control-Allow-* headers while preserving
 * response.body streaming (zero SSE buffering).
 */
export function stripCorsFromResponse(response) {
  if (!response) return response;
  const headers = new Headers(response.headers);
  for (const key of [...headers.keys()]) {
    if (key.toLowerCase().startsWith("access-control-")) {
      headers.delete(key);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function restrictedErrorResponse(
  status,
  message,
  { type = "invalid_request_error", code = null, allowCors = false, mode = "enforce", closeConnection = false } = {}
) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "x-should-retry": "false",
  };
  if (allowCors || mode !== "enforce") {
    headers["Access-Control-Allow-Origin"] = "*";
  }
  // Group 1 (README §2.2): body unread/undecodable, so the keep-alive stream is unsafe to reuse — close like Layer 1.
  if (closeConnection) {
    headers["Connection"] = "close";
  }
  return new Response(
    JSON.stringify({
      error: {
        message,
        type,
        code: code || String(status),
      },
    }),
    { status, headers }
  );
}

export function auditRestrictedEvent(record, options) {
  return core.writeIngressAuditEvent(record, options);
}

export {
  acquireInflightSlot,
  wrapResponseWithInflightRelease,
  getInflightCount,
  resetInflightCounts,
} from "./inflightLimiter.js";
