"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const APP_NAME = "9router";
const AUDIT_WRITER_SYMBOL = Symbol.for("9router.restrictedIngressAuditWriter");
const CONFIG_WARNINGS_SYMBOL = Symbol.for("9router.restrictedIngressConfigWarnings");
const ENSURED_DIRS_SYMBOL = Symbol.for("9router.restrictedIngressEnsuredDirs");
const DEFAULT_DOMAINS = [".ngrok-free.dev"];
const DEFAULT_MAX_BODY_BYTES = 786432; // 768 KiB
const DEFAULT_LOG_MAX_BODY_BYTES = 4194304; // 4 MiB
const DEFAULT_MAX_EMBED_INPUTS = 64;
const DEFAULT_BODY_READ_TIMEOUT_MS = 30000; // 30s
const MIN_BODY_READ_TIMEOUT_MS = 1000;
const DEFAULT_AUDIT_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB
const DEFAULT_AUDIT_MAX_FILES = 3;

const VALID_MODES = new Set(["off", "log", "enforce"]);

function getEmittedConfigWarnings() {
  if (!globalThis[CONFIG_WARNINGS_SYMBOL]) {
    globalThis[CONFIG_WARNINGS_SYMBOL] = new Set();
  }
  return globalThis[CONFIG_WARNINGS_SYMBOL];
}

function getEnsuredDirs() {
  if (!globalThis[ENSURED_DIRS_SYMBOL]) {
    globalThis[ENSURED_DIRS_SYMBOL] = new Set();
  }
  return globalThis[ENSURED_DIRS_SYMBOL];
}

function ensureDirOnce(dirPath) {
  const cache = getEnsuredDirs();
  if (cache.has(dirPath)) return;
  fs.mkdirSync(dirPath, { recursive: true });
  cache.add(dirPath);
}

function defaultDataDir(env = process.env) {
  if (process.platform === "win32") {
    return path.join(env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), APP_NAME);
  }
  return path.join(os.homedir(), `.${APP_NAME}`);
}

/**
 * Matches src/lib/dataDir.js:14-39 resolution algorithm verbatim.
 */
function resolveDataDir(env = process.env) {
  const configured = env && env.DATA_DIR;
  if (!configured) return defaultDataDir(env);

  if (process.platform === "win32" && /^[\\/](?![\\/])/.test(configured)) {
    console.warn(`[DATA_DIR] '${configured}' is a Unix path on Windows → fallback to default`);
    return defaultDataDir(env);
  }

  try {
    ensureDirOnce(configured);
    return configured;
  } catch (e) {
    if (e && (e.code === "EACCES" || e.code === "EPERM")) {
      console.warn(`[DATA_DIR] '${configured}' not writable → fallback ~/.${APP_NAME}`);
      return defaultDataDir(env);
    }
    throw e;
  }
}

