const http = require("http");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { pathToFileURL } = require("url");
const {
  loadRestrictedIngressEnv,
  getRestrictedIngressConfig,
  logBootIngressConfig,
  normalizeHost,
  matchesRestrictedDomain,
  extractRawHeaderValues,
  extractHostCandidates,
  verifyIngressToken,
  isAllowedRestrictedRoute,
  isApiLikePathname,
  writeIngressAuditEvent,
} = require("./restricted-ingress-core.cjs");

// Load RESTRICTED_INGRESS_* from <DATA_DIR>/.env on every server child boot
// without overwriting env already provided by Docker --env-file or shell.
loadRestrictedIngressEnv(process.env);

const origCreate = http.createServer.bind(http);

// Per-process secret proving x-9r-real-ip was stamped below rather than sent by the client.
// A bare `next start` / `next dev` never loads this file, so it cannot produce a matching
// header even though the env var is inherited by child processes. Named like x-9r-cli-token
// so the request-detail header sanitizer redacts it too.
const PEER_TOKEN = crypto.randomBytes(24).toString("hex");
process.env.NINEROUTER_PEER_TOKEN = PEER_TOKEN;

const INGRESS_STATE = Symbol.for("9router.layer1IngressState");
const H2C_REPLAYED = Symbol.for("9router.h2cReplayed");
const DEFAULT_MAX_H2C_BODY_BYTES = 16 * 1024 * 1024; // 16 MiB global cap for non-restricted h2c

const STRIP_INBOUND_HEADERS = new Set([
  "x-forwarded-for",
  "x-9r-forwarded-host",
  "x-9r-restricted-ingress",
  "x-9r-real-ip",
  "x-9r-via-proxy",
  "x-9r-peer-token",
  "x-9r-ingress-token",
]);

let backgroundRefreshStarted = false;

function startBackgroundTokenRefreshFromCustomServer() {
  if (backgroundRefreshStarted) return;
  backgroundRefreshStarted = true;
  // Prefer source path (repo / standalone that still has src). Fail-open if missing
  // — initializeApp also starts the same scheduler when the Next app boots.
  const modPath = path.join(__dirname, "src", "sse", "services", "backgroundTokenRefresh.js");
  import(pathToFileURL(modPath).href)
    .then((m) => {
      try {
        m.startBackgroundTokenRefresh();
      } catch (e) {
        console.error("[BackgroundTokenRefresh] start failed:", e && e.message ? e.message : e);
      }
      const stop = () => {
        try {
          m.stopBackgroundTokenRefresh();
        } catch {
          /* ignore */
        }
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    })
    .catch((e) => {
      // Expected in published CLI standalone (src/ not on disk). App bootstrap covers it.
      if (process.env.DEBUG_BACKGROUND_TOKEN_REFRESH) {
        console.error("[BackgroundTokenRefresh] import failed:", e && e.message ? e.message : e);
      }
    });
}

function extractRawPathname(url) {
  const s = typeof url === "string" && url.length > 0 ? url : "/";
  const qIdx = s.indexOf("?");
  return qIdx === -1 ? s : s.slice(0, qIdx);
}

function stripHeadersSynced(req, headerNamesSet) {
  for (const name of headerNamesSet) {
    delete req.headers[name];
  }
  if (Array.isArray(req.rawHeaders)) {
    const filtered = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const k = req.rawHeaders[i];
      const v = req.rawHeaders[i + 1];
      if (!headerNamesSet.has(String(k || "").toLowerCase())) {
        filtered.push(k, v);
      }
    }
    req.rawHeaders = filtered;
  }
}

function setHeaderSynced(req, lowerName, value) {
  const strVal = String(value);
  req.headers[lowerName] = strVal;
  if (Array.isArray(req.rawHeaders)) {
    const next = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (String(req.rawHeaders[i] || "").toLowerCase() !== lowerName) {
        next.push(req.rawHeaders[i], req.rawHeaders[i + 1]);
      }
    }
    next.push(lowerName, strVal);
    req.rawHeaders = next;
  }
}

/**
 * Single-pass Layer 1 classification & header hygiene.
 * Runs ONCE per connection request (HTTP, upgrade, h2c); replayed h2c requests
 * reuse req[INGRESS_STATE] so internal markers and x-9r-real-ip are never lost.
 */
