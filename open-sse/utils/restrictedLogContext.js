import { AsyncLocalStorage } from "node:async_hooks";

const ALS_SYMBOL = Symbol.for("9router.restrictedLogContextALS");

function getAls() {
  if (!globalThis[ALS_SYMBOL]) {
    globalThis[ALS_SYMBOL] = new AsyncLocalStorage();
  }
  return globalThis[ALS_SYMBOL];
}

const NO_INGRESS = Object.freeze({
  restricted: false, // came through a restricted domain, whatever the mode
  enforce: false, // restricted, and RESTRICTED_INGRESS_MODE=enforce
  skipRemoteImagePrefetch: false,
  clientSignal: null,
  usageCommitter: null,
  requestId: null,
  onPersistError: null,
  trackPersistPromise: null,
  // withIngress()/authorizeIngress() add what only the handlers need: endpoint, config, apiKey, keyAccess, …
});

/**
 * Ingress state of the request being served (all off outside of one). Handlers and the
 * engine read it here instead of taking parameters, so upstream's signatures stay as they are.
 * Read it while setting up a stream, not inside its callbacks: those may run outside the context.
 */
export function getIngressContext() {
  return getAls().getStore() || NO_INGRESS;
}

/** Runs `fn(context)` with `patch` applied on top of the current ingress state. */
export function runWithIngressContext(patch, fn) {
  const store = { ...getIngressContext(), ...patch };
  return getAls().run(store, fn, store);
}

/**
 * Ingress state for a combo or fusion. The outermost one opens the request's usage committer,
 * so usage waits until a candidate is accepted; a nested one reuses its candidate's.
 */
export function openComboIngress() {
  const ctx = getIngressContext();
  if (ctx.createUsageCommitter && !ctx.usageCommitter) ctx.usageCommitter = ctx.createUsageCommitter();
  return ctx;
}

/**
 * Runs `fn` inside a restricted-ingress AsyncLocalStorage context so concurrent
 * local requests in the same Node process remain 100% unaffected.
 */
export function runWithRestrictedLogContext(fn, meta = { restricted: true }) {
  const store = { ...NO_INGRESS, restricted: true, ...(meta && typeof meta === "object" ? meta : {}) };
  return getAls().run(store, fn);
}

/** Client headers the engine may see: on restricted ingress, without credentials and x-9r-* internals. */
export function stripIngressHeaders(headers) {
  if (!isInRestrictedLogContext()) return headers;
  return Object.fromEntries(Object.entries(headers || {}).filter(([k]) => {
    const lower = k.toLowerCase();
    return !lower.startsWith("x-9r-") && !["authorization", "cookie", "x-api-key", "x-goog-api-key"].includes(lower);
  }));
}

export function isInRestrictedLogContext() {
  return Boolean(getAls().getStore()?.restricted);
}

/**
 * Binds `fn` to the active restricted-ingress AsyncLocalStorage context (or forces
 * restricted context when `forceRestricted` is true) so asynchronous callbacks
 * invoked later from outside ALS — such as TCP socket 'close' / ReadableStream
 * cancel() / AbortSignal 'abort' listeners — preserve full Layer 4 redaction.
 */
export function bindRestrictedLogContext(fn, forceRestricted = false) {
  if (typeof fn !== "function") return fn;
  const activeStore = getAls().getStore();
  if (!activeStore?.restricted && !forceRestricted) {
    return fn;
  }
  const capturedStore = activeStore?.restricted ? activeStore : { ...NO_INGRESS, restricted: true };
  if (typeof AsyncLocalStorage.snapshot === "function" && activeStore?.restricted) {
    const runInSnapshot = AsyncLocalStorage.snapshot();
    return (...args) => runInSnapshot(fn, ...args);
  }
  return (...args) => getAls().run(capturedStore, () => fn(...args));
}

/** bindRestrictedLogContext() for every method of a TransformStream/ReadableStream definition. */
export function bindRestrictedMethods(methods) {
  return Object.fromEntries(Object.entries(methods).map(([name, fn]) => [name, bindRestrictedLogContext(fn)]));
}

/**
 * Formats an error safely for logs and client-facing error envelopes when inside
 * a restricted-ingress context. Never includes raw upstream HTML/JSON snippets,
 * raw err.message, or stack traces.
 */
export function formatSafeErrorForLog(errOrMsg, status = null, isRestrictedOverride = null) {
  const restricted =
    typeof isRestrictedOverride === "boolean" ? isRestrictedOverride : isInRestrictedLogContext();

  if (!restricted) {
    if (errOrMsg instanceof Error) return errOrMsg.message || errOrMsg.name || "Error";
    if (errOrMsg && typeof errOrMsg === "object" && typeof errOrMsg.message === "string") {
      return errOrMsg.message;
    }
    return typeof errOrMsg === "string" ? errOrMsg : String(errOrMsg ?? "Error");
  }

  if (typeof status === "number" && Number.isFinite(status) && status >= 100 && status <= 599) {
    return `HTTP ${status}`;
  }

  if (errOrMsg && typeof errOrMsg === "object") {
    const rawName = typeof errOrMsg.name === "string" ? errOrMsg.name.trim() : "";
    const rawCode = typeof errOrMsg.code === "string" || typeof errOrMsg.code === "number"
      ? String(errOrMsg.code).trim()
      : "";
    const safeName = /^[A-Za-z0-9_.-]{1,64}$/.test(rawName) ? rawName : "Error";
    const safeCode = /^[A-Za-z0-9_.-]{1,64}$/.test(rawCode) ? rawCode : "";
    if (safeCode && safeCode !== safeName) {
      return `${safeName} (${safeCode})`;
    }
    return safeName;
  }

  return "Upstream error";
}

/**
 * Explicit sink sanitizer for restricted-ingress log lines across logger.js:
 * - Cuts stack traces from `\n    at ` onward
 * - Strips query strings (?key=..., ?api_key=..., etc.) from URLs
 * - Masks Bearer tokens, Cookie/Set-Cookie, x-api-key, x-goog-api-key, x-9r-*
 * - Replaces CR/LF with spaces and caps maximum line length
 */
export function sanitizeLogLineForRestricted(input, maxLen = 400) {
  if (input === null || input === undefined) return "";
  let s = String(input);

  // 1. Cut stack traces
  const stackIdx = s.search(/\r?\n[ \t]+at /);
  if (stackIdx !== -1) {
    s = s.slice(0, stackIdx);
  }

  // 2. Strip query strings from URLs & standalone ?key=/api_key= params
  s = s.replace(/(https?:\/\/[^\s"'<>?]+)\?[^\s"'<>]*/gi, "$1");
  s = s.replace(/([?&](?:key|api_key|apikey|token|access_token|secret)=)[^&\s"'<>]*/gi, "$1***");

  // 3. Mask sensitive auth/header values
  s = s.replace(/(bearer\s+)[^\s"',;}\]]+/gi, "$1***");
  s = s.replace(/((?:set-)?cookie\s*[:=]\s*)[^\r\n;"]+/gi, "$1***");
  s = s.replace(/((?:x-api-key|x-goog-api-key|x-9r-[a-z0-9_-]+)\s*[:=]\s*["']?)[^\s"',;}\]]+/gi, "$1***");

  // 4. Flatten CR/LF and cap line length
  s = s.replace(/[\r\n]+/g, " ").trim();
  if (maxLen && s.length > maxLen) {
    s = `${s.slice(0, maxLen)}...[truncated]`;
  }
  return s;
}