function sanitizeAuditString(val, maxLen) {
  if (val === undefined || val === null) return undefined;
  const cleaned = String(val).replace(/[\r\n\x00-\x1f\x7f]/g, "");
  return maxLen && cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function sanitizeAuditRecord(record) {
  const out = {
    ts: sanitizeAuditString(record.ts || new Date().toISOString(), 64),
  };
  if (record.mode !== undefined) out.mode = sanitizeAuditString(record.mode, 32);
  if (record.action !== undefined) out.action = sanitizeAuditString(record.action, 64);
  if (record.reason !== undefined) out.reason = sanitizeAuditString(record.reason, 128);
  if (record.method !== undefined) out.method = sanitizeAuditString(record.method, 32);
  if (record.pathname !== undefined) out.pathname = sanitizeAuditString(record.pathname, 256);
  if (record.host !== undefined) out.host = sanitizeAuditString(record.host, 255);
  if (typeof record.bytes === "number" && Number.isFinite(record.bytes)) out.bytes = record.bytes;
  if (record.model !== undefined) out.model = sanitizeAuditString(record.model, 128);
  if (record.maskedKey !== undefined) out.maskedKey = sanitizeAuditString(record.maskedKey, 64);
  if (typeof record.status === "number" && Number.isFinite(record.status)) out.status = record.status;
  if (record.message !== undefined) out.message = sanitizeAuditString(record.message, 512);
  if (record.config && typeof record.config === "object" && !Array.isArray(record.config)) {
    const safeConfig = {};
    for (const [k, v] of Object.entries(record.config)) {
      if (typeof v === "string") safeConfig[k] = sanitizeAuditString(v, 256);
      else if (typeof v === "number" || typeof v === "boolean") safeConfig[k] = v;
      else if (Array.isArray(v)) safeConfig[k] = v.map((item) => sanitizeAuditString(item, 255));
    }
    out.config = safeConfig;
  }
  return out;
}

function createAuditWriterSingleton() {
  const bytesByPath = new Map();
  return {
    rotating: false,
    rotateIfNeeded(filePath, maxBytes, maxFiles, forceCheck = false) {
      if (this.rotating) return;
      const tracked = bytesByPath.get(filePath);
      if (!forceCheck && tracked !== undefined && tracked < maxBytes) {
        return;
      }
      let stat;
      try {
        stat = fs.statSync(filePath);
      } catch (e) {
        if (e && e.code === "ENOENT") {
          bytesByPath.set(filePath, 0);
          return;
        }
        return;
      }
      if (!stat) return;
      if (stat.size < maxBytes) {
        bytesByPath.set(filePath, stat.size);
        return;
      }

      this.rotating = true;
      try {
        // Re-check size under lock
        try {
          const latest = fs.statSync(filePath);
          if (!latest || latest.size < maxBytes) {
            if (latest) bytesByPath.set(filePath, latest.size);
            return;
          }
        } catch (e) {
          if (e && e.code === "ENOENT") {
            bytesByPath.set(filePath, 0);
            return;
          }
          return;
        }

        const keepRotations = Math.max(1, maxFiles - 1);
        for (let i = keepRotations; i >= 1; i--) {
          const src = i === 1 ? filePath : `${filePath}.${i - 1}`;
          const dst = `${filePath}.${i}`;
          if (i === keepRotations) {
            try { fs.unlinkSync(dst); } catch {}
          }
          try {
            fs.renameSync(src, dst);
          } catch (e) {
            if (!e || e.code !== "ENOENT") {
              // Ignore concurrent rotation race from another module instance
            }
          }
        }
        bytesByPath.set(filePath, 0);
      } finally {
        this.rotating = false;
      }
    },
    write(record, options = {}) {
      const env = options.env || process.env;
      const maxBytes = options.maxBytes || DEFAULT_AUDIT_MAX_BYTES;
      const maxFiles = options.maxFiles || DEFAULT_AUDIT_MAX_FILES;
      const safe = sanitizeAuditRecord(record);

      let filePath = options.filePath;
      if (!filePath) {
        try {
          const dataDir = resolveDataDir(env);
          filePath = path.join(dataDir, "logs", "ingress-audit.jsonl");
        } catch {
          return safe;
        }
      }

      const dirPath = path.dirname(filePath);
      const line = `${JSON.stringify(safe)}\n`;
      const lineBytes = Buffer.byteLength(line, "utf8");
      const forceStatCheck = options.maxBytes !== undefined || !bytesByPath.has(filePath);
      try {
        ensureDirOnce(dirPath);
        this.rotateIfNeeded(filePath, maxBytes, maxFiles, forceStatCheck);
        try {
          fs.appendFileSync(filePath, line, "utf8");
        } catch (e) {
          if (e && e.code === "ENOENT") {
            // Directory was removed externally after being cached — recreate once and retry
            getEnsuredDirs().delete(dirPath);
            ensureDirOnce(dirPath);
            bytesByPath.set(filePath, 0);
            fs.appendFileSync(filePath, line, "utf8");
          } else {
            throw e;
          }
        }
        bytesByPath.set(filePath, (bytesByPath.get(filePath) || 0) + lineBytes);
      } catch {
        // Best-effort audit persistence — never crash request handling
      }
      return safe;
    },
  };
}

function getAuditWriter() {
  if (!globalThis[AUDIT_WRITER_SYMBOL]) {
    globalThis[AUDIT_WRITER_SYMBOL] = createAuditWriterSingleton();
  }
  return globalThis[AUDIT_WRITER_SYMBOL];
}

function writeIngressAuditEvent(record, options = {}) {
  const writer = getAuditWriter();
  const safe = writer.write(record, options);

  if (options.echoConsole !== false) {
    const tag = safe.action === "shadow"
      ? "[INGRESS][SHADOW]"
      : safe.action === "near_limit"
        ? "[INGRESS][NEAR_LIMIT]"
        : "[INGRESS]";
    const line = `${tag} ${JSON.stringify(safe)}`;
    if (safe.action === "boot_config") {
      console.log(line);
    } else {
      console.warn(line);
    }
  }
  return safe;
}

/**
 * Loads only RESTRICTED_INGRESS_* variables from <DATA_DIR>/.env into env,
 * never overwriting keys already present in env (e.g. Docker --env-file or shell).
 */
function loadRestrictedIngressEnv(env = process.env) {
  let dataDir;
  try {
    dataDir = resolveDataDir(env);
  } catch {
    return { loaded: [], filePath: null };
  }
  const envFile = path.join(dataDir, ".env");
  if (!fs.existsSync(envFile)) {
    return { loaded: [], filePath: envFile };
  }

  let content;
  try {
    content = fs.readFileSync(envFile, "utf8");
  } catch {
    return { loaded: [], filePath: envFile };
  }

  const loaded = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const stripped = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eqIdx = stripped.indexOf("=");
    if (eqIdx <= 0) continue;

    const key = stripped.slice(0, eqIdx).trim();
    if (!key.startsWith("RESTRICTED_INGRESS_")) continue;
    if (Object.prototype.hasOwnProperty.call(env, key) && env[key] !== undefined) continue;

    let val = stripped.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    env[key] = val;
    loaded.push(key);
  }
  return { loaded, filePath: envFile };
}