function classifyRestrictedIngressAtLayer1(req, config) {
  if (req && req[INGRESS_STATE]) {
    return req[INGRESS_STATE];
  }

  const cfg = config || getRestrictedIngressConfig(process.env, { dedupeWarnings: true });

  // 1 & 2. Scan ALL Host values from rawHeaders + X-Forwarded-Host + RFC 7239 Forwarded
  const candidates = extractHostCandidates({
    headers: req.headers,
    rawHeaders: req.rawHeaders,
    includeTrustedX9r: false,
  });

  let hostMatched = false;
  let matchedHost = "";
  for (const cand of candidates.allCandidates) {
    if (matchesRestrictedDomain(cand, cfg.domains)) {
      hostMatched = true;
      if (!matchedHost) matchedHost = normalizeHost(cand);
    }
  }
  if (!matchedHost && candidates.hostValues.length > 0) {
    matchedHost = normalizeHost(candidates.hostValues[0]);
  }

  const forwardedHosts = [];
  const seenFwd = new Set();
  for (const h of candidates.allForwardedHosts) {
    const trimmed = String(h || "").trim();
    if (trimmed && !seenFwd.has(trimmed)) {
      seenFwd.add(trimmed);
      forwardedHosts.push(trimmed);
    }
  }

  // 3. Verify optional edge secret header x-9r-ingress-token via SHA-256 timingSafeEqual.
  // Fail-closed: tokenMatched RESTRICTS the request, so ANY matching raw header or
  // comma-separated segment marks it restricted (prevents bypass when an attacker
  // pre-sends junk x-9r-ingress-token before ngrok add-headers).
  let tokenMatched = false;
  if (cfg.token) {
    let tokenValues = [];
    if (Array.isArray(req.rawHeaders) && req.rawHeaders.length > 0) {
      tokenValues = extractRawHeaderValues(req.rawHeaders, "x-9r-ingress-token");
    } else if (req.headers["x-9r-ingress-token"] !== undefined) {
      const v = req.headers["x-9r-ingress-token"];
      tokenValues = Array.isArray(v) ? v.map(String) : [String(v)];
    }
    for (const rawVal of tokenValues) {
      for (const part of String(rawVal || "").split(",")) {
        if (verifyIngressToken(part, cfg.token)) {
          tokenMatched = true;
          break;
        }
      }
      if (tokenMatched) break;
    }
  }

  // 4. Derive peer IP once before stripping x-forwarded-for (preserved across h2c replay)
  const socketIp = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : "";
  const xff = req.headers["x-forwarded-for"];
  const xRealIp = req.headers["x-real-ip"];
  const viaProxy = !!(xff || xRealIp);
  const isLoopbackProxy =
    socketIp === "127.0.0.1" || socketIp === "::1" || socketIp === "::ffff:127.0.0.1";
  const proxyIp = xRealIp || (xff ? String(xff).split(",")[0].trim() : "");
  const ip = isLoopbackProxy && proxyIp ? proxyIp : socketIp;

  // 5. Synchronously strip spoofable internal headers, XFF, and x-9r-ingress-token
  // from BOTH req.headers and req.rawHeaders.
  stripHeadersSynced(req, STRIP_INBOUND_HEADERS);

  // 6. Synchronously stamp trusted internal headers
  setHeaderSynced(req, "x-9r-real-ip", ip);
  setHeaderSynced(req, "x-9r-peer-token", PEER_TOKEN);
  if (viaProxy) {
    setHeaderSynced(req, "x-9r-via-proxy", "1");
  }
  if (forwardedHosts.length > 0) {
    setHeaderSynced(req, "x-9r-forwarded-host", forwardedHosts.join(", "));
  }
  if (tokenMatched) {
    setHeaderSynced(req, "x-9r-restricted-ingress", "1");
  }

  const state = {
    isRestricted: hostMatched || tokenMatched,
    hostMatched,
    tokenMatched,
    hasDuplicateHost: candidates.hasDuplicateHost,
    forwardedHosts,
    matchedHost,
    peerIp: ip,
  };
  req[INGRESS_STATE] = state;
  return state;
}

