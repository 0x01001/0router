// Usage is written by a worker: a locked database must not stop the event loop, lose a row or lift a key's limit.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqlJsAdapter } from "@/lib/db/adapters/sqljsAdapter.js";

const KEY = "sk-machine-aaaaaa-11111111";
const at = (i) => new Date(Date.UTC(2026, 0, 5, 12, 0, 0, i)).toISOString();
const usage = (i, extra = {}) => ({
  timestamp: at(i), provider: "openai", model: "gpt-4", connectionId: "c1", apiKey: KEY, endpoint: "/v1/chat/completions", status: "success",
  tokens: { prompt_tokens: 10, completion_tokens: 5, cached_tokens: 2 }, ...extra,
});

let dir, db, others;
const load = async () => {
  vi.resetModules();
  global._dbAdapter = undefined;
  const repo = await import("@/lib/db/index.js");
  await repo.initDb();
  db = await (await import("@/lib/db/driver.js")).getAdapter();
  return repo;
};
const connect = () => {
  const other = new DatabaseSync(path.join(dir, "db", "data.sqlite"));
  others.push(other);
  return other;
};
const count = () => db.get("SELECT COUNT(*) AS n FROM usageHistory").n;
const lifetime = () => Number(db.get("SELECT value FROM _meta WHERE key = 'totalRequestsLifetime'")?.value ?? 0);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-worker-"));
  process.env.DATA_DIR = dir;
  others = [];
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  for (const other of others) other.close();
  db?.close();
  global._dbAdapter = undefined;
  global._pendingUsage?.clear();
  vi.doUnmock("@/lib/workerQueue.js");
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.DATA_DIR;
});

describe("usage writes", () => {
  // Longer than the 5 s other writers wait: the worker can wait for as long as it takes.
  it("leave the event loop free while the database is locked, then all land with their totals", async () => {
    const repo = await load();
    await repo.saveRequestUsage(usage(0)); // starts the worker
    const other = connect();
    other.exec("BEGIN IMMEDIATE");
    setTimeout(() => other.exec("ROLLBACK"), 6000);
    let last = performance.now(), longest = 0;
    const timer = setInterval(() => { longest = Math.max(longest, performance.now() - last); last = performance.now(); }, 5);
    await Promise.all([1, 2, 3].map((i) => repo.saveRequestUsage(usage(i))));
    clearInterval(timer);
    expect(Math.max(longest, performance.now() - last)).toBeLessThan(500);
    expect(count()).toBe(4);
    expect(lifetime()).toBe(4);
    expect(JSON.parse(db.get("SELECT data FROM usageDaily").data)).toMatchObject({ requests: 4, promptTokens: 40, completionTokens: 20, cachedTokens: 8 });
  }, 20000);

  it("count towards the key's limit before they are stored", async () => {
    const repo = await load();
    await repo.saveRequestUsage(usage(0));
    const other = connect();
    other.exec("BEGIN IMMEDIATE");
    const saved = Promise.all([repo.saveRequestUsage(usage(1)), repo.saveRequestUsage(usage(2, { apiKey: "sk-other" }))]);
    setTimeout(() => other.exec("ROLLBACK"), 300);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(count()).toBe(1);
    expect((await repo.getApiKeyPeriodUsage(KEY, "never")).tokens).toBe(30);
    expect((await repo.getApiKeyPeriodUsage(KEY, "daily", new Date(at(0)))).tokens).toBe(30);
    expect((await repo.getApiKeyPeriodUsage(KEY, "daily", new Date(Date.parse(at(0)) + 2 * 86400000))).tokens).toBe(0);
    await saved;
    expect((await repo.getApiKeyPeriodUsage(KEY, "never")).tokens).toBe(30);
  }, 20000);

  it("report a failed write to callers that ask, and store nothing of it", async () => {
    const repo = await load();
    db.exec("ALTER TABLE usageDaily RENAME TO hidden");
    await expect(repo.saveRequestUsage(usage(1), { throwOnError: true })).rejects.toThrow("no such table: usageDaily");
    await expect(repo.saveRequestUsage(usage(2))).resolves.toBeUndefined();
    db.exec("ALTER TABLE hidden RENAME TO usageDaily");
    expect(count()).toBe(0);
    await repo.saveRequestUsage(usage(3), { throwOnError: true });
    expect(count()).toBe(1);
  });

  it("store the same rows and totals through the worker as on the sql.js main thread", async () => {
    const entries = [
      usage(1), usage(1), // same call twice
      usage(2, { usageCallId: "u1", requestId: "r1", meta: { a: 1 } }), usage(3, { usageCallId: "u1" }),
      usage(4, { endpoint: null }), usage(4), // the endpoint is filled in later
      usage(5, { apiKey: undefined, connectionId: undefined, provider: undefined, model: undefined, tokens: { input_tokens: 3, output_tokens: 4 } }),
      usage(6, { apiKey: ` ${KEY} `, tokens: undefined }),
    ];
    const dump = async (repo) => {
      for (const entry of entries) await repo.saveRequestUsage(structuredClone(entry), { throwOnError: true });
      return [db.all("SELECT * FROM usageHistory ORDER BY id"), db.all("SELECT * FROM usageDaily"), lifetime()].map((v) => JSON.parse(JSON.stringify(v)));
    };
    const worker = await dump(await load());
    expect(db.driver).toBe("node:sqlite");
    expect(worker[0]).toHaveLength(5);

    const tables = db.all("SELECT sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
    db.close();
    const file = path.join(dir, "sqljs.sqlite");
    vi.resetModules();
    global._dbAdapter = { instance: await createSqlJsAdapter(file), initPromise: null, logged: true };
    db = global._dbAdapter.instance;
    for (const { sql } of tables) db.exec(sql);
    expect(await dump(await import("@/lib/db/index.js"))).toEqual(worker);
  });

  it("go to the main thread when the worker cannot run", async () => {
    let started = 0;
    vi.doMock("@/lib/workerQueue.js", () => ({
      createWorkerQueue: () => async () => { started++; throw new Error("Worker stopped"); },
    }));
    const repo = await load();
    for (const i of [1, 2, 3]) await repo.saveRequestUsage(usage(i), { throwOnError: true });
    expect(count()).toBe(3);
    expect(started).toBe(1);
    expect(console.warn).toHaveBeenCalledOnce();
  });

  it("still waiting when the process ends are written then, once", async () => {
    let answer;
    vi.doMock("@/lib/workerQueue.js", () => ({ createWorkerQueue: () => () => new Promise((resolve) => { answer ??= resolve; }) }));
    const repo = await load();
    const { saveWaiting } = await import("@/lib/db/writerWorker.js");
    void repo.saveRequestUsage(usage(1));
    void repo.saveRequestUsage(usage(2));
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(count()).toBe(0);
    saveWaiting();
    saveWaiting();
    expect(count()).toBe(2);
    expect(lifetime()).toBe(2);
  });

  it("stop queueing when too many wait, so a database that never answers cannot fill the memory", async () => {
    vi.doMock("@/lib/workerQueue.js", () => ({ createWorkerQueue: () => () => new Promise(() => {}) }));
    const repo = await load();
    const { writeUsage } = await import("@/lib/db/repos/usageWriter.js");
    const { MAX_WAITING } = await import("@/lib/db/writerWorker.js");
    for (let i = 0; i < MAX_WAITING; i++) void writeUsage(db, { apiKey: "sk-x", timestamp: at(0), cost: 0, promptTokens: 1, completionTokens: 0 });
    await expect(repo.saveRequestUsage(usage(1), { throwOnError: true })).rejects.toThrow("queue is full");
  });
});
