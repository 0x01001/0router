import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { makeKv } from "../helpers/kvStore.js";
import { normalizeCodexModelId } from "../../../shared/utils/codexModelId.js";

const aliasKv = makeKv("modelAliases");
const customKv = makeKv("customModels");
const mitmKv = makeKv("mitmAlias");

// modelAliases: key=alias, value=modelString
export async function getModelAliases() {
  return await aliasKv.getAll();
}

export async function setModelAlias(alias, model) {
  await aliasKv.set(alias, normalizeCodexModelId(model));
}

// Alias keys are user-chosen and kept; only targets are canonicalized.
export function normalizeModelAliases(aliases) {
  return Object.entries(aliases || {}).map(([alias, model]) => [alias, normalizeCodexModelId(model)]);
}

export async function deleteModelAlias(alias) {
  await aliasKv.remove(alias);
}

// customModels: key=`${providerAlias}|${id}|${type}`, value=full model object
function customKey(providerAlias, id, type) {
  return `${providerAlias}|${id}|${type}`;
}

// Canonical id; a default name (== old id) follows it.
function normalizeCustomModel(m) {
  const id = normalizeCodexModelId(m.id, m.providerAlias);
  if (id === m.id) return m;
  return { ...m, id, ...(m.name === m.id ? { name: id } : {}) };
}

// Import helper: [key, model] pairs; on key collision an already-canonical entry wins over a legacy one.
export function normalizeCustomModels(list) {
  const out = new Map();
  for (const m of list || []) {
    const n = normalizeCustomModel(m);
    const k = customKey(n.providerAlias, n.id, n.type || "llm");
    if (n === m || !out.has(k)) out.set(k, n);
  }
  return out;
}

export async function getCustomModels() {
  const all = await customKv.getAll();
  return Object.values(all);
}

// Atomic upsert inside transaction to prevent duplicate races.
// Re-adding an existing model updates caps/name/transport without resetting omitted fields.
export async function addCustomModel({ providerAlias, id: rawId, type = "llm", name: rawName, caps, transport, upstreamModelId }) {
  const id = normalizeCodexModelId(rawId, providerAlias);
  const name = rawName === rawId ? id : rawName;
  const k = customKey(providerAlias, id, type);
  const db = await getAdapter();
  const cleanUpstream = typeof upstreamModelId === "string" && upstreamModelId.trim()
    ? upstreamModelId.trim()
    : null;
  let added = false;
  db.transaction(() => {
    const row = db.get(`SELECT value FROM kv WHERE scope = 'customModels' AND key = ?`, [k]);
    if (row) {
      const prev = parseJson(row.value) || {};
      const next = {
        ...prev,
        ...(name ? { name } : {}),
        ...(caps ? { caps } : {}),
        ...(transport ? { transport } : {}),
        ...(cleanUpstream ? { upstreamModelId: cleanUpstream } : {}),
      };
      db.run(`UPDATE kv SET value = ? WHERE scope = 'customModels' AND key = ?`, [stringifyJson(next), k]);
      return;
    }
    const value = stringifyJson({
      providerAlias,
      id,
      type,
      name: name || id,
      ...(caps ? { caps } : {}),
      ...(transport ? { transport } : {}),
      ...(cleanUpstream ? { upstreamModelId: cleanUpstream } : {}),
    });
    db.run(`INSERT INTO kv(scope, key, value) VALUES('customModels', ?, ?)`, [k, value]);
    added = true;
  });
  return added;
}

export async function deleteCustomModel({ providerAlias, id, type = "llm" }) {
  await customKv.remove(customKey(providerAlias, id, type));
}

// mitmAlias: key=toolName, value=mappings object
export async function getMitmAlias(toolName) {
  if (toolName) {
    const v = await mitmKv.get(toolName);
    return v || {};
  }
  return await mitmKv.getAll();
}

export async function setMitmAliasAll(toolName, mappings) {
  await mitmKv.set(toolName, Object.fromEntries(normalizeModelAliases(mappings)));
}