function stripCorsHeaders(res) {
  if (!res || res.__9rCorsStripped) return;
  res.__9rCorsStripped = true;

  const isCorsHeader = (name) => String(name || "").toLowerCase().startsWith("access-control-");

  const origSetHeader = res.setHeader.bind(res);
  res.setHeader = function (name, value) {
    if (isCorsHeader(name)) return this;
    return origSetHeader(name, value);
  };

  if (typeof res.appendHeader === "function") {
    const origAppendHeader = res.appendHeader.bind(res);
    res.appendHeader = function (name, value) {
      if (isCorsHeader(name)) return this;
      return origAppendHeader(name, value);
    };
  }

  const origWriteHead = res.writeHead.bind(res);
  res.writeHead = function (statusCode, statusMessage, headers) {
    // Strip any previously buffered Access-Control-Allow-* headers
    for (const h of res.getHeaderNames()) {
      if (isCorsHeader(h)) {
        try { res.removeHeader(h); } catch {}
      }
    }
    const cleanHeadersObj = (obj) => {
      if (!obj) return obj;
      if (Array.isArray(obj)) {
        const out = [];
        for (let i = 0; i < obj.length; i += 2) {
          if (!isCorsHeader(obj[i])) out.push(obj[i], obj[i + 1]);
        }
        return out;
      }
      if (typeof obj === "object") {
        const out = {};
        for (const [k, v] of Object.entries(obj)) {
          if (!isCorsHeader(k)) out[k] = v;
        }
        return out;
      }
      return obj;
    };

    if (typeof statusMessage === "string") {
      return origWriteHead(statusCode, statusMessage, cleanHeadersObj(headers));
    }
    return origWriteHead(statusCode, cleanHeadersObj(statusMessage));
  };
}

function closeUpgradeSocket(socket, statusLine) {
  if (!socket || socket.destroyed) return;
  const fallback = setTimeout(() => {
    try { if (!socket.destroyed) socket.destroy(); } catch {}
  }, 150);
  if (typeof fallback.unref === "function") fallback.unref();
  try {
    socket.end(`${statusLine}\r\nConnection: close\r\nX-Should-Retry: false\r\n\r\n`, () => {
      clearTimeout(fallback);
      try { if (!socket.destroyed) socket.destroy(); } catch {}
    });
  } catch {
    clearTimeout(fallback);
    try { socket.destroy(); } catch {}
  }
}

function sendJsonReject(res, req, statusCode, type, message, extraHeaders = {}) {
  if (res.headersSent || res.writableEnded) return;
  const payload = JSON.stringify({
    error: {
      message,
      type,
      code: String(statusCode),
    },
  });
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(payload)),
    "Connection": "close",
    "X-Should-Retry": "false",
    ...extraHeaders,
  };
  res.shouldKeepAlive = false;
  res.writeHead(statusCode, headers);
  res.end(payload);
  // Gracefully ensure abusive clients holding the write side open are closed after flush
  res.once("finish", () => {
    const sock = req && req.socket;
    if (!sock || sock.destroyed) return;
    const t = setTimeout(() => {
      try {
        if (!sock.destroyed) sock.destroy();
      } catch {}
    }, 250);
    if (typeof t.unref === "function") t.unref();
  });
}

function parseStrictContentLength(req) {
  let values = [];
  if (Array.isArray(req.rawHeaders) && req.rawHeaders.length > 0) {
    values = extractRawHeaderValues(req.rawHeaders, "content-length");
  } else if (req.headers["content-length"] !== undefined) {
    const v = req.headers["content-length"];
    values = Array.isArray(v) ? v.map(String) : [String(v)];
  }
  if (values.length === 0) return { present: false, valid: true, value: 0 };

  let parsedValue = null;
  for (const raw of values) {
    const trimmed = String(raw).trim();
    if (!/^\d+$/.test(trimmed)) return { present: true, valid: false, value: NaN };
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n) || n < 0) return { present: true, valid: false, value: NaN };
    if (parsedValue !== null && parsedValue !== n) {
      return { present: true, valid: false, value: NaN };
    }
    parsedValue = n;
  }
  return { present: true, valid: true, value: parsedValue };
}

