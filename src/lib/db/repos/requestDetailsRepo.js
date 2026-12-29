import { randomUUID } from "node:crypto";
import { serialize } from "node:v8";
import { getAdapter } from "../driver.js";
import { BUSY_TIMEOUT_MS } from "../schema.js";
import { parseJson } from "../helpers/jsonCol.js";
import { filterInWorker } from "../../auditFilter.js";

const DEFAULT_BATCH_SIZE = 20;
const DEFAULT_FLUSH_INTERVAL_MS = 5000;
const DEFAULT_MAX_JSON_SIZE = 5 * 1024;
const CONFIG_CACHE_TTL_MS = 5000;
// Memory/latency ceilings for the in-process write queue.
const MAX_BUFFER_ITEMS = 1000;
const MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_BATCH_BYTES = 1024 * 1024;
// Copies waiting for the filter worker; one record may overshoot it.
const MAX_FILTER_BYTES = 32 * 1024 * 1024;
// Keeps the filter worker far from its memory limit; a larger record is stored without its bodies.
const MAX_RECORD_BYTES = 8 * 1024 * 1024;
const MAX_ATTEMPTS = 8;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 60000;
const LOCK_WAIT_MS = 50;
const INSERT_SQL = `INSERT INTO requestDetails(id, timestamp, provider, model, connectionId, status, data) VALUES(?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET timestamp = excluded.timestamp, status = excluded.status, data = excluded.data`;

let cachedConfig = null;
let cachedConfigTs = 0;

async function getObservabilityConfig() {
  if (cachedConfig && (Date.now() - cachedConfigTs) < CONFIG_CACHE_TTL_MS) return cachedConfig;
  try {
    const { getSettings } = await import("./settingsRepo.js");
    const settings = await getSettings();
    const envFallback = process.env.OBSERVABILITY_ENABLED !== "false";
    const uiFlag = typeof settings.enableObservability === "boolean";
    const enabled = uiFlag
      ? settings.enableObservability
      : envFallback;

    cachedConfig = {
      enabled,
      batchSize: settings.observabilityBatchSize || parseInt(process.env.OBSERVABILITY_BATCH_SIZE || String(DEFAULT_BATCH_SIZE), 10),
      flushIntervalMs: settings.observabilityFlushIntervalMs || parseInt(process.env.OBSERVABILITY_FLUSH_INTERVAL_MS || String(DEFAULT_FLUSH_INTERVAL_MS), 10),
      maxJsonSize: (settings.observabilityMaxJsonSize || parseInt(process.env.OBSERVABILITY_MAX_JSON_SIZE || "5", 10)) * 1024,
    };
  } catch {
    cachedConfig = {
      enabled: false,
      batchSize: DEFAULT_BATCH_SIZE,
      flushIntervalMs: DEFAULT_FLUSH_INTERVAL_MS,
      maxJsonSize: DEFAULT_MAX_JSON_SIZE,
    };
  }
  cachedConfigTs = Date.now();
  return cachedConfig;
}

// Size of the records at the filter worker, not in writeBuffer yet.
let filterBytes = 0;
// Entries are fully sanitized + serialized at enqueue: { record, data, bytes, attempts }.
let writeBuffer = [];
let bufferBytes = 0;
let flushTimer = null;
let isFlushing = false;
let consecutiveFailures = 0;

function stripQueryString(val) {
  if (typeof val !== "string" || !val) return val;
  const idx = val.indexOf("?");
  return idx >= 0 ? val.slice(0, idx) : val;
}

function sanitizeHeaders(headers) {
  if (!headers || typeof headers !== "object") return {};
  const sensitiveKeys = [
    "authorization",
    "x-api-key",
    "cookie",
    "set-cookie",
    "token",
    "api-key",
    "secret",
    "x-9r-ingress",
    "x-9r-restricted",
    "x-9r-forwarded-host",
  ];
  const sanitized = { ...headers };
  for (const key of Object.keys(sanitized)) {
    if (sensitiveKeys.some((s) => key.toLowerCase().includes(s))) delete sanitized[key];
  }
  return sanitized;
}

function sanitizeDetailSubObject(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return obj;
  const out = { ...obj };
  if (out.headers && typeof out.headers === "object") {
    out.headers = sanitizeHeaders(out.headers);
  }
  if (typeof out.endpoint === "string") {
    out.endpoint = stripQueryString(out.endpoint);
  }
  if (typeof out.url === "string") {
    out.url = stripQueryString(out.url);
  }
  return out;
}

export const __test__ = {
  sanitizeHeaders, sanitizeDetailSubObject, stripQueryString,
  flush: () => flushToDatabase(),
  bufferSize: () => writeBuffer.length,
  limits: { MAX_BUFFER_ITEMS, MAX_FILTER_BYTES, MAX_RECORD_BYTES, MAX_ATTEMPTS, RETRY_BASE_MS, RETRY_MAX_MS },
};

