// Under Bun the usage worker is a second writer: a transaction that reads first must still wait for it.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

const hasBun = spawnSync("bun", ["--version"]).status === 0;
const ADAPTER = path.resolve(import.meta.dirname, "../../src/lib/db/adapters/bunSqliteAdapter.js");
const SCRIPT = `
  const { createBunSqliteAdapter } = await import(${JSON.stringify(ADAPTER)});
  const { Database } = await import("bun:sqlite");
  const file = process.argv.at(-1);
  const db = await createBunSqliteAdapter(file);
  db.exec("CREATE TABLE t(a); PRAGMA busy_timeout = 300");
  const add = () => db.transaction(() => { db.get("SELECT COUNT(*) AS n FROM t"); db.run("INSERT INTO t VALUES(1)"); });
  const other = new Database(file);
  other.exec("BEGIN IMMEDIATE");
  const started = performance.now();
  let code;
  try { add(); } catch (error) { code = error.code; }
  const waited = performance.now() - started;
  other.exec("ROLLBACK");
  db.transaction(add);
  console.log(JSON.stringify({ code, waited, rows: db.get("SELECT COUNT(*) AS n FROM t").n }));
  process.exit(0);
`;

it.skipIf(!hasBun)("waits for another writer instead of failing at once", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bun-lock-"));
  try {
    const { stdout, stderr } = spawnSync("bun", ["-e", SCRIPT, path.join(dir, "t.sqlite")], { encoding: "utf8" });
    expect(stderr).toBe("");
    const { code, waited, rows } = JSON.parse(stdout);
    expect(code).toBe("SQLITE_BUSY");
    expect(waited).toBeGreaterThan(250);
    expect(rows).toBe(1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