function createReplayedIncomingMessage(req, res, bodyBuf, state) {
  const replay = new http.IncomingMessage(req.socket);
  // Prevent Node's autoDestroy from emitting 'close' prematurely when body buffer hits EOF.
  if (replay._readableState) {
    replay._readableState.autoDestroy = false;
  }

  const nextHeaders = { ...req.headers };
  delete nextHeaders["transfer-encoding"];
  nextHeaders["content-length"] = String(bodyBuf.length);

  let nextRawHeaders = [];
  if (Array.isArray(req.rawHeaders)) {
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const lower = String(req.rawHeaders[i] || "").toLowerCase();
      if (lower === "transfer-encoding" || lower === "content-length") continue;
      nextRawHeaders.push(req.rawHeaders[i], req.rawHeaders[i + 1]);
    }
  }
  nextRawHeaders.push("content-length", String(bodyBuf.length));

  Object.assign(replay, {
    method: req.method,
    url: req.url,
    httpVersion: req.httpVersion || "1.1",
    httpVersionMajor: req.httpVersionMajor || 1,
    httpVersionMinor: req.httpVersionMinor || 1,
    headers: nextHeaders,
    rawHeaders: nextRawHeaders,
    complete: true,
  });
  replay[INGRESS_STATE] = state;

  // Wire underlying TCP socket disconnect to replay so mid-SSE client disconnects
  // propagate cleanly without triggering prematurely on body EOF.
  const sock = req.socket;
  if (sock) {
    const detachAll = () => {
      sock.off("close", onSocketClose);
      sock.off("error", onSocketError);
      res.off("finish", onResFinish);
    };
    const onSocketClose = () => {
      detachAll();
      if (res.writableFinished) return;
      replay.aborted = true;
      replay.emit("aborted");
      if (!replay.destroyed) replay.destroy();
    };
    const onSocketError = (err) => {
      detachAll();
      if (res.writableFinished) return;
      replay.aborted = true;
      replay.emit("aborted");
      if (!replay.destroyed) replay.destroy(err);
    };
    const onResFinish = () => {
      detachAll();
      // Detach socket before destroying synthetic replay so Node's IncomingMessage._destroy
      // never tears down a live HTTP/1.1 keep-alive TCP socket when the body was unread (e.g. 401/403).
      replay.socket = null;
      if (!replay.destroyed) replay.destroy();
    };
    sock.prependOnceListener("close", onSocketClose);
    sock.prependOnceListener("error", onSocketError);
    res.once("finish", onResFinish);
  }

  if (bodyBuf.length > 0) {
    replay.push(bodyBuf);
  }
  replay.push(null);
  return replay;
}

function bufferBodyWithCapAndTimeout(req, res, { maxBytes, timeoutMs, mode, rawPathname, host, state }, onReady) {
  const chunks = [];
  let totalBytes = 0;
  let settled = false;

  const cleanup = () => {
    clearTimeout(timer);
    req.off("data", onData);
    req.off("end", onEnd);
    req.off("aborted", onAbort);
    req.off("error", onError);
    req.off("close", onClose);
  };

  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    cleanup();
    req.pause();
    writeIngressAuditEvent({
      mode,
      action: "deny",
      reason: "body_read_timeout",
      method: req.method,
      pathname: rawPathname,
      host,
      bytes: totalBytes,
      status: 408,
    });
    sendJsonReject(res, req, 408, "request_timeout", "Request body read timed out");
  }, timeoutMs);
  if (typeof timer.unref === "function") timer.unref();

  const onData = (chunk) => {
    if (settled) return;
    totalBytes += chunk.length;
    if (totalBytes > maxBytes) {
      settled = true;
      cleanup();
      req.pause();
      const reason = mode === "enforce" ? "body_too_large" : "shadow_ram_cap_exceeded";
      writeIngressAuditEvent({
        mode,
        action: "deny",
        reason,
        method: req.method,
        pathname: rawPathname,
        host,
        bytes: totalBytes,
        status: 413,
      });
      sendJsonReject(res, req, 413, "payload_too_large", `Request body exceeds maximum allowed size of ${maxBytes} bytes`);
      return;
    }
    chunks.push(chunk);
  };

  const onEnd = () => {
    if (settled) return;
    settled = true;
    cleanup();
    const buf = totalBytes > 0 ? Buffer.concat(chunks, totalBytes) : Buffer.alloc(0);
    const replay = createReplayedIncomingMessage(req, res, buf, state);
    onReady(replay);
  };

  const onAbort = () => {
    if (settled) return;
    settled = true;
    cleanup();
  };

  const onError = () => {
    if (settled) return;
    settled = true;
    cleanup();
  };

  const onClose = () => {
    if (settled || req.complete) return;
    settled = true;
    cleanup();
  };

  req.on("data", onData);
  req.on("end", onEnd);
  req.on("aborted", onAbort);
  req.on("error", onError);
  req.on("close", onClose);
}

