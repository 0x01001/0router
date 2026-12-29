// requestDetails write queue: bounded, sanitized before enqueue, isolates bad rows,
// retries on its own backoff timer, drops explicitly after the retry cap.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const state = vi.hoisted(() => ({ rows: new Map(), failAll: false, badIds: new Set(), badRuns: 0, transactions: 0, unavailable: null, lockWait: 5000, lockWaits: [] }));

vi.mock("@/lib/db/driver.js", () => ({
  getAdapter: async () => ({
    transaction(fn) {
      state.transactions += 1;
      state.lockWaits.push(state.lockWait);
      const snapshot = new Map(state.rows);
      try { return fn(); } catch (e) { state.rows = snapshot; throw e; }
    },
    exec(sql) { state.lockWait = Number(/^PRAGMA busy_timeout = (\d+)$/.exec(sql)[1]); },
    run(_sql, params) {
      if (state.failAll) throw new Error("db down");
      const error = state.unavailable?.();
      if (error) throw error;
      if (state.badIds.has(params[0])) { state.badRuns += 1; throw new Error("bad row"); }
      state.rows.set(params[0], params[6]);
    },
  }),
}));

vi.mock("@/lib/db/repos/settingsRepo.js", () => ({
  getSettings: async () => ({
    enableObservability: true,
    observabilityBatchSize: 5,
    observabilityFlushIntervalMs: 10 * 60 * 1000,
  }),
}));

let repo;

beforeEach(async () => {
  state.rows = new Map();
  state.failAll = false;
  state.badIds = new Set();
  state.badRuns = 0;
  state.transactions = 0;
  state.unavailable = null;
  state.lockWait = 5000;
  state.lockWaits = [];
  // The filter worker rests between jobs: let the fake clock follow the real one.
  vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 1 });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.resetModules();
  repo = await import("@/lib/db/repos/requestDetailsRepo.js");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const detail = (id, extra = {}) => ({ id, provider: "openai", model: "gpt-4", status: "ok", request: { id }, ...extra });

