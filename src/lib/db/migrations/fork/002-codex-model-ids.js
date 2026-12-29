// Rewrites stored legacy Codex IDs ("cx/gpt-6-luna-high-fast") to the canonical
// form ("cx/gpt-6-luna-fast(high)") using the same helpers the repos apply on write.
// Idempotent: canonical values are left untouched, so re-running is a no-op.
// Unparseable or unexpectedly shaped rows are skipped, never dropped.
// Repo imports only reach driver.js, which loads migrate.js lazily, so no import cycle runs at load time.
import { parseJson, stringifyJson } from "../../helpers/jsonCol.js";
import { normalizeCodexModelId } from "../../../../shared/utils/codexModelId.js";
import { canonicalCodexLocks } from "../../repos/connectionsRepo.js";
import { normalizeCapacityModels } from "../../repos/settingsRepo.js";
import { normalizeComboModels } from "../../repos/combosRepo.js";
import { normalizeModelAliases, normalizeCustomModels } from "../../repos/aliasRepo.js";

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const same = (a, b) => stringifyJson(a) === stringifyJson(b);

function rewriteKv(db, scope, normalize) {
  for (const row of db.all(`SELECT key, value FROM kv WHERE scope = ?`, [scope])) {
    const value = parseJson(row.value, undefined);
    if (value === undefined) continue;
    const next = normalize(value, row.key);
    if (next !== undefined && !same(next, value)) {
      db.run(`UPDATE kv SET value = ? WHERE scope = ? AND key = ?`, [stringifyJson(next), scope, row.key]);
    }
  }
}

function migrateCustomModels(db) {
  const rows = db.all(`SELECT key, value FROM kv WHERE scope = 'customModels' ORDER BY key`);
  const taken = new Set(rows.map((r) => r.key));
  for (const row of rows) {
    const m = parseJson(row.value, undefined);
    if (!isObject(m) || typeof m.id !== "string") continue;
    const [[key, next]] = [...normalizeCustomModels([m])];
    if (next === m) continue;
    // An existing (usually canonical) entry wins the key; the legacy duplicate is dropped.
    if (!taken.has(key)) {
      db.run(`INSERT INTO kv(scope, key, value) VALUES('customModels', ?, ?)`, [key, stringifyJson(next)]);
      taken.add(key);
    }
    if (key !== row.key) db.run(`DELETE FROM kv WHERE scope = 'customModels' AND key = ?`, [row.key]);
    else db.run(`UPDATE kv SET value = ? WHERE scope = 'customModels' AND key = ?`, [stringifyJson(next), key]);
  }
}

export default {
  version: 2,
  name: "codex-model-ids",
  up(db) {
    const settings = db.get(`SELECT data FROM settings WHERE id = 1`);
    const data = settings && parseJson(settings.data, undefined);
    if (isObject(data)) {
      const next = normalizeCapacityModels(data);
      if (next !== data) db.run(`UPDATE settings SET data = ? WHERE id = 1`, [stringifyJson(next)]);
    }

    for (const row of db.all(`SELECT id, data FROM providerConnections WHERE provider = 'codex'`)) {
      const extra = parseJson(row.data, undefined);
      if (!isObject(extra)) continue;
      const next = canonicalCodexLocks("codex", extra);
      if (next !== extra) db.run(`UPDATE providerConnections SET data = ? WHERE id = ?`, [stringifyJson(next), row.id]);
    }

    for (const row of db.all(`SELECT id, models FROM combos`)) {
      const models = parseJson(row.models, undefined);
      if (!Array.isArray(models)) continue;
      const next = normalizeComboModels(models);
      if (!same(next, models)) db.run(`UPDATE combos SET models = ? WHERE id = ?`, [stringifyJson(next), row.id]);
    }

    rewriteKv(db, "modelAliases", (model) => normalizeCodexModelId(model));
    rewriteKv(db, "mitmAlias", (mappings) => isObject(mappings) ? Object.fromEntries(normalizeModelAliases(mappings)) : undefined);
    rewriteKv(db, "disabledModels", (ids, provider) => Array.isArray(ids)
      ? [...new Set(ids.map((id) => normalizeCodexModelId(id, provider)))]
      : undefined);
    migrateCustomModels(db);
  },
};