function handleRestrictedHttpRequest(req, res, handler, config, state) {
  const rawPathname = extractRawPathname(req.url);

  // Group 1 transport defense (both log and enforce): duplicate Host header
  if (state.hasDuplicateHost) {
    writeIngressAuditEvent({
      mode: config.mode,
      action: "deny",
      reason: "duplicate_host",
      method: req.method,
      pathname: rawPathname,
      host: state.matchedHost,
      status: 400,
    });
    sendJsonReject(res, req, 400, "invalid_request_error", "Duplicate Host header is not allowed");
    return;
  }

  // Group 1 transport defense (both log and enforce): reject compressed bodies early (415)
  const contentEncoding = String(req.headers["content-encoding"] || "").trim().toLowerCase();
  if (contentEncoding && contentEncoding !== "identity") {
    writeIngressAuditEvent({
      mode: config.mode,
      action: "deny",
      reason: "unsupported_content_encoding",
      method: req.method,
      pathname: rawPathname,
      host: state.matchedHost,
      status: 415,
    });
    sendJsonReject(
      res,
      req,
      415,
      "unsupported_media_type",
      "Compressed request bodies are not supported on restricted ingress"
    );
    return;
  }

  // Strip CORS headers only when enforce && !allowCors
  if (config.mode === "enforce" && !config.allowCors) {
    stripCorsHeaders(res);
  }

  // Early raw-path allowlist in enforce mode (runs before Next.js 308 / .rsc / cloneBodyStream)
  if (config.mode === "enforce" && !isAllowedRestrictedRoute(req.method, rawPathname, config)) {
    const status = isApiLikePathname(rawPathname) ? 403 : 404;
    writeIngressAuditEvent({
      mode: config.mode,
      action: "deny",
      reason: "route_denied",
      method: req.method,
      pathname: rawPathname,
      host: state.matchedHost,
      status,
    });
    sendJsonReject(
      res,
      req,
      status,
      status === 403 ? "forbidden" : "not_found",
      status === 403 ? "Endpoint not allowed on restricted ingress" : "Not found"
    );
    return;
  }

  // Strict Content-Length & body cap check (enforce: maxBodyBytes, log: logMaxBodyBytes RAM ceiling)
  const cl = parseStrictContentLength(req);
  if (!cl.valid) {
    writeIngressAuditEvent({
      mode: config.mode,
      action: "deny",
      reason: "invalid_content_length",
      method: req.method,
      pathname: rawPathname,
      host: state.matchedHost,
      status: 400,
    });
    sendJsonReject(res, req, 400, "invalid_request_error", "Invalid Content-Length header");
    return;
  }

  const cap = config.mode === "enforce" ? config.maxBodyBytes : config.logMaxBodyBytes;
  if (cl.present && cl.value > cap) {
    const reason = config.mode === "enforce" ? "body_too_large" : "shadow_ram_cap_exceeded";
    writeIngressAuditEvent({
      mode: config.mode,
      action: "deny",
      reason,
      method: req.method,
      pathname: rawPathname,
      host: state.matchedHost,
      bytes: cl.value,
      status: 413,
    });
    sendJsonReject(
      res,
      req,
      413,
      "payload_too_large",
      `Request body exceeds maximum allowed size of ${cap} bytes`
    );
    return;
  }

  const methodUpper = String(req.method || "GET").toUpperCase();
  const mayHaveBody =
    methodUpper === "POST" ||
    methodUpper === "PUT" ||
    methodUpper === "PATCH" ||
    cl.present ||
    req.headers["transfer-encoding"] !== undefined;

  if (mayHaveBody && !req[H2C_REPLAYED]) {
    bufferBodyWithCapAndTimeout(
      req,
      res,
      {
        maxBytes: cap,
        timeoutMs: config.bodyReadTimeoutMs,
        mode: config.mode,
        rawPathname,
        host: state.matchedHost,
        state,
      },
      (replay) => handler(replay, res)
    );
    return;
  }

  return handler(req, res);
}

