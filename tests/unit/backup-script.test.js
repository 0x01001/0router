// `make backup`: everything is in the copy, only the request history leaves the live database.
// `make clear`: the file shrinks, every record stays.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const SCRIPT = path.resolve(import.meta.dirname, "../../scripts/backup-db.mjs");
let dir, db;
const CLEAR = path.resolve(import.meta.dirname, "../../scripts/clear-db.mjs");
const run = (script = SCRIPT) => spawnSync(process.execPath, [script], { env: { ...process.env, DATA_DIR: dir }, encoding: "utf8" });
const copies = () => (fs.existsSync(path.join(dir, "backups")) ? fs.readdirSync(path.join(dir, "backups")) : []);
const count = (source, table) => source.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "backup-script-"));
  vi.stubEnv("DATA_DIR", dir);
  delete global._dbAdapter;
  vi.resetModules();
  db = await (await import("@/lib/db/driver.js")).getAdapter(); // stays open, like a running gateway
  db.run("INSERT INTO apiKeys(id, key, name, createdAt) VALUES('k', 'sk', 'n', 'now')");
  db.run("INSERT INTO usageHistory(timestamp) VALUES('now')");
  db.run("INSERT INTO usageDaily(dateKey, data) VALUES('2026-12-29', '{}')");
  for (let i = 0; i < 50; i++) {
    db.run("INSERT INTO requestAudit(requestId, timestamp, endpoint, request, status) VALUES(?, 'now', '/v1/x', ?, 'success')", [`r${i}`, "x".repeat(50000)]);
    db.run("INSERT INTO requestDetails(id, timestamp, data) VALUES(?, 'now', ?)", [`d${i}`, "x".repeat(50000)]);
  }
});
afterEach(() => {
  db.close();
  delete global._dbAdapter;
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

it("saves a private full copy, clears the history, keeps statistics and settings", () => {
  const { status, stderr } = run();
  expect(status, stderr).toBe(0);

  const [name] = copies();
  const file = path.join(dir, "backups", name);
  const copy = new DatabaseSync(file, { readOnly: true });
  for (const [table, rows] of Object.entries({ requestAudit: 50, requestDetails: 50, usageHistory: 1, usageDaily: 1, apiKeys: 1 })) expect(count(copy, table)).toBe(rows);
  copy.close();
  if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);

  // Seen through the connection that was open all along.
  const left = (table) => Number(db.get(`SELECT COUNT(*) AS c FROM ${table}`).c);
  expect(["requestAudit", "requestDetails", "usageHistory", "usageDaily", "apiKeys"].map(left)).toEqual([0, 0, 1, 1, 1]);

  // History can be written again and is protected again.
  db.run("INSERT INTO requestAudit(requestId, timestamp, endpoint, request, status) VALUES('new', 'now', '/v1/x', '\"hi\"', 'success')");
  db.run("INSERT INTO requestDetails(id, timestamp, data) VALUES('new', 'now', '{}')");
  expect(() => db.run("DELETE FROM requestAudit")).toThrow(/cannot be deleted/);
  expect(() => db.run("DELETE FROM requestDetails")).toThrow(/cannot be deleted/);
});

it("loses no record written while it runs", async () => {
  const child = spawn(process.execPath, [SCRIPT], { env: { ...process.env, DATA_DIR: dir } });
  let code = null;
  const done = once(child, "exit").then(([c]) => { code = c; });
  let n = 0;
  while (code === null) {
    // A streamed call is stored twice: when it starts and when it ends.
    if (n) db.run("UPDATE requestDetails SET data = 'done' WHERE id = ?", [`live${n - 1}`]);
    if (n && !db.get("SELECT 1 AS x FROM requestDetails WHERE id = ?", [`live${n - 1}`])) db.run("INSERT INTO requestDetails(id, timestamp, data) VALUES(?, 'now', 'done')", [`live${n - 1}`]);
    db.run("INSERT INTO requestDetails(id, timestamp, data) VALUES(?, 'now', 'started')", [`live${n++}`]);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  await done;
  expect(code).toBe(0);
  const copy = new DatabaseSync(path.join(dir, "backups", copies()[0]), { readOnly: true });
  const saved = (id) => copy.prepare("SELECT data FROM requestDetails WHERE id = ?").get(id)?.data;
  const lost = Array.from({ length: n - 1 }, (_, i) => `live${i}`)
    .filter((id) => ![saved(id), db.get("SELECT data FROM requestDetails WHERE id = ?", [id])?.data].includes("done"));
  copy.close();
  expect(n).toBeGreaterThan(5);
  expect(lost).toEqual([]);
});

it("make clear shrinks the file and keeps every record, also ones written meanwhile", async () => {
  const size = () => fs.statSync(path.join(dir, "db", "data.sqlite")).size;
  expect(run().status).toBe(0);
  const before = size();

  const child = spawn(process.execPath, [CLEAR], { env: { ...process.env, DATA_DIR: dir } });
  let code = null;
  const done = once(child, "exit").then(([c]) => { code = c; });
  let n = 0;
  for (; code === null; n++) {
    db.run("INSERT INTO requestDetails(id, timestamp, data) VALUES(?, 'now', '{}')", [`live${n}`]);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  await done;
  expect(code).toBe(0);
  expect(size()).toBeLessThan(before / 2);
  const left = (table) => Number(db.get(`SELECT COUNT(*) AS c FROM ${table}`).c);
  expect(["requestDetails", "usageHistory", "usageDaily", "apiKeys"].map(left)).toEqual([n, 1, 1, 1]);
  expect(() => db.run("DELETE FROM requestDetails")).toThrow(/cannot be deleted/);
});

it("deletes nothing when the copy cannot be made", () => {
  fs.writeFileSync(path.join(dir, "backups"), "not a folder");
  expect(run().status).toBe(1);
  expect(Number(db.get("SELECT COUNT(*) AS c FROM requestAudit").c)).toBe(50);
  expect(Number(db.get("SELECT COUNT(*) AS c FROM requestDetails").c)).toBe(50);
});

it.each([["backup", SCRIPT], ["clear", CLEAR]])("make %s stops without creating anything when there is no database", (_, script) => {
  fs.mkdirSync(path.join(dir, "empty"));
  const { status } = spawnSync(process.execPath, [script], { env: { ...process.env, DATA_DIR: path.join(dir, "empty") } });
  expect(status).toBe(1);
  expect(fs.readdirSync(path.join(dir, "empty"))).toEqual([]);
});