function normalizeHost(raw) {
  if (typeof raw !== "string") return "";
  let s = raw.trim();
  if (!s) return "";
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    s = s.slice(1, -1).trim();
  }
  if (!s || /[\s\r\n\x00-\x1f\x7f]/.test(s)) return "";
  s = s.toLowerCase();

  if (s.startsWith("[")) {
    const endBracket = s.indexOf("]");
    if (endBracket === -1) return "";
    s = s.slice(1, endBracket);
  } else {
    const firstColon = s.indexOf(":");
    const lastColon = s.lastIndexOf(":");
    if (firstColon !== -1 && firstColon === lastColon) {
      const portPart = s.slice(firstColon + 1);
      // RFC 3986 §3.2.3 & RFC 9110 §7.2: port = *DIGIT (empty port `host:` is valid)
      if (/^\d*$/.test(portPart)) {
        s = s.slice(0, firstColon);
      }
    }
  }

  s = s.replace(/\.+$/, "");
  return s;
}

function parseDomainEntry(raw) {
  let s = String(raw || "").trim().toLowerCase();
  if (!s) return "";
  if (s.startsWith("*.")) {
    s = s.slice(1);
  }
  if (s.startsWith(".")) {
    const hostPart = normalizeHost(s.slice(1));
    return hostPart ? `.${hostPart}` : "";
  }
  return normalizeHost(s);
}

function parsePositiveInt(raw, defaultVal, minVal, envName, warnings) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return defaultVal;
  }
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) {
    warnings.push(`Invalid ${envName}=${JSON.stringify(s)}; falling back to safe default ${defaultVal}`);
    return defaultVal;
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < minVal) {
    warnings.push(`Out-of-range ${envName}=${JSON.stringify(s)} (min ${minVal}); falling back to safe default ${defaultVal}`);
    return defaultVal;
  }
  return n;
}

