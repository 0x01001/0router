// requestDetails writes on the main thread: a lock held elsewhere must not stop the event loop for busy_timeout.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createNodeSqliteAdapter } from "@/lib/db/adapters/nodeSqliteAdapter.js";
import { createSqlJsAdapter, journalPath } from "@/lib/db/adapters/sqljsAdapter.js";
import { TABLES, buildCreateTableSql } from "@/lib/db/schema.js";

const state = vi.hoisted(() => ({ db: null }));
vi.mock("@/lib/db/driver.js", () => ({ getAdapter: async () => state.db }));
vi.mock("@/lib/db/repos/settingsRepo.js", () => ({
  getSettings: async () => ({ enableObservability: true, observabilityBatchSize: 100, observabilityFlushIntervalMs: 10 * 60 * 1000 }),
}));

let dir, file, repo;
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "details-lock-"));
  file = path.join(dir, "data.sqlite");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.resetModules();
  repo = await import("@/lib/db/repos/requestDetailsRepo.js");
});
afterEach(() => {
  state.db.close();
  fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const open = async (create) => {
  state.db = await create(file);
  state.db.exec(buildCreateTableSql("requestDetails", TABLES.requestDetails));
};
const save = (id) => repo.saveRequestDetail({ id, provider: "p", model: "m", status: "ok", request: { id } });
const stored = () => state.db.all("SELECT id FROM requestDetails ORDER BY rowid").map((row) => row.id);
const lockWait = () => Object.values(state.db.get("PRAGMA busy_timeout"))[0];

it("gives up quickly while another connection holds the lock, and leaves the 5 s wait to other writers", async () => {
  await open(createNodeSqliteAdapter);
  const { DatabaseSync } = await import("node:sqlite");
  const other = new DatabaseSync(file);
  try {
    other.exec("BEGIN IMMEDIATE");
    for (const id of ["a", "b", "c"]) await save(id);
    const started = performance.now();
    await repo.__test__.flush();
    expect(performance.now() - started).toBeLessThan(1000);
    expect(repo.__test__.bufferSize()).toBe(3);
    expect(lockWait()).toBe(5000);

    other.exec("ROLLBACK");
    await repo.__test__.flush();
    expect(stored()).toEqual(["a", "b", "c"]);
    expect(lockWait()).toBe(5000);
  } finally {
    other.close();
  }
}, 30000);

it("writes no lock setting to the sql.js journal", async () => {
  await open(createSqlJsAdapter);
  await save("a");
  await repo.__test__.flush();
  expect(stored()).toEqual(["a"]);
  const journal = fs.readFileSync(journalPath(file), "utf8");
  expect(journal).toContain("INSERT INTO requestDetails");
  expect(journal).not.toContain("busy_timeout");
});
