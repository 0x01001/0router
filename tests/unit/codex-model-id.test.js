import { expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanupTempDb } from "./cleanupTempDb.js";
import { formatModelId } from "@/shared/utils/codexModelId.js";

const base = "cx/gpt-6-luna";
const old = [`${base}-high`, `${base}-high-fast`];
const canonical = [`${base}(high)`, `${base}-fast(high)`];

it("copies one effort and one Fast suffix even for a custom variant", () => {
  expect(formatModelId(base, "high", false)).toBe(canonical[0]);
  expect(formatModelId(base, "high", true)).toBe(canonical[1]);
  expect(formatModelId(old[1], null, true)).toBe(canonical[1]);
  expect(formatModelId(canonical[1], "medium", true)).toBe(`${base}-fast(medium)`);
  expect(formatModelId("cx/gpt-5.1-codex-max", null, true)).toBe("cx/gpt-5.1-codex-max-fast");
});

it("stores canonical IDs on write and restore without rewriting alias keys or other providers", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-codex-ids-"));
  vi.stubEnv("DATA_DIR", dir);
  try {
    vi.resetModules();
    const db = await import("@/lib/db/index.js");
    await db.initDb();
    const combo = await db.createCombo({ name: "chat-high", models: old });
    expect(combo.models).toEqual(canonical);
    await db.updateCombo(combo.id, { models: [...old, "other/gpt-6-luna-high"] });
    await db.setModelAlias("chat-high", old[1]);
    const custom = { providerAlias: "cx", id: "gpt-6-luna-high", type: "llm" };
    await db.addCustomModel(custom);
    await db.disableModels("cx", [custom.id]);
    expect(await db.getDisabledByProvider("cx")).toEqual(["gpt-6-luna(high)"]);
    const saved = await db.exportDb();
    expect(saved.combos[0].models).toEqual([...canonical, "other/gpt-6-luna-high"]);
    expect(saved.modelAliases["chat-high"]).toBe(canonical[1]);
    expect(saved.customModels[0].id).toBe("gpt-6-luna(high)");
    await db.importDb({ combos: [{ ...combo, models: old }], customModels: [custom], modelAliases: { test: old[0] } });
    const restored = await db.exportDb();
    expect(restored.combos[0].models).toEqual(canonical);
    expect(restored.customModels[0].id).toBe("gpt-6-luna(high)");
    expect(restored.modelAliases.test).toBe(canonical[0]);
  } finally {
    cleanupTempDb(dir);
    vi.unstubAllEnvs();
  }
});

it("keeps legacy key allow lists and enabled models working once saved IDs are canonical", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-codex-access-"));
  vi.stubEnv("DATA_DIR", dir);
  try {
    delete global._dbAdapter;
    vi.resetModules();
    const db = await import("@/lib/db/index.js");
    await db.initDb();
    await db.setModelAlias("fav", old[0]); // stored as canonical[0]
    const { id, key } = await db.createApiKey("limited", "machine");
    await db.updateApiKey(id, { access: { restricted: true, allow: [old[0]] } });
    await db.createProviderConnection({
      provider: "codex", authType: "oauth", name: "acc", accessToken: "x",
      providerSpecificData: { enabledModels: ["gpt-6-luna-high"] },
    });

    const access = await import("@/sse/services/keyAccess.js");
    const ctx = await access.getKeyAccessContext(new Request("http://localhost/v1/x", { headers: { authorization: `Bearer ${key}` } }));
    const status = async (model) => (await access.enforceKeyAccess(ctx, model))?.status ?? "allowed";
    for (const model of ["fav", old[0], canonical[0]]) expect([model, await status(model)]).toEqual([model, "allowed"]);
    // Same model, other effort or tier: still its own entry.
    for (const model of [base, `${base}(low)`, `${base}-low`, old[1], canonical[1]]) expect([model, await status(model)]).toEqual([model, 403]);

    const { getProviderCredentials } = await import("@/sse/services/auth.js");
    for (const model of ["gpt-6-luna-high", "gpt-6-luna(high)"]) {
      expect((await getProviderCredentials("codex", new Set(), model, { requestedModel: model }))?.connectionName, model).toBe("acc");
    }
    expect(await getProviderCredentials("codex", new Set(), "gpt-6-luna(low)", { requestedModel: "gpt-6-luna(low)" })).toBeNull();
  } finally {
    cleanupTempDb(dir);
    vi.unstubAllEnvs();
  }
});

