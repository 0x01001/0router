import os from "node:os";
import { randomUUID } from "node:crypto";
import { getAdapter } from "../driver.js";

// Each pending audit carries an owner marker in _meta (never in the response
// column, so the dashboard cannot see it). Insert/seal and marker create/delete
// share one transaction, so a pending row without a marker is pre-marker legacy.
const OWNER_PREFIX = "requestAuditOwner:";
const LEGACY_DONE = "requestAuditLegacyReconciled";
const INTERRUPTED = "interrupted";

// Survives Next dev hot reload: same process, same owner.
if (!global._requestAuditOwner) {
  global._requestAuditOwner = { id: randomUUID(), pid: process.pid, host: os.hostname() };
}
const OWNER = global._requestAuditOwner;
const OWNER_JSON = JSON.stringify(OWNER);

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// Only a same-host owner can be proven dead; anything unverifiable stays pending.
function ownerIsDead(raw) {
  let owner;
  try { owner = JSON.parse(raw); } catch { return false; }
  if (owner?.host !== OWNER.host || !Number.isInteger(owner.pid)) return false;
  if (owner.pid === process.pid) return owner.id !== OWNER.id;
  return !isAlive(owner.pid);
}

export async function findAuditKey(key) {
  if (!key) return null;
  const db = await getAdapter();
  const row = db.get("SELECT id, name FROM apiKeys WHERE key = ?", [key]);
  return row ? { id: row.id, name: row.name } : null;
}

/** Durable on return (native commit / fsynced sql.js journal): safe to dispatch after. */
export async function beginAudit({ requestId, identity, endpoint, body }) {
  const db = await getAdapter();
  db.transaction(() => {
    db.run(`INSERT INTO requestAudit(requestId, apiKeyId, apiKeyName, timestamp, endpoint, request, status)
      VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
    [requestId, identity.id, identity.name ?? null, new Date().toISOString(), endpoint, body]);
    db.run("INSERT INTO _meta(key, value) VALUES (?, ?)", [OWNER_PREFIX + requestId, OWNER_JSON]);
  });
}

export async function finishAudit({ requestId, status, httpStatus, response }) {
  if (!status || status === "pending") throw new Error("finishAudit needs a final status");
  const db = await getAdapter();
  db.transaction(() => {
    const { changes } = db.run(
      "UPDATE requestAudit SET status = ?, httpStatus = ?, response = ? WHERE requestId = ? AND status = 'pending'",
      [status, httpStatus ?? null, response ?? null, requestId],
    );
    if (Number(changes) !== 1) throw new Error(`Request audit ${requestId} is not pending`);
    db.run("DELETE FROM _meta WHERE key = ?", [OWNER_PREFIX + requestId]);
  });
}

function interrupt(db, requestId) {
  db.transaction(() => {
    db.run(`UPDATE requestAudit SET status = '${INTERRUPTED}' WHERE requestId = ? AND status = 'pending'`, [requestId]);
    db.run("DELETE FROM _meta WHERE key = ?", [OWNER_PREFIX + requestId]);
  });
}

/** Startup: seal pending rows whose owner process is gone; live owners are untouched. */
export function reconcileStaleAudits(db) {
  // Range scan on the _meta primary key, not a scan of the (large) audit table.
  const owners = db.all("SELECT key, value FROM _meta WHERE key >= ? AND key < ?", [OWNER_PREFIX, "requestAuditOwner;"]);
  for (const { key, value } of owners) {
    if (ownerIsDead(value)) interrupt(db, key.slice(OWNER_PREFIX.length));
  }
  // Pending rows written before owner markers existed: one-time sweep.
  if (!db.get("SELECT 1 AS ok FROM _meta WHERE key = ?", [LEGACY_DONE])) {
    db.transaction(() => {
      db.run(`UPDATE requestAudit SET status = '${INTERRUPTED}' WHERE status = 'pending'
        AND NOT EXISTS (SELECT 1 FROM _meta WHERE _meta.key = '${OWNER_PREFIX}' || requestAudit.requestId)`);
      db.run("INSERT INTO _meta(key, value) VALUES (?, ?)", [LEGACY_DONE, new Date().toISOString()]);
    });
  }
}