function handleH2cDowngrade(req, socket, head, wrapped, config, state, rawPathname) {
  const cl = parseStrictContentLength(req);
  if (!cl.valid) {
    socket.destroy();
    return true;
  }
  // Reject Transfer-Encoding on h2c without Content-Length instead of replaying an empty body.
  if (!cl.present && req.headers["transfer-encoding"] !== undefined) {
    closeUpgradeSocket(socket, "HTTP/1.1 411 Length Required");
    return true;
  }
  const contentLength = cl.present ? cl.value : 0;
  const maxH2cBytes =
    state.isRestricted && config.mode === "log"
      ? config.logMaxBodyBytes
      : DEFAULT_MAX_H2C_BODY_BYTES;

  if (!Number.isSafeInteger(contentLength) || contentLength < 0 || contentLength > maxH2cBytes) {
    if (state.isRestricted) {
      writeIngressAuditEvent({
        mode: config.mode,
        action: "deny",
        reason: "h2c_body_too_large",
        method: req.method,
        pathname: rawPathname,
        host: state.matchedHost,
        bytes: contentLength,
        status: 413,
      });
    }
    closeUpgradeSocket(socket, "HTTP/1.1 413 Payload Too Large");
    return true;
  }

  // Strip upgrade & http2-settings synchronously from both headers and rawHeaders
  stripHeadersSynced(req, new Set(["upgrade", "http2-settings"]));
  setHeaderSynced(req, "connection", "close");

  const chunks = [];
  let received = 0;
  if (head && head.length > 0) {
    chunks.push(head);
    received += head.length;
  }
  // Node 22+ llhttp may buffer the HTTP/1.1 body into `req` before emitting "upgrade".
  if (typeof req.read === "function") {
    let buffered;
    while ((buffered = req.read()) !== null) {
      chunks.push(buffered);
      received += buffered.length;
    }
  }
  let settled = false;
  let timer = null;

  const cleanupH2c = () => {
    if (timer) clearTimeout(timer);
    req.off("data", onReqData);
    socket.off("data", onSocketData);
    socket.off("close", onSocketEnd);
    socket.off("error", onSocketEnd);
  };

  const serve = () => {
    if (settled) return;
    settled = true;
    cleanupH2c();

    // Replay the upgraded request through the existing HTTP/1.1 handler.
    const replay = new http.IncomingMessage(socket);
    if (replay._readableState) replay._readableState.autoDestroy = false;
    Object.assign(replay, {
      method: req.method,
      url: req.url,
      httpVersion: req.httpVersion || "1.1",
      httpVersionMajor: req.httpVersionMajor || 1,
      httpVersionMinor: req.httpVersionMinor || 1,
      headers: { ...req.headers },
      rawHeaders: Array.isArray(req.rawHeaders) ? [...req.rawHeaders] : [],
      complete: true,
    });
    replay[INGRESS_STATE] = state;
    replay[H2C_REPLAYED] = true;

    if (received > 0 && contentLength > 0) {
      replay.push(Buffer.concat(chunks, received).subarray(0, contentLength));
    }
    replay.push(null);

    const res = new http.ServerResponse(replay);
    res.shouldKeepAlive = false;
    res.assignSocket(socket);
    res.once("finish", () => socket.end());
    Promise.resolve()
      .then(() => wrapped(replay, res))
      .catch((error) => {
        console.error("Failed to downgrade h2c request", error);
        socket.destroy();
      });
  };

  const onSocketEnd = () => {
    if (settled) return;
    settled = true;
    cleanupH2c();
  };

  function readBody(chunk) {
    if (settled) return;
    chunks.push(chunk);
    received += chunk.length;
    if (received < contentLength) return;
    serve();
  }

  // Lock onto whichever source (req on Node 22+ llhttp, or raw socket on older Node)
  // delivers trailing bytes first so chunks are never double-counted.
  function onReqData(chunk) {
    socket.off("data", onSocketData);
    readBody(chunk);
  }
  function onSocketData(chunk) {
    req.off("data", onReqData);
    readBody(chunk);
  }

  if (received >= contentLength) {
    serve();
  } else {
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupH2c();
      if (state.isRestricted) {
        writeIngressAuditEvent({
          mode: config.mode,
          action: "deny",
          reason: "h2c_body_read_timeout",
          method: req.method,
          pathname: rawPathname,
          host: state.matchedHost,
          bytes: received,
          status: 408,
        });
      }
      closeUpgradeSocket(socket, "HTTP/1.1 408 Request Timeout");
    }, config.bodyReadTimeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    req.on("data", onReqData);
    socket.on("data", onSocketData);
    socket.once("close", onSocketEnd);
    socket.once("error", onSocketEnd);
    req.resume();
    socket.resume();
  }
  return true;
}

