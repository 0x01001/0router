// The audit worker writes to the same file from its own thread: a write on the request thread must wait, not fail.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { createNodeSqliteAdapter } from '@/lib/db/adapters/nodeSqliteAdapter.js';

// Same driver on both sides, like the audit worker: two SQLite libraries in one process ignore each other's locks.
const HOLDER = `
  const { parentPort, workerData: { file, driver, lib } } = require('node:worker_threads');
  const db = new (driver === 'node:sqlite' ? require('node:sqlite').DatabaseSync : require(lib))(file);
  db.exec('BEGIN IMMEDIATE; UPDATE t SET v = v + 1');
  parentPort.postMessage('locked');
  setTimeout(() => { db.exec('COMMIT'); db.close(); }, 100);`;
const require = createRequire(new URL('../../package.json', import.meta.url));
const nodeSqlite = (() => { try { return !!require('node:sqlite'); } catch { return false; } })();
const better = await import('@/lib/db/adapters/betterSqliteAdapter.js').then(m => {
  m.createBetterSqliteAdapter(':memory:').close();
  return m.createBetterSqliteAdapter;
}).catch(() => null);

describe.each([['node:sqlite', nodeSqlite && createNodeSqliteAdapter], ['better-sqlite3', better]])('%s', (driver, open) => {
  let dir, db;
  beforeEach(async ctx => {
    if (!open) return ctx.skip();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-contention-'));
    db = await open(path.join(dir, 'data.sqlite'));
    db.exec('CREATE TABLE t(v INTEGER); INSERT INTO t VALUES (0)');
  });
  afterEach(() => {
    db?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['a read-then-write transaction', () => db.transaction(() => {
      const { v } = db.get('SELECT v FROM t');
      db.run('UPDATE t SET v = ?', [v + 10]);
    })],
    ['a single statement', () => db.run('UPDATE t SET v = v + 10')],
  ])('%s waits for another writer', async (__, write) => {
    const worker = new Worker(HOLDER, { eval: true, workerData: {
      file: path.join(dir, 'data.sqlite'), driver, lib: driver === 'node:sqlite' ? null : require.resolve(driver),
    } });
    await once(worker, 'message');
    write();
    expect(db.get('SELECT v FROM t').v).toBe(11);
    await worker.terminate();
  });

  it('still nests, and rolls back only what failed', () => {
    db.transaction(() => {
      db.run('UPDATE t SET v = 1');
      expect(() => db.transaction(() => { db.run('UPDATE t SET v = 2'); throw new Error('inner'); })).toThrow('inner');
      expect(db.get('SELECT v FROM t').v).toBe(1);
    });
    expect(() => db.transaction(() => { db.run('UPDATE t SET v = 3'); throw new Error('outer'); })).toThrow('outer');
    expect(db.get('SELECT v FROM t').v).toBe(1);
    db.transaction(() => db.run('UPDATE t SET v = 4'));
    expect(db.get('SELECT v FROM t').v).toBe(4);
  });
});
