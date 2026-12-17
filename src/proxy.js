import { NextResponse } from "next/server";
import { proxy as dashboardProxy, isAuthenticated } from "./dashboardGuard";
import {
  sessionFromRequest,
  isAccountProxyPath,
  isMimoTakeoverPath,
  takeoverUpstreamPath,
  proxyAccountRequest,
  runTakeover,
  attachSessionCookie,
  originOf,
} from "./lib/mimoLoginSession";
import { hasTrustedPeerHeaders } from "@/lib/auth/trustedPeer";
import { getApiKeyByKey } from "@/lib/db/repos/apiKeysRepo.js";
import { isKeyExpired } from "@/shared/utils/keyLimits.js";
import {
  getRestrictedIngressConfig,
  matchesRestrictedIngress,
  getRequestHostForAudit,
  extractRestrictedApiKey,
  isAllowedRestrictedRoute,
  isApiLikePathname,
  restrictedErrorResponse,
  auditRestrictedEvent,
  maskKeyForAudit,
} from "@/lib/security/restrictedIngress/index.js";

let warnedBareNextToken = false;

export function __resetProxyTestState() {
  warnedBareNextToken = false;
}

function isStaticFastPath(pathname) {
  return (
    pathname.startsWith("/_next/static") ||
    pathname.startsWith("/_next/image") ||
    pathname === "/favicon.ico"
  );
}

function resolveCorsAllowOrigin(request) {
  const origin = request.headers.get("origin");
  if (origin) {
    try {
      const u = new URL(origin);
      if (u.protocol === "http:" || u.protocol === "https:") {
        return u.origin;
      }
    } catch {
      // Fall through to wildcard
    }
  }
  return "*";
}

function extractRawPathname(request) {
  try {
    return new URL(request.url).pathname;
  } catch {
    return request.nextUrl?.pathname || "/";
  }
}

function applyStrippedForwardHeaders(response, strippedHeaders) {
  if (!strippedHeaders || !response) return response;
  if (response.headers?.get("x-middleware-next") === "1") {
    const nextRes = NextResponse.next({ request: { headers: strippedHeaders } });
    // Preserve Set-Cookie and any non-internal response headers from the original response
    const setCookies = response.headers.getSetCookie?.() || [];
    for (const c of setCookies) {
      nextRes.headers.append("Set-Cookie", c);
    }
    for (const [k, v] of response.headers.entries()) {
      const lower = k.toLowerCase();
      if (lower === "set-cookie" || lower.startsWith("x-middleware-")) continue;
      nextRes.headers.set(k, v);
    }
    return nextRes;
  }
  return response;
}