// Wrap Next standalone HTTP server: derive client IP from the TCP socket
// (unspoofable), strip client-supplied forwarding/internal headers, and enforce
// Layer 1 restricted-ingress gates before Next.js handles the request.
http.createServer = (...args) => {
  const handler = args.find((a) => typeof a === "function");
  const rest = args.filter((a) => typeof a !== "function");
  if (!handler) return origCreate(...args);

  const wrapped = (req, res) => {
    const config = getRestrictedIngressConfig(process.env, { dedupeWarnings: true });
    const state = classifyRestrictedIngressAtLayer1(req, config);

    // Fast path: non-restricted traffic (localhost, 127.0.0.1, ::1, local proxies) is 100% untouched
    if (!state.isRestricted || config.mode === "off") {
      return handler(req, res);
    }

    return handleRestrictedHttpRequest(req, res, handler, config, state);
  };

  const server = origCreate(...rest, wrapped);
  server.once("listening", () => {
    startBackgroundTokenRefreshFromCustomServer();
  });

  // Ensure Node's HTTP parser always emits "upgrade" so our interceptor below runs
  // for h2c and restricted-ingress Upgrade blocking even when no downstream listener
  // (e.g. Next production without HMR) has attached yet.
  server.on("upgrade", (_req, socket) => {
    if (server.listenerCount("upgrade") <= 1 && socket && !socket.destroyed) {
      socket.destroy();
    }
  });

  const origEmit = server.emit;
  // Handle Upgrade / WebSocket / h2c with Layer 1 classification & limits.
  server.emit = function (event, ...eventArgs) {
    if (event !== "upgrade") {
      return origEmit.call(this, event, ...eventArgs);
    }

    const [req, socket, head] = eventArgs;
    const config = getRestrictedIngressConfig(process.env, { dedupeWarnings: true });
    const state = classifyRestrictedIngressAtLayer1(req, config);
    const rawPathname = extractRawPathname(req.url);

    // Duplicate Host on restricted upgrade: close in log/enforce; bypass in off
    if (state.isRestricted && state.hasDuplicateHost && config.mode !== "off") {
      writeIngressAuditEvent({
        mode: config.mode,
        action: "deny",
        reason: "duplicate_host_upgrade",
        method: req.method,
        pathname: rawPathname,
        host: state.matchedHost,
        status: 400,
      });
      closeUpgradeSocket(socket, "HTTP/1.1 400 Bad Request");
      return true;
    }

    if (state.isRestricted && config.mode === "enforce") {
      writeIngressAuditEvent({
        mode: config.mode,
        action: "deny",
        reason: "upgrade_denied",
        method: req.method,
        pathname: rawPathname,
        host: state.matchedHost,
        status: 403,
      });
      closeUpgradeSocket(socket, "HTTP/1.1 403 Forbidden");
      return true;
    }

    if (state.isRestricted && config.mode === "log") {
      writeIngressAuditEvent({
        mode: config.mode,
        action: "shadow",
        reason: "upgrade_denied",
        method: req.method,
        pathname: rawPathname,
        host: state.matchedHost,
      });
    }

    // JBR 25 sends h2c upgrades that the HTTP/1.1 server would otherwise close.
    if (String(req.headers.upgrade || "").toLowerCase() !== "h2c") {
      return origEmit.call(this, event, ...eventArgs);
    }

    return handleH2cDowngrade(req, socket, head, wrapped, config, state, rawPathname);
  };

  return server;
};

module.exports = {
  INGRESS_STATE,
  H2C_REPLAYED,
  classifyRestrictedIngressAtLayer1,
  stripCorsHeaders,
  createReplayedIncomingMessage,
};

if (require.main === module) {
  logBootIngressConfig(process.env);
  const standalone = path.join(__dirname, "server.js");
  if (fs.existsSync(standalone)) {
    require(standalone);
  } else {
    // Repo checkout has no standalone build next to us. `next start` builds its HTTP
    // server in-process, so the wrapper above still sanitizes every request.
    const nextBin = require.resolve("next/dist/bin/next");
    process.argv = [process.argv[0], nextBin, "start", ...process.argv.slice(2)];
    require(nextBin);
  }
}
