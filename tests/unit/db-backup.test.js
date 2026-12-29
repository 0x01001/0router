// backupDbLite: requestAudit/requestDetails rows never leave in a safety backup,
// while the backup keeps their schema (tables, indexes, triggers) and all other rows.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll } from "vitest";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-backup-"));
const originalDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = tempDir;

const { backupDbLite } = await import("@/lib/db/backup.js");
const { default: m001 } = await import("@/lib/db/migrations/001-initial.js");
const { default: requestAudit } = await import("@/lib/db/migrations/fork/001-request-audit.js");

const [maj, min] = process.versions.node.split(".").map(Number);
const hasNodeSqlite = !process.versions.bun && (maj > 22 || (maj === 22 && min >= 5));

const DRIVERS = [
  ["node:sqlite", hasNodeSqlite, async (f) => (await import("@/lib/db/adapters/nodeSqliteAdapter.js")).createNodeSqliteAdapter(f)],
  ["sql.js", true, async (f) => (await import("@/lib/db/adapters/sqljsAdapter.js")).createSqlJsAdapter(f)],
];

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe.each(DRIVERS)("backupDbLite (%s)", (driver, available, create) => {
  let adapter;
  let backup;
  const dir = path.join(tempDir, driver.replace(/\W/g, "_"));

  beforeAll(async () => {
    if (!available) return;
    fs.mkdirSync(dir, { recursive: true });
    adapter = await create(path.join(dir, "data.sqlite"));
    m001.up(adapter);
    requestAudit.up(adapter);
    adapter.run("INSERT INTO _meta(key, value) VALUES(?, ?)", ["keep", "me"]);
    adapter.run(
      "INSERT INTO requestAudit(requestId, timestamp, endpoint, request, status) VALUES(?, ?, ?, ?, ?)",
      ["r1", "2026-12-21T00:00:00Z", "/v1/chat/completions", '{"secret":"body"}', "success"],
    );
    adapter.run(
      "INSERT INTO requestDetails(id, timestamp, provider, model, connectionId, status, data) VALUES(?, ?, ?, ?, ?, ?, ?)",
      ["d1", "2026-12-21T00:00:00Z", "p", "m", "c", "ok", "{}"],
    );
    const dest = backupDbLite(adapter, dir, "backup.sqlite");
    // Read the backup file independently of the driver that wrote it.
    const SQL = await (await import("sql.js")).default();
    backup = new SQL.Database(fs.readFileSync(dest));
  });

  const rows = (sql) => {
    const [res] = backup.exec(sql);
    return res ? res.values.map((v) => Object.fromEntries(res.columns.map((c, i) => [c, v[i]]))) : [];
  };

  afterAll(() => {
    backup?.close();
    adapter?.close();
  });

  it.skipIf(!available)("drops audit/detail rows but keeps other rows and leaves the source intact", () => {
    expect(rows("SELECT value FROM _meta WHERE key = 'keep'")).toEqual([{ value: "me" }]);
    expect(rows("SELECT COUNT(*) AS c FROM requestAudit")[0].c).toBe(0);
    expect(rows("SELECT COUNT(*) AS c FROM requestDetails")[0].c).toBe(0);
    expect(adapter.get("SELECT COUNT(*) AS c FROM requestAudit").c).toBe(1);
    expect(adapter.get("SELECT COUNT(*) AS c FROM requestDetails").c).toBe(1);
  });

  it.skipIf(!available)("keeps excluded tables' indexes and protection triggers so a restore is schema-complete", () => {
    const names = rows("SELECT name FROM sqlite_master").map((r) => r.name);
    expect(names).toEqual(expect.arrayContaining([
      "requestAudit", "requestDetails", "idx_audit_ts", "idx_rd_ts",
      "protect_requestAudit", "prevent_audit_replace", "seal_requestAudit",
    ]));
    backup.exec("INSERT INTO requestAudit(requestId, timestamp, endpoint, request, status) VALUES('r2', 't', 'e', '{}', 'success')");
    expect(() => backup.exec("DELETE FROM requestAudit")).toThrow(/cannot be deleted/);
  });
});