export default async function proxy(request) {
  const config = getRestrictedIngressConfig(process.env, { dedupeWarnings: true });
  const trustedPeer = hasTrustedPeerHeaders(request);
  let strippedHeaders = null;

  if (!trustedPeer) {
    if (config.hasToken && !warnedBareNextToken) {
      warnedBareNextToken = true;
      auditRestrictedEvent({
        mode: config.mode,
        action: "config_warning",
        reason: "bare_next_token_unsupported",
        message:
          "RESTRICTED_INGRESS_TOKEN is configured, but trusted peer headers from custom-server.js are absent. " +
          "Token-only restricted ingress recognition requires running via custom-server.js.",
      });
    }
    if (request.headers.has("x-9r-ingress-token")) {
      strippedHeaders = new Headers(request.headers);
      strippedHeaders.delete("x-9r-ingress-token");
    }
  }

  const nextPass = () =>
    strippedHeaders
      ? NextResponse.next({ request: { headers: strippedHeaders } })
      : NextResponse.next();

  const { pathname } = request.nextUrl;
  const restricted = matchesRestrictedIngress(request, config);

  // Fast-path for non-restricted static assets (zero overhead for localhost)
  if (!restricted) {
    if (isStaticFastPath(pathname)) {
      return nextPass();
    }
  } else {
    const rawPathname = extractRawPathname(request);
    const hostForAudit = getRequestHostForAudit(request, config);

    if (config.mode === "enforce") {
      // 1. Strict raw-path & method allowlist
      if (!isAllowedRestrictedRoute(request.method, rawPathname, config)) {
        const status = isApiLikePathname(rawPathname) ? 403 : 404;
        auditRestrictedEvent({
          mode: "enforce",
          action: "deny",
          reason: "route_denied",
          method: request.method,
          pathname: rawPathname,
          host: hostForAudit,
          status,
        });
        return restrictedErrorResponse(
          status,
          status === 403 ? "Endpoint not allowed on restricted ingress" : "Not found",
          {
            type: status === 403 ? "forbidden" : "not_found",
            allowCors: config.allowCors,
            mode: "enforce",
          }
        );
      }

      // 2. OPTIONS preflight when ALLOW_CORS=true
      if (request.method === "OPTIONS") {
        const allowOrigin = resolveCorsAllowOrigin(request);
        return new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": allowOrigin,
            "Access-Control-Allow-Methods": "POST, OPTIONS",
            "Access-Control-Allow-Headers": "Authorization, Content-Type, X-API-Key, X-9Router-Token-Saver",
            "Vary": "Origin",
          },
        });
      }

      // 3. Strict API key check via getApiKeyByKey (preserves 401 key_expired vs 401 Invalid API key)
      const apiKey = extractRestrictedApiKey(request);
      const record = apiKey ? await getApiKeyByKey(apiKey) : null;
      if (!record || !record.isActive) {
        auditRestrictedEvent({
          mode: "enforce",
          action: "deny",
          reason: "auth_failed",
          method: request.method,
          pathname: rawPathname,
          host: hostForAudit,
          maskedKey: maskKeyForAudit(apiKey),
          status: 401,
        });
        return restrictedErrorResponse(401, "Invalid API key", {
          type: "authentication_error",
          code: "invalid_api_key",
          allowCors: config.allowCors,
          mode: "enforce",
        });
      }
      if (isKeyExpired(record)) {
        auditRestrictedEvent({
          mode: "enforce",
          action: "deny",
          reason: "key_expired",
          method: request.method,
          pathname: rawPathname,
          host: hostForAudit,
          maskedKey: maskKeyForAudit(apiKey),
          status: 401,
        });
        return restrictedErrorResponse(
          401,
          `API key "${record.name || record.id}" expired at ${record.expiresAt}.`,
          {
            type: "authentication_error",
            code: "key_expired",
            allowCors: config.allowCors,
            mode: "enforce",
          }
        );
      }

      // 4. Valid restricted request -> pass straight to route handler
      return nextPass();
    }

    if (config.mode === "log") {
      // Shadow telemetry ONLY — NEVER short-circuit; always fall through to mimo-login / dashboardProxy
      if (!isAllowedRestrictedRoute(request.method, rawPathname, config)) {
        auditRestrictedEvent({
          mode: "log",
          action: "shadow",
          reason: "route_denied",
          method: request.method,
          pathname: rawPathname,
          host: hostForAudit,
        });
      } else if (request.method !== "OPTIONS") {
        const apiKey = extractRestrictedApiKey(request);
        const record = apiKey ? await getApiKeyByKey(apiKey) : null;
        if (!record || !record.isActive || isKeyExpired(record)) {
          auditRestrictedEvent({
            mode: "log",
            action: "shadow",
            reason: "auth_failed",
            method: request.method,
            pathname: rawPathname,
            host: hostForAudit,
            maskedKey: maskKeyForAudit(apiKey),
          });
        }
      }
      // Fall through below to baseline mimo-login / dashboardProxy!
    }
  }

  // Xiaomi account session-login proxy (src/lib/mimoLoginSession.js).
  // Session state (region + accumulated cookie jar) travels in the httpOnly
  // 9r_mimo_login cookie — route handlers and this proxy run in separate
  // bundles, so module-level maps are NOT shared. The cookie is only set by
  // the auth-gated login/start route, and the branch below ALSO requires a
  // valid dashboard session: a forged 9r_mimo_login cookie (client-controlled
  // header, unsigned payload) must never turn the app into an unauthenticated
  // forwarder. No URL-carried session — it would leak the jar via history/logs/Referer.
  const cookies = request.headers.get("cookie") || "";
  const hasSessionCookie = cookies.includes("9r_mimo_login=");
  if (hasSessionCookie && !(await isAuthenticated(request))) {
    // Forged or stale session cookie without dashboard auth — drop it early.
    const res = applyStrippedForwardHeaders(await dashboardProxy(request), strippedHeaders);
    const headers = new Headers(res.headers);
    headers.append("Set-Cookie", "9r_mimo_login=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
  if (!hasSessionCookie && /^\/(fe\/|pass)/.test(pathname) && !pathname.startsWith("/_next")) {
    // Anomaly: a login-flow XHR arrived without the session — the classic
    // cause of silent SPA "Something went wrong" 404s. Narrow to login paths
    // so unrelated unknown routes don't spam this.
    console.log(`${new Date().toISOString().slice(11,23)} [mimo-login] no-session ${pathname} (hasMimoCookie: false)`);
  }
  if (hasSessionCookie) {
    const sess = sessionFromRequest(request);
    if (sess) {
      const origin = originOf(request);
      try {
        if (isMimoTakeoverPath(pathname)) {
          const upstreamUrl = `${sess.upstreamBase}${takeoverUpstreamPath(pathname)}${request.nextUrl.search || ""}`;
          return attachSessionCookie(await runTakeover(sess, upstreamUrl, origin), sess);
        }
        if (isAccountProxyPath(pathname)) {
          return attachSessionCookie(await proxyAccountRequest(sess, request, origin), sess);
        }
      } catch (e) {
        console.log(`${new Date().toISOString().slice(11,23)} [mimo-login] proxy error:`, e?.message || e);
        return new Response("mimo login proxy error", { status: 502 });
      }
    } else {
      // Anomaly (should not happen in a healthy flow): cookie present but unparseable.
      console.log(`${new Date().toISOString().slice(11,23)} [mimo-login] session cookie undecodable — falling through (${pathname})`);
    }
  }

  // Cookie present but expired/invalid — clear it on the way past.
  if (hasSessionCookie) {
    const res = applyStrippedForwardHeaders(await dashboardProxy(request), strippedHeaders);
    const headers = new Headers(res.headers);
    headers.append("Set-Cookie", "9r_mimo_login=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }

  return applyStrippedForwardHeaders(await dashboardProxy(request), strippedHeaders);
}

export const config = {
  matcher: ["/:path*"],
};
