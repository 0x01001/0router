import { getAdapterSync } from "./driver.js";
import { DATA_FILE } from "./paths.js";
import { createWorkerQueue } from "../workerQueue.js";

const WORKER_DRIVERS = ["node:sqlite", "better-sqlite3", "bun:sqlite"];
// A thread inside SQLite cannot be stopped and would keep the process from ending: wait for a lock in short steps.
const LOCK_STEP_MS = 250;
/** Records one writer may hold. Callers bound the size of each. */
export const MAX_WAITING = 10000;

const writers = [];
// Set when the process ends. Workers must be out of SQLite by then: an error it raises in a dying thread
// aborts the whole process.
const stopping = new Int32Array(new SharedArrayBuffer(4));

// Static worker source travels with the standalone Next bundle. Never interpolate request data.
// SQLite messages name tables and columns, never values, so they may go back to the log.
const buildSource = (createStore) => `
  const { parentPort, workerData } = require('node:worker_threads');
  const { file, driver, lockWait, lockStep, stopping } = workerData;
  const Database = driver === 'node:sqlite' ? require('node:sqlite').DatabaseSync
    : driver === 'bun:sqlite' ? require('bun:sqlite').Database : require('better-sqlite3');
  const raw = new Database(file);
  raw.exec('PRAGMA busy_timeout=' + lockStep + '; PRAGMA synchronous=NORMAL');
  const statements = new Map();
  const statement = sql => statements.get(sql) ?? statements.set(sql, raw.prepare(sql)).get(sql);
  function begin() {
    const giveUp = performance.now() + lockWait;
    for (;;) {
      try {
        return raw.exec('BEGIN IMMEDIATE');
      } catch (error) {
        if (!error.message.includes('is locked') || performance.now() >= giveUp || Atomics.load(stopping, 0)) throw error;
        Atomics.wait(stopping, 0, 0, 20); // never a busy loop, even if SQLite refuses at once
      }
    }
  }
  const save = (${createStore})({
    get: (sql, params = []) => statement(sql).get(...params),
    run: (sql, params = []) => statement(sql).run(...params),
    transaction(fn) {
      begin();
      try {
        const result = fn();
        raw.exec('COMMIT');
        return result;
      } catch (error) {
        try { raw.exec('ROLLBACK'); } catch {}
        throw error;
      }
    },
  });
  parentPort.on('message', record => {
    let result;
    try { result = { saved: save(record) }; } catch (error) { result = { error: error.message }; }
    parentPort.postMessage({ result });
  });
`;

/**
 * Returns `write(db, record)`, which stores records in order on a worker with its own connection. It resolves
 * with the store's answer once committed, and rejects when the record could not be stored.
 *
 * `createStore(db)` returns the function that stores one record in one `db.transaction`. The worker runs it from
 * its source text: no imports, no names from outside. Storing a record twice must change nothing: `saveWaiting`
 * may write one that the worker is writing too.
 */
export function createDbWriter(createStore, { lockWait, waiting = new Set() }) {
  let queue;
  let workerFailed = false;

  function startQueue(driver) {
    if (writers.length === 0) {
      // Before the adapter's own handlers, which close the database and exit.
      process.prependListener("SIGINT", saveWaiting);
      process.prependListener("SIGTERM", saveWaiting);
      process.on("exit", saveWaiting);
    }
    writers.push({ createStore, waiting });
    // No rest: the time a write takes is mostly spent waiting for the lock.
    return createWorkerQueue(buildSource(createStore), { file: DATA_FILE, driver, lockWait, lockStep: LOCK_STEP_MS, stopping }, { rest: false });
  }

  return async function write(db, record) {
    // sql.js owns an in-memory DB: a second copy must never write to its file.
    if (workerFailed || !WORKER_DRIVERS.includes(db.driver)) return createStore(db)(record);
    if (waiting.size >= MAX_WAITING) throw new Error("Write queue is full");
    waiting.add(record);
    try {
      queue ??= startQueue(db.driver);
      const { saved, error } = await queue(record);
      if (error) throw new Error(error);
      return saved;
    } catch (error) {
      if (error.message !== "Worker stopped") throw error;
      if (!workerFailed) console.warn("[writerWorker] The worker stopped; writing on the main thread from now on");
      workerFailed = true;
      return createStore(db)(record);
    } finally {
      waiting.delete(record);
    }
  };
}

/** Last chance before the process ends: waits for a lock once, not once per record, and never tries again. */
export function saveWaiting() {
  let left = writers.reduce((sum, { waiting }) => sum + waiting.size, 0);
  if (left === 0) return;
  Atomics.store(stopping, 0, 1);
  let failure;
  try {
    const db = getAdapterSync();
    const saved = db.transaction(() => {
      let done = 0;
      for (const { createStore, waiting } of writers) {
        const save = createStore(db);
        for (const record of waiting) {
          try { save(record); done++; } catch (error) { failure = error; }
        }
      }
      return done;
    });
    left -= saved;
  } catch (error) {
    failure = error;
    // The adapter's closing checkpoint would wait for the same lock all over again.
    try { getAdapterSync().exec("PRAGMA busy_timeout=0"); } catch { /* Closed already. */ }
  }
  for (const { waiting } of writers) waiting.clear();
  if (left > 0) console.error(`[writerWorker] ${left} record(s) not saved before exit:`, failure);
}