function parseNonNegativeInt(raw, defaultVal, envName, warnings) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return defaultVal;
  }
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) {
    warnings.push(`Invalid ${envName}=${JSON.stringify(s)}; falling back to ${defaultVal} (disabled)`);
    return defaultVal;
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 0) {
    warnings.push(`Out-of-range ${envName}=${JSON.stringify(s)}; falling back to ${defaultVal} (disabled)`);
    return defaultVal;
  }
  return n;
}

function parseBool(raw, defaultVal) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return defaultVal;
  }
  const s = String(raw).trim().toLowerCase();
  if (defaultVal === true) {
    return !(s === "false" || s === "0" || s === "no" || s === "off");
  }
  return s === "true" || s === "1" || s === "yes" || s === "on";
}

function parseCsvList(raw) {
  if (raw === undefined || raw === null) return [];
  return String(raw)
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
}

function emitConfigWarnings(warnings, mode, env, options) {
  if (!warnings.length || options.silent) return;
  let dataDirKey = "";
  if (options.dedupeWarnings) {
    try {
      dataDirKey = resolveDataDir(env);
    } catch {
      dataDirKey = "";
    }
  }
  const emitted = getEmittedConfigWarnings();
  for (const msg of warnings) {
    const cacheKey = `${dataDirKey}|${msg}`;
    if (options.dedupeWarnings && emitted.has(cacheKey)) continue;
    if (options.dedupeWarnings) emitted.add(cacheKey);
    writeIngressAuditEvent(
      {
        mode,
        action: "config_warning",
        reason: "invalid_config_fail_closed",
        message: msg,
      },
      { env, echoConsole: true }
    );
  }
}

function resetConfigWarningCache() {
  getEmittedConfigWarnings().clear();
}

function getRestrictedIngressConfig(env = process.env, options = {}) {
  const safeEnv = env || {};
  const warnings = [];

  // Mode: default log; invalid non-empty fails closed to enforce
  const rawMode = safeEnv.RESTRICTED_INGRESS_MODE;
  let mode = "log";
  if (rawMode !== undefined && String(rawMode).trim() !== "") {
    const normalizedMode = String(rawMode).trim().toLowerCase();
    if (VALID_MODES.has(normalizedMode)) {
      mode = normalizedMode;
    } else {
      mode = "enforce";
      warnings.push(
        `Invalid RESTRICTED_INGRESS_MODE=${JSON.stringify(String(rawMode))}; failing closed to "enforce"`
      );
    }
  }

  // Domains: default [".ngrok-free.dev"]; empty/whitespace falls back to default with warning
  let domains = [...DEFAULT_DOMAINS];
  if (Object.prototype.hasOwnProperty.call(safeEnv, "RESTRICTED_INGRESS_DOMAINS") && safeEnv.RESTRICTED_INGRESS_DOMAINS !== undefined) {
    const parsed = String(safeEnv.RESTRICTED_INGRESS_DOMAINS)
      .split(",")
      .map(parseDomainEntry)
      .filter(Boolean);
    if (parsed.length > 0) {
      domains = parsed;
    } else {
      warnings.push(
        `Empty/invalid RESTRICTED_INGRESS_DOMAINS=${JSON.stringify(String(safeEnv.RESTRICTED_INGRESS_DOMAINS))}; falling back to ".ngrok-free.dev"`
      );
      domains = [...DEFAULT_DOMAINS];
    }
  }

  const maxBodyBytes = parsePositiveInt(
    safeEnv.RESTRICTED_INGRESS_MAX_BODY_BYTES,
    DEFAULT_MAX_BODY_BYTES,
    1,
    "RESTRICTED_INGRESS_MAX_BODY_BYTES",
    warnings
  );
  const logMaxBodyBytes = parsePositiveInt(
    safeEnv.RESTRICTED_INGRESS_LOG_MAX_BODY_BYTES,
    DEFAULT_LOG_MAX_BODY_BYTES,
    1,
    "RESTRICTED_INGRESS_LOG_MAX_BODY_BYTES",
    warnings
  );
  const maxEmbedInputs = parsePositiveInt(
    safeEnv.RESTRICTED_INGRESS_MAX_EMBED_INPUTS,
    DEFAULT_MAX_EMBED_INPUTS,
    1,
    "RESTRICTED_INGRESS_MAX_EMBED_INPUTS",
    warnings
  );
  const bodyReadTimeoutMs = parsePositiveInt(
    safeEnv.RESTRICTED_INGRESS_BODY_READ_TIMEOUT_MS,
    DEFAULT_BODY_READ_TIMEOUT_MS,
    MIN_BODY_READ_TIMEOUT_MS,
    "RESTRICTED_INGRESS_BODY_READ_TIMEOUT_MS",
    warnings
  );
  const maxInflightPerKey = parseNonNegativeInt(
    safeEnv.RESTRICTED_INGRESS_MAX_INFLIGHT_PER_KEY,
    0,
    "RESTRICTED_INGRESS_MAX_INFLIGHT_PER_KEY",
    warnings
  );

  const requireRestrictedKey = parseBool(safeEnv.RESTRICTED_INGRESS_REQUIRE_RESTRICTED_KEY, true);
  const allowCors = parseBool(safeEnv.RESTRICTED_INGRESS_ALLOW_CORS, false);
  const allowEmbeddings = parseBool(safeEnv.RESTRICTED_INGRESS_ALLOW_EMBEDDINGS, true);
  const token = String(safeEnv.RESTRICTED_INGRESS_TOKEN || "").trim();

  const allowedModels = parseCsvList(safeEnv.RESTRICTED_INGRESS_ALLOWED_MODELS);
  const allowedChatModels = parseCsvList(safeEnv.RESTRICTED_INGRESS_ALLOWED_CHAT_MODELS);
  const allowedEmbeddingModels = parseCsvList(safeEnv.RESTRICTED_INGRESS_ALLOWED_EMBEDDING_MODELS);

  emitConfigWarnings(warnings, mode, safeEnv, options);

  return {
    mode,
    domains,
    maxBodyBytes,
    logMaxBodyBytes,
    maxEmbedInputs,
    bodyReadTimeoutMs,
    maxInflightPerKey,
    requireRestrictedKey,
    allowCors,
    allowEmbeddings,
    token,
    hasToken: token.length > 0,
    allowedModels,
    allowedChatModels,
    allowedEmbeddingModels,
    warnings,
  };
}