describe("requestDetails write queue", () => {
  it("isolates a bad row, keeps healthy rows, retries without new writes, drops after the cap", async () => {
    const { flush, bufferSize, limits } = repo.__test__;
    state.badIds.add("bad");
    for (const id of ["a", "bad", "c"]) await repo.saveRequestDetail(detail(id));
    await flush();

    expect([...state.rows.keys()].sort()).toEqual(["a", "c"]);
    expect(bufferSize()).toBe(1);

    const runsBefore = state.badRuns;
    await vi.advanceTimersByTimeAsync(limits.RETRY_BASE_MS);
    expect(state.badRuns).toBeGreaterThan(runsBefore); // backoff timer fired on its own

    await vi.advanceTimersByTimeAsync(limits.RETRY_MAX_MS * limits.MAX_ATTEMPTS);
    expect(bufferSize()).toBe(0);
    expect(state.rows.has("bad")).toBe(false);
    expect(console.error.mock.calls.some(([msg]) => String(msg).includes("Dropping request detail bad"))).toBe(true);

    // Queue is healthy again after the drop.
    await repo.saveRequestDetail(detail("d"));
    await flush();
    expect(state.rows.has("d")).toBe(true);
  });

  it("keeps rows through a DB outage and writes them once it recovers", async () => {
    const { flush, bufferSize, limits } = repo.__test__;
    state.failAll = true;
    await repo.saveRequestDetail(detail("x"));
    await repo.saveRequestDetail(detail("y"));
    await flush();
    expect(state.rows.size).toBe(0);
    expect(bufferSize()).toBe(2);

    state.failAll = false;
    await vi.advanceTimersByTimeAsync(limits.RETRY_BASE_MS);
    expect([...state.rows.keys()].sort()).toEqual(["x", "y"]);
    expect(bufferSize()).toBe(0);
  });

  // Waiting for a lock blocks the event loop for up to busy_timeout, once per transaction.
  it.each([
    ["node:sqlite lock", { code: "ERR_SQLITE_ERROR", errcode: 5 }],
    ["node:sqlite lock, extended code", { code: "ERR_SQLITE_ERROR", errcode: 517 }],
    ["node:sqlite full disk", { code: "ERR_SQLITE_ERROR", errcode: 13 }],
    ["better-sqlite3 and Bun lock", { code: "SQLITE_BUSY" }],
    ["better-sqlite3 lock, extended code", { code: "SQLITE_BUSY_SNAPSHOT" }],
    ["table lock", { code: "SQLITE_LOCKED" }],
    ["better-sqlite3 and Bun full disk", { code: "SQLITE_FULL" }],
  ])("tries a database that is unavailable once per flush, then writes every row in order: %s", async (_name, fields) => {
    const { flush, bufferSize, limits } = repo.__test__;
    const ids = Array.from({ length: 12 }, (_, i) => `r${i}`);
    state.unavailable = () => Object.assign(new Error("unavailable"), fields);
    for (const id of ids) await repo.saveRequestDetail(detail(id));
    await flush();
    state.transactions = 0;
    await flush();
    expect(state.transactions).toBe(1);
    expect(bufferSize()).toBe(12);

    state.unavailable = null;
    await vi.advanceTimersByTimeAsync(limits.RETRY_MAX_MS);
    expect([...state.rows.keys()]).toEqual(ids);
    expect(bufferSize()).toBe(0);
  });

  it("stops writing row by row as soon as the database gets locked", async () => {
    const { flush, bufferSize, limits } = repo.__test__;
    state.badIds.add("bad");
    for (const id of ["a", "bad", "c", "d"]) await repo.saveRequestDetail(detail(id));
    // Locked from the second transaction on: the first one failed because of the bad row.
    state.unavailable = () => (state.transactions > 1 ? Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }) : null);
    await flush();
    expect(state.transactions).toBe(2);
    expect(bufferSize()).toBe(4);

    state.unavailable = null;
    await vi.advanceTimersByTimeAsync(limits.RETRY_BASE_MS);
    expect([...state.rows.keys()]).toEqual(["a", "c", "d"]);
  });

  it("waits at most 50 ms for a lock and gives every other writer its 5 s back, whatever fails", async () => {
    const { flush } = repo.__test__;
    state.badIds.add("bad");
    for (const id of ["a", "bad", "c"]) await repo.saveRequestDetail(detail(id));
    await flush();
    expect(state.lockWaits).toEqual([50, 50, 50, 50]); // the batch, then each row
    expect(state.lockWait).toBe(5000);

    state.unavailable = () => Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    await flush();
    expect(state.lockWaits.slice(4)).toEqual([50]);
    expect(state.lockWait).toBe(5000);
  });

  it("goes on by itself with the rows behind a batch it gave up", async () => {
    const { flush, bufferSize, limits } = repo.__test__;
    state.unavailable = () => Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    for (let i = 0; i < 7; i++) await repo.saveRequestDetail(detail(`r${i}`)); // the 5th save starts the first flush
    for (let i = 0; i < limits.MAX_ATTEMPTS; i++) await flush();
    expect(bufferSize()).toBe(2);

    state.unavailable = null;
    await vi.advanceTimersByTimeAsync(limits.RETRY_MAX_MS);
    expect([...state.rows.keys()]).toEqual(["r5", "r6"]);
    expect(bufferSize()).toBe(0);
  });

  it("bounds the queue during an outage by evicting the oldest rows", async () => {
    const { bufferSize, limits } = repo.__test__;
    state.failAll = true;
    const total = limits.MAX_BUFFER_ITEMS + 5;
    for (let i = 0; i < total; i++) await repo.saveRequestDetail(detail(`d-${i}`));
    expect(bufferSize()).toBeLessThanOrEqual(limits.MAX_BUFFER_ITEMS);

    state.failAll = false;
    await vi.advanceTimersByTimeAsync(limits.RETRY_MAX_MS);
    expect(bufferSize()).toBe(0);
    expect(state.rows.has(`d-${total - 1}`)).toBe(true);
    expect(state.rows.has("d-0")).toBe(false);
  });

  it("keeps the last save of a record when both are filtered back to back", async () => {
    await repo.saveRequestDetail(detail("warm")); // loads the config
    await Promise.all(["streaming", "done"].map((content) => repo.saveRequestDetail(detail("s", { response: { content } }))));
    await repo.__test__.flush();
    expect(JSON.parse(state.rows.get("s")).response.content).toBe("done");
  });

  it("bounds what waits for the filter and recovers once it drains", async () => {
    const { flush, limits } = repo.__test__;
    await repo.saveRequestDetail(detail("warm")); // loads the config
    const content = "x".repeat(limits.MAX_FILTER_BYTES / 8);
    await Promise.all(Array.from({ length: 11 }, (_, i) => repo.saveRequestDetail(detail(`b${i}`, { request: { content } }))));
    await flush();
    expect([...state.rows.keys()]).toEqual(["warm", ...Array.from({ length: 8 }, (_, i) => `b${i}`)]);
    expect(console.error).toHaveBeenCalledTimes(3);

    await repo.saveRequestDetail(detail("later"));
    await flush();
    expect(state.rows.has("later")).toBe(true);
  });

  it("keeps the figures of a record too large to filter, without its bodies", async () => {
    const content = "x".repeat(repo.__test__.limits.MAX_RECORD_BYTES);
    await repo.saveRequestDetail(detail("big", { request: { content }, tokens: { prompt_tokens: 7 }, response: { content: "ok" } }));
    await repo.__test__.flush();
    const omitted = { omitted: "too_large" };
    expect(JSON.parse(state.rows.get("big"))).toMatchObject({
      id: "big", tokens: { prompt_tokens: 7 }, request: omitted, response: omitted,
    });
  });

  it("still records a detail that carries a value structured clone refuses", async () => {
    await repo.saveRequestDetail(detail("f", { request: { id: "f", transform() {} } }));
    await repo.__test__.flush();
    expect(JSON.parse(state.rows.get("f")).request).toEqual({ id: "f" });
  });

  it("masks the caller's gateway key wherever it was typed and never stores it as a field", async () => {
    const key = "gateway-key-without-a-known-shape";
    await repo.saveRequestDetail(detail("k", {
      request: { text: `is ${key} valid?` },
      response: { result: "fail", error: `bad key ${key}` },
      pxpipe: { note: key },
    }), key);
    await repo.__test__.flush();
    const stored = state.rows.get("k");
    expect(stored).not.toContain(key);
    expect(JSON.parse(stored).response.error).toBe("bad key [REDACTED]");
  });

  it("still records and masks a call made without a gateway key", async () => {
    await repo.saveRequestDetail(detail("nokey", { response: { error: "token=abc1" } }), null);
    await repo.__test__.flush();
    expect(JSON.parse(state.rows.get("nokey") ?? "{}").response).toEqual({ error: "token=[REDACTED]" });
  });

  it("strips credentials and inline media before the row is queued", async () => {
    const media = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk";
    await repo.saveRequestDetail(detail("s", {
      request: {
        headers: { authorization: "Bearer sk-secret-header", "content-type": "application/json" },
        body: {
          api_key: "sk-secret-body",
          messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${media}` } }] }],
        },
      },
    }));
    await repo.__test__.flush();

    const stored = state.rows.get("s");
    expect(stored).toBeTruthy();
    expect(stored).not.toContain("sk-secret");
    expect(stored).not.toContain(media);
  });
});
