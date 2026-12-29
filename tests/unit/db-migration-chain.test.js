// Verify schema migration chain runs correctly across versions.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

let tempDir;
const originalDataDir = process.env.DATA_DIR;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-mig-"));
  process.env.DATA_DIR = tempDir;
  // Reset global singleton so each test gets fresh adapter pointed at tempDir
  delete global._dbAdapter;
  vi.resetModules();
});

afterEach(() => {
  // Close adapter to release file handles before rm
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

const versions = (db) => ["schemaVersion", "forkSchemaVersion"].map((key) => db.get(`SELECT value FROM _meta WHERE key = ?`, [key])?.value);
const boot = async () => {
  delete global._dbAdapter;
  vi.resetModules();
  return (await import("@/lib/db/driver.js")).getAdapter();
};

describe("Fork migrations next to upstream's", () => {
  afterEach(() => vi.doUnmock("@/lib/db/migrations/index.js"));
  // What a later pull from upstream brings.
  const pullUpstream = () => vi.doMock("@/lib/db/migrations/index.js", () => ({
    MIGRATIONS: [1, 2, 3].map((version) => ({ version, name: `upstream-${version}`, up: (db) => db.run(`INSERT INTO kv(scope, key, value) VALUES('ran', ?, '1')`, [`${version}`]) })),
  }));
  const ran = (db) => db.all(`SELECT key FROM kv WHERE scope = 'ran' ORDER BY key`).map((r) => r.key);

  it("leaves upstream's counter to upstream, whose #2 and #3 run once pulled", async () => {
    let db = await boot();
    expect(versions(db)).toEqual(["1", "2"]);
    db.close();
    pullUpstream();
    for (let i = 0; i < 2; i++) {
      db = await boot();
      expect(versions(db)).toEqual(["3", "2"]);
      expect(ran(db)).toEqual(["2", "3"]);
      db.close();
    }
  });

  it.each(["2", "3"])("frees the upstream numbers in a database that counted them as #%s, keeping its data and a backup", async (old) => {
    let db = await boot();
    db.run(`INSERT INTO requestAudit(requestId, timestamp, endpoint, request, status) VALUES('r', 'now', '/v1/x', '"hi"', 'success')`);
    db.run(`INSERT INTO apiKeys(id, key, name, createdAt) VALUES('k', 'abc', 'mine', 'now')`);
    db.run(`DELETE FROM _meta WHERE key = 'forkSchemaVersion'`);
    db.run(`UPDATE _meta SET value = ? WHERE key = 'schemaVersion'`, [old]);
    db.run(`UPDATE _meta SET value = '4' WHERE key = 'backupSchemaVersion'`);
    db.close();

    pullUpstream();
    db = await boot();
    expect(versions(db)).toEqual(["3", "2"]);
    expect(ran(db)).toEqual(["2", "3"]);
    expect(db.get(`SELECT request FROM requestAudit`)).toEqual({ request: '"hi"' });
    expect(db.get(`SELECT name FROM apiKeys`)).toEqual({ name: "mine" });
    expect(() => db.run(`DELETE FROM requestAudit`)).toThrow(/cannot be deleted/);
    expect(fs.readdirSync(path.join(tempDir, "db", "backups"))).toHaveLength(1);
    expect(db.get(`SELECT value FROM _meta WHERE key = 'backupSchemaVersion'`).value).toBe("3");
  });

  it("does not take the numbers of a database that upstream itself brought to #3", async () => {
    let db = await boot();
    for (const { name } of db.all(`SELECT name FROM sqlite_master WHERE type = 'trigger'`)) db.exec(`DROP TRIGGER ${name}`);
    db.exec(`DROP TABLE requestAudit`);
    db.run(`DELETE FROM _meta WHERE key = 'forkSchemaVersion'`);
    db.run(`UPDATE _meta SET value = '3' WHERE key = 'schemaVersion'`);
    db.close();

    pullUpstream();
    db = await boot();
    expect(versions(db)).toEqual(["3", "2"]);
    expect(ran(db)).toEqual([]);
    expect(db.all(`SELECT * FROM requestAudit`)).toEqual([]);
  });
});

describe("Schema migrations", () => {
  it("fresh DB → applies migrations & stamps schemaVersion", async () => {
    const { getAdapter } = await import("@/lib/db/driver.js");
    const { latestVersion } = await import("@/lib/db/migrations/index.js");
    const db = await getAdapter();
    const row = db.get(`SELECT value FROM _meta WHERE key='schemaVersion'`);
    expect(parseInt(row.value, 10)).toBe(latestVersion());

    const tables = db.all(`SELECT name FROM sqlite_master WHERE type='table'`).map(t => t.name);
    expect(tables).toEqual(expect.arrayContaining([
      "_meta", "settings", "providerConnections", "providerNodes",
      "proxyPools", "apiKeys", "combos", "kv", "usageHistory", "usageDaily", "requestDetails",
    ]));
  });

  it("existing DB at older schemaVersion → re-applies pending migrations on restart", async () => {
    // 1st boot
    const { getAdapter } = await import("@/lib/db/driver.js");
    const db = await getAdapter();
    db.run(`INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`, ['{"foo":"bar"}']);
    db.run(`UPDATE _meta SET value = '0' WHERE key = 'schemaVersion'`);
    db.close?.();

    // 2nd boot: full reset to simulate process restart
    delete global._dbAdapter;
    vi.resetModules();
    const { getAdapter: getAdapter2 } = await import("@/lib/db/driver.js");
    const { latestVersion } = await import("@/lib/db/migrations/index.js");
    const db2 = await getAdapter2();
    const row = db2.get(`SELECT value FROM _meta WHERE key='schemaVersion'`);
    expect(parseInt(row.value, 10)).toBe(latestVersion());

    const settings = db2.get(`SELECT data FROM settings WHERE id=1`);
    expect(JSON.parse(settings.data)).toEqual({ foo: "bar" });
  });

  it("a backup restored from before the audit table, without requestDetails, still boots with its data", async () => {
    // Older safety backups left the whole requestDetails table out.
    const { getAdapter } = await import("@/lib/db/driver.js");
    const db = await getAdapter();
    db.run(`INSERT INTO apiKeys(id, key, name, createdAt) VALUES('k1', 'abc', 'mine', 'now')`);
    db.exec(`DROP TABLE requestDetails`);
    db.exec(`DROP TABLE requestAudit`);
    for (const { name } of db.all(`SELECT name FROM sqlite_master WHERE type = 'trigger'`)) db.exec(`DROP TRIGGER ${name}`);
    db.run(`DELETE FROM _meta WHERE key = 'forkSchemaVersion'`);
    db.close?.();

    delete global._dbAdapter;
    vi.resetModules();
    const restored = await (await import("@/lib/db/driver.js")).getAdapter();
    const { latestVersion } = await import("@/lib/db/migrations/index.js");
    expect(restored.get(`SELECT value FROM _meta WHERE key = 'schemaVersion'`).value).toBe(String(latestVersion()));
    expect(restored.get(`SELECT name FROM apiKeys WHERE id = 'k1'`)).toEqual({ name: "mine" });
    restored.run(`INSERT INTO requestDetails(id, timestamp, data) VALUES('d1', 'now', '{}')`);
    expect(() => restored.run(`DELETE FROM requestDetails`)).toThrow(/cannot be deleted/);
  });

  it("fresh DB + legacy db.json → imports data automatically", async () => {
    // Simulate user upgrading: place legacy JSON in DATA_DIR before first boot
    const legacy = {
      settings: { foo: "legacy-value" },
      apiKeys: [{ id: "k1", key: "abc", name: "test", createdAt: new Date().toISOString() }],
      modelAliases: { "gpt-4": "gpt-4-turbo" },
    };
    fs.writeFileSync(path.join(tempDir, "db.json"), JSON.stringify(legacy));

    const { getAdapter } = await import("@/lib/db/driver.js");
    const db = await getAdapter();

    const settings = db.get(`SELECT data FROM settings WHERE id=1`);
    expect(JSON.parse(settings.data)).toEqual({ foo: "legacy-value" });

    const keys = db.all(`SELECT * FROM apiKeys`);
    expect(keys).toHaveLength(1);
    expect(keys[0].key).toBe("abc");

    const aliases = db.all(`SELECT * FROM kv WHERE scope='modelAliases'`);
    expect(aliases).toHaveLength(1);
  });

  it("auto-sync re-creates missing index when DB lacks it", async () => {
    const { getAdapter } = await import("@/lib/db/driver.js");
    const db = await getAdapter();
    db.exec(`DROP INDEX IF EXISTS idx_pn_type`);
    expect(db.all(`PRAGMA index_list(providerNodes)`).map(i => i.name)).not.toContain("idx_pn_type");
    db.close?.();

    delete global._dbAdapter;
    vi.resetModules();
    const { getAdapter: getAdapter2 } = await import("@/lib/db/driver.js");
    const db2 = await getAdapter2();
    const idx = db2.all(`PRAGMA index_list(providerNodes)`).map(i => i.name);
    expect(idx).toContain("idx_pn_type");
  });
});