function logBootIngressConfig(env = process.env) {
  const cfg = getRestrictedIngressConfig(env, { dedupeWarnings: true });
  writeIngressAuditEvent(
    {
      mode: cfg.mode,
      action: "boot_config",
      reason: "startup",
      config: {
        mode: cfg.mode,
        domains: cfg.domains,
        maxBodyBytes: cfg.maxBodyBytes,
        logMaxBodyBytes: cfg.logMaxBodyBytes,
        maxEmbedInputs: cfg.maxEmbedInputs,
        bodyReadTimeoutMs: cfg.bodyReadTimeoutMs,
        allowEmbeddings: cfg.allowEmbeddings,
        allowCors: cfg.allowCors,
        requireRestrictedKey: cfg.requireRestrictedKey,
        maxInflightPerKey: cfg.maxInflightPerKey,
        hasToken: cfg.hasToken,
      },
    },
    { env, echoConsole: true }
  );
  return cfg;
}

function matchesRestrictedDomain(rawHost, domains = DEFAULT_DOMAINS) {
  const host = normalizeHost(rawHost);
  if (!host) return false;
  for (const entry of domains) {
    if (!entry) continue;
    if (entry.startsWith(".")) {
      if (host.endsWith(entry) && host.length > entry.length) {
        return true;
      }
    } else if (host === entry) {
      return true;
    }
  }
  return false;
}