function generateDetailId(model) {
  const timestamp = new Date().toISOString();
  const random = randomUUID();
  const modelPart = model ? model.replace(/[^a-zA-Z0-9-]/g, "-") : "unknown";
  return `${timestamp}-${random}-${modelPart}`;
}

function pack(record) {
  try { return serialize(record); } catch {
    // Functions and symbols cannot be cloned; JSON leaves them out.
    return serialize(JSON.parse(JSON.stringify(record)));
  }
}

// Only packs the record here: masking, truncation and JSON encoding run on the filter worker.
async function buildEntry(item, maxJsonSize, apiKey) {
  const record = {
    id: item.id || generateDetailId(item.model),
    provider: item.provider || null,
    model: item.model || null,
    connectionId: item.connectionId || null,
    timestamp: item.timestamp || new Date().toISOString(),
    status: item.status || null,
  };
  const figures = { ...record, latency: item.latency || {}, tokens: item.tokens || {} };
  let packed = pack({
    ...figures,
    request: sanitizeDetailSubObject(item.request),
    response: sanitizeDetailSubObject(item.response),
    pxpipe: item.pxpipe || undefined,
  });
  if (packed.length > MAX_RECORD_BYTES) {
    const omitted = { omitted: "too_large" };
    packed = pack({ ...figures, request: omitted, response: omitted });
  }
  const size = packed.length;
  filterBytes += size;
  try {
    const data = await filterInWorker("detail", packed, [maxJsonSize, apiKey || ""], { packed: true });
    return { record, data, bytes: Buffer.byteLength(data), attempts: 0 };
  } finally {
    filterBytes -= size;
  }
}

function insertEntry(db, { record, data }) {
  db.run(INSERT_SQL, [record.id, record.timestamp, record.provider, record.model, record.connectionId, record.status, data]);
}

// Waiting for a lock blocks the event loop, and this queue retries by itself: wait only briefly,
// then give the shared connection its normal wait back.
function writeEntries(db, entries) {
  // sql.js has no other writer to wait for and would journal the setting.
  const waitForLock = (ms) => { if (db.driver !== "sql.js") db.exec(`PRAGMA busy_timeout = ${ms}`); };
  waitForLock(LOCK_WAIT_MS);
  try {
    db.transaction(() => { for (const entry of entries) insertEntry(db, entry); });
  } finally {
    waitForLock(BUSY_TIMEOUT_MS);
  }
}

function scheduleFlush(delayMs) {
  clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushToDatabase().catch((e) => console.error("[requestDetailsRepo] flush err:", e));
  }, delayMs);
  flushTimer.unref?.();
}

// Locked or full: every row would fail alike.
// better-sqlite3 and Bun name the error in `code`; node:sqlite only has the number.
function isUnavailable(err) {
  return /^SQLITE_(BUSY|LOCKED|FULL)/.test(err?.code) || [5, 6, 13].includes(err?.errcode & 0xff);
}

// Rows that could not be written: count the attempt, drop after the cap, else keep for retry.
function recordFailure(entry, err, retry) {
  entry.attempts += 1;
  if (entry.attempts >= MAX_ATTEMPTS) {
    console.error(`[requestDetailsRepo] Dropping request detail ${entry.record.id} after ${entry.attempts} failed writes:`, err);
    return;
  }
  retry.push(entry);
}

async function flushToDatabase() {
  if (isFlushing || writeBuffer.length === 0) return;
  isFlushing = true;
  const retry = [];
  try {
    const db = await getAdapter();
    // A NaN/0 batch size (bad env) would otherwise splice nothing and spin forever.
    const batchSize = Math.max(1, (await getObservabilityConfig()).batchSize || 1);
    // No awaits below: the buffer cannot change under us while draining.
    while (writeBuffer.length > 0) {
      let n = 0;
      let bytes = 0;
      // Each entry is <= MAX_BATCH_BYTES (enforced at enqueue), so a batch always takes at least one.
      while (n < writeBuffer.length && n < batchSize && bytes + writeBuffer[n].bytes <= MAX_BATCH_BYTES) {
        bytes += writeBuffer[n++].bytes;
      }
      const batch = writeBuffer.splice(0, n);
      bufferBytes -= bytes;
      try {
        writeEntries(db, batch);
      } catch (batchErr) {
        console.error("[requestDetailsRepo] Batch write failed:", batchErr);
        // Batch rolled back: isolate bad rows so healthy ones still land.
        let err = batchErr;
        for (const entry of batch) {
          try {
            if (isUnavailable(err)) throw err;
            writeEntries(db, [entry]);
          } catch (rowErr) {
            err = rowErr;
            recordFailure(entry, err, retry);
          }
        }
        // The rows not tried yet wait for the backoff too.
        if (isUnavailable(err)) break;
      }
    }
  } catch (e) {
    // Adapter/config unavailable: nothing was drained, the whole buffer waits for backoff.
    for (const entry of writeBuffer.splice(0)) recordFailure(entry, e, retry);
    bufferBytes = 0;
    console.error("[requestDetailsRepo] Flush failed:", e);
  } finally {
    writeBuffer.unshift(...retry);
    for (const entry of retry) bufferBytes += entry.bytes;
    if (writeBuffer.length > 0) {
      consecutiveFailures += 1;
      // Backoff runs on its own timer so retries happen even with no new writes.
      scheduleFlush(Math.min(RETRY_BASE_MS * 2 ** (consecutiveFailures - 1), RETRY_MAX_MS));
    } else {
      consecutiveFailures = 0;
    }
    isFlushing = false;
  }
}

