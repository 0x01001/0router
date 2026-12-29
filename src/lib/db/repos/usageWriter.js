import { createDbWriter } from "../writerWorker.js";

// Longer than other writers wait: giving up loses usage and lets its key go past its limit. Not as long as
// an audit, because restricted ingress holds a request's slot until its usage is stored.
const LOCK_WAIT_MS = 60000;

// Shared across Next.js modules: the limit check must see what any of them is still saving.
const pending = (global._pendingUsage ??= new Set());

// The worker runs this from its source text: no imports, no names from outside.
function createUsageStore(db) {
  function add(target, key, usage, meta) {
    const c = (target[key] ||= { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0 });
    c.requests += 1;
    c.promptTokens += usage.promptTokens;
    c.completionTokens += usage.completionTokens;
    c.cachedTokens += usage.cachedTokens;
    c.cost += usage.cost;
    Object.assign(c, meta);
  }

  function addToDay(day, usage) {
    const { provider, model, connectionId, apiKeyId, apiKeyMasked } = usage;
    const endpoint = usage.endpoint || "Unknown";
    const from = { rawModel: model, provider };
    day.requests = (day.requests || 0) + 1;
    day.promptTokens = (day.promptTokens || 0) + usage.promptTokens;
    day.completionTokens = (day.completionTokens || 0) + usage.completionTokens;
    day.cachedTokens = (day.cachedTokens || 0) + usage.cachedTokens;
    day.cost = (day.cost || 0) + usage.cost;
    if (provider) add((day.byProvider ||= {}), provider, usage);
    add((day.byModel ||= {}), provider ? `${model}|${provider}` : model, usage, from);
    if (connectionId) add((day.byAccount ||= {}), connectionId, usage, from);
    add((day.byApiKey ||= {}), `${apiKeyId || "local-no-key"}|${model}|${provider || "unknown"}`, usage, { ...from, apiKeyId, apiKeyMasked });
    add((day.byEndpoint ||= {}), `${endpoint}|${model}|${provider || "unknown"}`, usage, { endpoint, ...from });
  }

  function findSaved(usage) {
    if (usage.usageCallId) {
      return db.get(
        `SELECT id, endpoint FROM usageHistory
         WHERE json_extract(meta, '$.usageCallId') = ?
         ORDER BY id DESC LIMIT 1`,
        [usage.usageCallId],
      );
    }
    return db.get(
      `SELECT id, endpoint FROM usageHistory
       WHERE timestamp = ?
         AND COALESCE(provider, '') = COALESCE(?, '')
         AND COALESCE(model, '') = COALESCE(?, '')
         AND COALESCE(connectionId, '') = COALESCE(?, '')
         AND COALESCE(apiKey, '') = COALESCE(?, '')
         AND promptTokens = ?
         AND completionTokens = ?
       ORDER BY id DESC LIMIT 1`,
      [
        usage.timestamp, usage.provider || null, usage.model || null, usage.connectionId || null,
        usage.apiKey || null, usage.promptTokens, usage.completionTokens,
      ],
    );
  }

  // History row, daily totals and lifetime counter in ONE transaction. Returns false for a call already saved,
  // so saving again after a failure is safe.
  return (usage) => db.transaction(() => {
    const saved = findSaved(usage);
    if (saved) {
      if (!saved.endpoint && usage.endpoint) db.run("UPDATE usageHistory SET endpoint = ? WHERE id = ?", [usage.endpoint, saved.id]);
      return false;
    }
    db.run(
      `INSERT INTO usageHistory(timestamp, provider, model, connectionId, apiKey, endpoint, promptTokens, completionTokens, cost, status, tokens, meta) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        usage.timestamp, usage.provider || null, usage.model || null, usage.connectionId || null, usage.apiKey || null, usage.endpoint || null,
        usage.promptTokens, usage.completionTokens, usage.cost, usage.status, usage.tokens, usage.meta,
      ],
    );

    const row = db.get("SELECT data FROM usageDaily WHERE dateKey = ?", [usage.dateKey]);
    let day = null;
    try { day = JSON.parse(row.data); } catch { /* No row yet, or an unreadable one: start over. */ }
    day ||= { requests: 0, promptTokens: 0, completionTokens: 0, cost: 0, byProvider: {}, byModel: {}, byAccount: {}, byApiKey: {}, byEndpoint: {} };
    addToDay(day, usage);
    db.run("INSERT INTO usageDaily(dateKey, data) VALUES(?, ?) ON CONFLICT(dateKey) DO UPDATE SET data = excluded.data", [usage.dateKey, JSON.stringify(day)]);

    const total = db.get("SELECT value FROM _meta WHERE key = 'totalRequestsLifetime'");
    db.run(
      "INSERT INTO _meta(key, value) VALUES('totalRequestsLifetime', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [String((total ? parseInt(total.value, 10) : 0) + 1)],
    );
    return true;
  });
}

/** Resolves once committed: true, or false when the call was already saved. Rejects when it could not be stored. */
export const writeUsage = createDbWriter(createUsageStore, { lockWait: LOCK_WAIT_MS, waiting: pending });

/** What `apiKey` used since `since` (ISO time, or null for ever) that is not in the database yet. */
export function getPendingUsage(apiKey, since) {
  let cost = 0;
  let tokens = 0;
  for (const usage of pending) {
    if (usage.apiKey !== apiKey || (since && usage.timestamp < since)) continue;
    cost += usage.cost;
    tokens += usage.promptTokens + usage.completionTokens;
  }
  return { cost, tokens };
}