function splitOutsideQuotes(str, delimiter) {
  const parts = [];
  let current = "";
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && inQuotes) {
      escaped = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (ch === delimiter && !inQuotes) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

function parseForwardedHosts(forwardedHeader) {
  if (!forwardedHeader) return [];
  const rawValues = Array.isArray(forwardedHeader) ? forwardedHeader : [forwardedHeader];
  const hosts = [];
  const seen = new Set();
  const addHost = (candidate) => {
    const cleaned = String(candidate || "").trim();
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      hosts.push(cleaned);
    }
  };
  for (const val of rawValues) {
    if (typeof val !== "string" || !val.trim()) continue;
    for (const element of splitOutsideQuotes(val, ",")) {
      for (const param of splitOutsideQuotes(element, ";")) {
        const eqIdx = param.indexOf("=");
        if (eqIdx === -1) continue;
        const key = param.slice(0, eqIdx).trim().toLowerCase();
        if (key !== "host") continue;
        let rawHost = param.slice(eqIdx + 1).trim();
        if (rawHost.startsWith('"') && rawHost.endsWith('"') && rawHost.length >= 2) {
          rawHost = rawHost.slice(1, -1).replace(/\\(.)/g, "$1");
        }
        addHost(rawHost);
      }
    }
    // Fail-closed union scan: defeats quote-smuggling where an unclosed client quote
    // (e.g. `Forwarded: for="junk` or `Forwarded: host="x`) swallows a proxy-appended `, host=...`.
    // Advancing `lastIndex = m.index + 1` ensures a swallowed quoted match never skips subsequent `host=` params.
    const fallbackRe = /(?:^|[;,\s])host\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^\s;,"]+))/gi;
    let m;
    while ((m = fallbackRe.exec(val)) !== null) {
      const extracted = m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : m[2];
      addHost(extracted);
      fallbackRe.lastIndex = m.index + 1;
    }
  }
  return hosts;
}

function extractRawHeaderValues(rawHeaders, lowerName) {
  const values = [];
  if (!Array.isArray(rawHeaders)) return values;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (String(rawHeaders[i] || "").toLowerCase() === lowerName) {
      values.push(String(rawHeaders[i + 1] ?? ""));
    }
  }
  return values;
}

function getHeaderValues(headers, rawHeaders, lowerName) {
  if (Array.isArray(rawHeaders) && rawHeaders.length > 0) {
    const raw = extractRawHeaderValues(rawHeaders, lowerName);
    if (raw.length > 0) return raw;
  }
  if (!headers) return [];
  if (typeof headers.get === "function") {
    const v = headers.get(lowerName);
    return v !== null && v !== undefined ? [String(v)] : [];
  }
  const v = headers[lowerName];
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v.map(String) : [String(v)];
}

