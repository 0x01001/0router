import { getAdapter } from "../driver.js";
import { createDbWriter } from "../writerWorker.js";
import { filterInWorker } from "../../auditFilter.js";
import { findAuditKey } from "./requestAuditRepo.js";

// Nobody waits for an audit, so it can sit out a long lock. Memory is what must stay bounded.
const LOCK_WAIT_MS = 10 * 60 * 1000;
const MAX_WAITING_CHARS = 64 * 1024 * 1024;
// Far more than anyone types; pasted files and scripts can send up to the whole body limit.
const MAX_TEXT_CHARS = 1_000_000;
let waitingChars = 0;

// The worker runs this from its source text: no imports, no names from outside.
function createAuditStore(db) {
  return (fields) => db.transaction(() => {
    db.run(
      `INSERT INTO requestAudit(requestId, timestamp, endpoint, request, response, status, httpStatus, apiKeyId, apiKeyName)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM requestAudit WHERE requestId = ?)`,
      [...fields, fields[0]],
    );
  });
}

const write = createDbWriter(createAuditStore, { lockWait: LOCK_WAIT_MS });

/** The start of a text that is too long. */
function head(text) {
  if (text.length <= MAX_TEXT_CHARS) return text;
  // Without the word at the limit: half a credential would no longer be recognized and masked.
  let end = MAX_TEXT_CHARS;
  while (end > MAX_TEXT_CHARS - 8192 && !/[\s"',;]/.test(text[end - 1])) end--;
  // A copy: a slice would keep the whole text in memory while it waits.
  return Buffer.from(text.slice(0, end)).toString();
}

/** `request`: the user's text or null. `response`: { result, error }. Credentials in both are masked here. */
export async function saveCompletedAudit(key, { requestId, timestamp, endpoint, request, response, status, httpStatus }) {
  // Looked up before queueing: callers without a valid key must not fill the memory while the database is locked.
  const identity = await findAuditKey(key);
  if (!identity) return;
  const { result } = response;
  if (response.error) response = { result, error: head(response.error) };
  const text = request && head(request);
  let size = (text?.length ?? 0) + (response.error?.length ?? 0);
  request = text === request ? text : { text, truncated: true, originalLength: request.length };
  if (waitingChars + size > MAX_WAITING_CHARS) {
    request = { omitted: "overloaded" };
    response = { result };
    size = 0;
  }
  waitingChars += size;
  try {
    // Never store what could not be filtered.
    const stored = await filterInWorker("fields", [request, response], [key])
      .catch(() => [JSON.stringify({ omitted: "filter_failed" }), JSON.stringify({ result })]);
    await write(await getAdapter(), [requestId, timestamp, endpoint, ...stored, status, httpStatus, identity.id, identity.name ?? null]);
  } finally {
    waitingChars -= size;
  }
}