/** `apiKey` is the caller's gateway key: masked wherever the record quotes it, never stored. */
export async function saveRequestDetail(detail, apiKey) {
  const config = await getObservabilityConfig();
  if (!config.enabled) {return;}
  if (filterBytes >= MAX_FILTER_BYTES) {
    console.error("[requestDetailsRepo] Filter queue full, dropped a request detail");
    return;
  }

  let entry;
  try {
    entry = await buildEntry(detail || {}, config.maxJsonSize, apiKey);
  } catch (e) {
    // Callers fire-and-forget; an unserializable detail must not become an unhandled rejection.
    console.error("[requestDetailsRepo] Dropping request detail that could not be filtered:", e);
    return;
  }
  // Reject an oversized record outright instead of evicting healthy rows to make room for it.
  if (entry.bytes > MAX_BATCH_BYTES) {
    console.error(`[requestDetailsRepo] Dropping request detail ${entry.record.id}: ${entry.bytes} bytes exceeds ${MAX_BATCH_BYTES}`);
    return;
  }

  // Bounded queue: evict oldest pending rows rather than grow without limit while the DB is unhealthy.
  let evicted = 0;
  while (writeBuffer.length > 0 && (writeBuffer.length >= MAX_BUFFER_ITEMS || bufferBytes + entry.bytes > MAX_BUFFER_BYTES)) {
    bufferBytes -= writeBuffer.shift().bytes;
    evicted += 1;
  }
  if (evicted > 0) console.error(`[requestDetailsRepo] Write queue full, dropped ${evicted} oldest request detail(s)`);
  writeBuffer.push(entry);
  bufferBytes += entry.bytes;

  // While backing off, the retry timer owns the next flush.
  if (consecutiveFailures > 0) return;
  if (writeBuffer.length >= config.batchSize) {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    flushToDatabase().catch((e) => console.error("[requestDetailsRepo] flush err:", e));
  } else if (!flushTimer) {
    scheduleFlush(config.flushIntervalMs);
  }
}

export async function getRequestDetails(filter = {}) {
  const db = await getAdapter();
  const conds = [];
  const params = [];

  if (filter.provider) { conds.push("provider = ?"); params.push(filter.provider); }
  if (filter.model) { conds.push("model = ?"); params.push(filter.model); }
  if (filter.connectionId) { conds.push("connectionId = ?"); params.push(filter.connectionId); }
  if (filter.status) { conds.push("status = ?"); params.push(filter.status); }
  if (filter.startDate) { conds.push("timestamp >= ?"); params.push(new Date(filter.startDate).toISOString()); }
  if (filter.endDate) { conds.push("timestamp <= ?"); params.push(new Date(filter.endDate).toISOString()); }

  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const cntRow = db.get(`SELECT COUNT(*) as c FROM requestDetails ${where}`, params);
  const totalItems = cntRow ? cntRow.c : 0;

  const page = filter.page || 1;
  const pageSize = filter.pageSize || 50;
  const totalPages = Math.ceil(totalItems / pageSize);
  const offset = (page - 1) * pageSize;

  const rows = db.all(
    `SELECT data FROM requestDetails ${where} ORDER BY timestamp DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset]
  );
  const details = rows.map((r) => parseJson(r.data, {}));

  return {
    details,
    pagination: { page, pageSize, totalItems, totalPages, hasNext: page < totalPages, hasPrev: page > 1 },
  };
}

export async function getDistinctProviders() {
  const db = await getAdapter();
  const rows = db.all(`SELECT DISTINCT provider FROM requestDetails WHERE provider IS NOT NULL ORDER BY provider ASC`);
  return rows.map((r) => r.provider);
}

export async function getRequestDetailById(id) {
  const db = await getAdapter();
  const row = db.get(`SELECT data FROM requestDetails WHERE id = ?`, [id]);
  return row ? parseJson(row.data, null) : null;
}

const _shutdownHandler = async () => {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  if (writeBuffer.length > 0) await flushToDatabase();
};

function ensureShutdownHandler() {
  process.off("beforeExit", _shutdownHandler);
  process.off("SIGINT", _shutdownHandler);
  process.off("SIGTERM", _shutdownHandler);
  process.off("exit", _shutdownHandler);

  process.on("beforeExit", _shutdownHandler);
  process.on("SIGINT", _shutdownHandler);
  process.on("SIGTERM", _shutdownHandler);
  process.on("exit", _shutdownHandler);
}

ensureShutdownHandler();
