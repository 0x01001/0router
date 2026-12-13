// keepLaterLocks runs the "never shorten a lock" check inside the repo transaction,
// so two concurrent 429 writes can't let a shorter lock win.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanupTempDb } from "./cleanupTempDb.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-keep-later-locks-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
});

afterAll(() => {
  cleanupTempDb(tempDir);
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("updateProviderConnection keepLaterLocks", () => {
  it("concurrent writes keep the later lock whatever the order", async () => {
    const conn = await db.createProviderConnection({ provider: "codex", authType: "oauth", name: "a", accessToken: "t" });
    const weekly = new Date(Date.now() + 7 * 24 * 3600e3).toISOString();
    const fiveHour = new Date(Date.now() + 5 * 3600e3).toISOString();
    await Promise.all([
      db.updateProviderConnection(conn.id, { modelLock___all: weekly }, { keepLaterLocks: true }),
      db.updateProviderConnection(conn.id, { modelLock___all: fiveHour }, { keepLaterLocks: true }),
    ]);
    expect((await db.getProviderConnectionById(conn.id)).modelLock___all).toBe(weekly);
  });

  it("still extends a lock, and clears with null; without the option it overwrites", async () => {
    const conn = await db.createProviderConnection({ provider: "codex", authType: "oauth", name: "b", accessToken: "t" });
    const soon = new Date(Date.now() + 3600e3).toISOString();
    const later = new Date(Date.now() + 9 * 3600e3).toISOString();
    await db.updateProviderConnection(conn.id, { modelLock___all: soon }, { keepLaterLocks: true });
    await db.updateProviderConnection(conn.id, { modelLock___all: later }, { keepLaterLocks: true });
    expect((await db.getProviderConnectionById(conn.id)).modelLock___all).toBe(later);

    await db.updateProviderConnection(conn.id, { modelLock___all: soon });
    expect((await db.getProviderConnectionById(conn.id)).modelLock___all).toBe(soon);

    await db.updateProviderConnection(conn.id, { modelLock___all: null }, { keepLaterLocks: true });
    expect((await db.getProviderConnectionById(conn.id)).modelLock___all ?? null).toBeNull();
  });
});