it("upgrades legacy Codex IDs in an existing SQLite DB, resolving collisions, idempotently", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-codex-mig-"));
  vi.stubEnv("DATA_DIR", dir);
  const putRaw = (db, scope, key, value) => db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES(?, ?, ?)`, [scope, key, value]);
  const put = (db, scope, key, value) => putRaw(db, scope, key, JSON.stringify(value));
  const kv = (db, scope) => Object.fromEntries(db.all(`SELECT key, value FROM kv WHERE scope = ?`, [scope]).map((r) => [r.key, r.value]));
  try {
    delete global._dbAdapter;
    vi.resetModules();
    let db = await (await import("@/lib/db/driver.js")).getAdapter();
    // Rows written by an older build, bypassing today's write-time normalization.
    db.run(`INSERT OR REPLACE INTO settings(id, data) VALUES(1, ?)`, [JSON.stringify({
      foo: 1, capacityAdapter: { chat: { models: [old[0], "other/gpt-6-luna-high"] } },
    })]);
    db.run(`INSERT INTO combos(id, name, kind, models, createdAt, updatedAt) VALUES('c1', 'combo', NULL, ?, 't', 't')`,
      [JSON.stringify([...old, "other/gpt-6-luna-high", canonical[0]])]);
    db.run(`INSERT INTO combos(id, name, kind, models, createdAt, updatedAt) VALUES('c2', 'bad', NULL, '{not json', 't', 't')`);
    const conn = (id, provider, data) => db.run(
      `INSERT INTO providerConnections(id, provider, authType, data, createdAt, updatedAt) VALUES(?, ?, 'oauth', ?, 't', 't')`,
      [id, provider, JSON.stringify(data)]);
    conn("p1", "codex", {
      "modelLock_gpt-6-luna-high": "2026-01-02T00:00:00Z",
      "modelLock_gpt-6-luna(high)": "2026-01-01T00:00:00Z", // older canonical lock loses
      "modelLock_gpt-6-luna-low-fast": "2026-01-03T00:00:00Z",
    });
    conn("p2", "openai", { "modelLock_gpt-6-luna-high": "2026-01-02T00:00:00Z" });
    put(db, "modelAliases", "fast-high", old[1]);
    put(db, "modelAliases", "keep", "other/gpt-6-luna-high");
    put(db, "mitmAlias", "codex-cli", { a: old[0], b: "x" });
    put(db, "disabledModels", "cx", ["gpt-6-luna-high", "gpt-6-luna(high)", "gpt-5.1-codex-max"]);
    put(db, "disabledModels", "openai", ["gpt-6-luna-high"]);
    putRaw(db, "disabledModels", "broken", "{nope");
    // Canonical entry already exists → it wins over the legacy duplicate.
    put(db, "customModels", "cx|gpt-6-luna(high)|llm", { providerAlias: "cx", id: "gpt-6-luna(high)", type: "llm", name: "Mine" });
    put(db, "customModels", "cx|gpt-6-luna-high|llm", { providerAlias: "cx", id: "gpt-6-luna-high", type: "llm", name: "Legacy" });
    put(db, "customModels", "cx|gpt-6-luna-low|llm", { providerAlias: "cx", id: "gpt-6-luna-low", type: "llm", name: "gpt-6-luna-low" });
    put(db, "customModels", "openai|gpt-6-luna-high|llm", { providerAlias: "openai", id: "gpt-6-luna-high", type: "llm" });
    putRaw(db, "customModels", "cx|junk|llm", "not json");
    db.run(`UPDATE _meta SET value = '1' WHERE key = 'forkSchemaVersion'`);
    db.close?.();

    for (let boot = 0; boot < 2; boot++) {
      delete global._dbAdapter;
      vi.resetModules();
      db = await (await import("@/lib/db/driver.js")).getAdapter();
      expect(db.get(`SELECT value FROM _meta WHERE key = 'forkSchemaVersion'`).value).toBe("2");

      expect(JSON.parse(db.get(`SELECT data FROM settings WHERE id = 1`).data)).toEqual({
        foo: 1, capacityAdapter: { chat: { models: [canonical[0], "other/gpt-6-luna-high"] } },
      });
      expect(JSON.parse(db.get(`SELECT models FROM combos WHERE id = 'c1'`).models))
        .toEqual([...canonical, "other/gpt-6-luna-high", canonical[0]]);
      expect(db.get(`SELECT models FROM combos WHERE id = 'c2'`).models).toBe("{not json");
      expect(JSON.parse(db.get(`SELECT data FROM providerConnections WHERE id = 'p1'`).data)).toEqual({
        "modelLock_gpt-6-luna(high)": "2026-01-02T00:00:00Z",
        "modelLock_gpt-6-luna-fast(low)": "2026-01-03T00:00:00Z",
      });
      expect(JSON.parse(db.get(`SELECT data FROM providerConnections WHERE id = 'p2'`).data))
        .toEqual({ "modelLock_gpt-6-luna-high": "2026-01-02T00:00:00Z" });
      expect(kv(db, "modelAliases")).toEqual({ "fast-high": JSON.stringify(canonical[1]), keep: JSON.stringify("other/gpt-6-luna-high") });
      expect(JSON.parse(kv(db, "mitmAlias")["codex-cli"])).toEqual({ a: canonical[0], b: "x" });
      const disabled = kv(db, "disabledModels");
      expect(JSON.parse(disabled.cx)).toEqual(["gpt-6-luna(high)", "gpt-5.1-codex-max"]);
      expect(JSON.parse(disabled.openai)).toEqual(["gpt-6-luna-high"]);
      expect(disabled.broken).toBe("{nope");
      const custom = kv(db, "customModels");
      expect(Object.keys(custom).sort()).toEqual([
        "cx|gpt-6-luna(high)|llm", "cx|gpt-6-luna(low)|llm", "cx|junk|llm", "openai|gpt-6-luna-high|llm",
      ]);
      expect(JSON.parse(custom["cx|gpt-6-luna(high)|llm"]).name).toBe("Mine");
      expect(JSON.parse(custom["cx|gpt-6-luna(low)|llm"])).toMatchObject({ id: "gpt-6-luna(low)", name: "gpt-6-luna(low)" });
      expect(custom["cx|junk|llm"]).toBe("not json");
      db.run(`UPDATE _meta SET value = '1' WHERE key = 'forkSchemaVersion'`);
      db.close?.();
    }
  } finally {
    cleanupTempDb(dir);
    vi.unstubAllEnvs();
  }
});