function splitCommaHeaderValues(values) {
  const out = [];
  for (const val of values) {
    for (const part of String(val || "").split(",")) {
      const trimmed = part.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

/**
 * Extracts all host candidates across Host (all rawHeaders entries),
 * X-Forwarded-Host, optional trusted x-9r-forwarded-host, and RFC 7239 Forwarded.
 */
function extractHostCandidates({ headers, rawHeaders, includeTrustedX9r = false } = {}) {
  const hostValues = getHeaderValues(headers, rawHeaders, "host");
  const xfhValues = splitCommaHeaderValues(getHeaderValues(headers, rawHeaders, "x-forwarded-host"));
  const forwardedHosts = parseForwardedHosts(getHeaderValues(headers, rawHeaders, "forwarded"));
  const trustedX9rHosts = includeTrustedX9r
    ? splitCommaHeaderValues(getHeaderValues(headers, rawHeaders, "x-9r-forwarded-host"))
    : [];

  const allForwardedHosts = [...xfhValues, ...forwardedHosts, ...trustedX9rHosts];
  const allCandidates = [...hostValues, ...allForwardedHosts];

  return {
    hostValues,
    hasDuplicateHost: hostValues.length > 1,
    xfhValues,
    forwardedHosts,
    trustedX9rHosts,
    allForwardedHosts,
    allCandidates,
  };
}

function verifyIngressToken(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string") return false;
  const p = provided.trim();
  const e = expected.trim();
  if (!p || !e) return false;
  const h1 = crypto.createHash("sha256").update(p, "utf8").digest();
  const h2 = crypto.createHash("sha256").update(e, "utf8").digest();
  return crypto.timingSafeEqual(h1, h2);
}

function isAllowedRestrictedRoute(method, rawPathname, config = {}) {
  const m = String(method || "").toUpperCase();
  const p = String(rawPathname || "");
  const allowEmbeddings = config.allowEmbeddings !== false;
  const allowCors = config.allowCors === true;

  const isAllowedPath =
    p === "/v1/chat/completions" ||
    (allowEmbeddings && p === "/v1/embeddings");

  if (!isAllowedPath) return false;
  if (m === "POST") return true;
  if (m === "OPTIONS" && allowCors) return true;
  return false;
}

function isApiLikePathname(rawPathname) {
  const raw = String(rawPathname || "");
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  const normalized = decoded.replace(/^\/+/, "/").toLowerCase();
  return (
    normalized === "/v1" ||
    normalized.startsWith("/v1/") ||
    normalized.startsWith("/v1beta") ||
    normalized === "/api" ||
    normalized.startsWith("/api/") ||
    normalized === "/responses" ||
    normalized.startsWith("/responses/") ||
    normalized === "/codex" ||
    normalized.startsWith("/codex/") ||
    normalized === "/systemone" ||
    normalized.startsWith("/systemone/") ||
    normalized.startsWith("/openai/") ||
    normalized.startsWith("/anthropic/") ||
    normalized.startsWith("/gemini/")
  );
}

function maskKeyForAudit(key) {
  if (!key || typeof key !== "string") return undefined;
  const s = key.trim();
  if (!s) return undefined;
  if (s.length <= 10) return "***";
  return `${s.slice(0, 6)}...${s.slice(-4)}`;
}

// ---------------------------------------------------------------------------
// Layer 1: HTTP server side. custom-server.js only calls wrapIngressHandler()
// and interceptIngressUpgrades(), so upstream changes to it merge cleanly.
// ---------------------------------------------------------------------------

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
  setHeaderSynced(req, "x-9r-peer-token", process.env.NINEROUTER_PEER_TOKEN);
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

/**
 * Request handler to give http.createServer: derives the client IP from the TCP
 * socket, strips spoofable headers, and enforces the Layer 1 gates before Next.js.
 */
function wrapIngressHandler(handler) {
  return (req, res) => {
    const config = getRestrictedIngressConfig(process.env, { dedupeWarnings: true });
    const state = classifyRestrictedIngressAtLayer1(req, config);

    // Fast path: non-restricted traffic (localhost, 127.0.0.1, ::1, local proxies) is 100% untouched
    if (!state.isRestricted || config.mode === "off") {
      return handler(req, res);
    }

    return handleRestrictedHttpRequest(req, res, handler, config, state);
  };
}

/** Applies the same gates to Upgrade / WebSocket / h2c on `server`. */
function interceptIngressUpgrades(server, wrapped) {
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
}

module.exports = {
  AUDIT_WRITER_SYMBOL,
  DEFAULT_DOMAINS,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_LOG_MAX_BODY_BYTES,
  DEFAULT_MAX_EMBED_INPUTS,
  DEFAULT_BODY_READ_TIMEOUT_MS,
  MIN_BODY_READ_TIMEOUT_MS,
  DEFAULT_AUDIT_MAX_BYTES,
  DEFAULT_AUDIT_MAX_FILES,
  resolveDataDir,
  loadRestrictedIngressEnv,
  getRestrictedIngressConfig,
  logBootIngressConfig,
  resetConfigWarningCache,
  normalizeHost,
  matchesRestrictedDomain,
  parseForwardedHosts,
  extractRawHeaderValues,
  extractHostCandidates,
  verifyIngressToken,
  isAllowedRestrictedRoute,
  isApiLikePathname,
  sanitizeAuditString,
  sanitizeAuditRecord,
  getAuditWriter,
  writeIngressAuditEvent,
  maskKeyForAudit,
  INGRESS_STATE,
  H2C_REPLAYED,
  classifyRestrictedIngressAtLayer1,
  stripCorsHeaders,
  createReplayedIncomingMessage,
  wrapIngressHandler,
  interceptIngressUpgrades,
};
