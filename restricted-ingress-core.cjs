"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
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
};
