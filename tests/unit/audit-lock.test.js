// A locked database must not cost request history: audits wait for the lock, within a fixed amount of memory.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const KEY = 'test-credential';
let hasBetterSqlite = true;
try { new (createRequire(import.meta.url)('better-sqlite3'))(':memory:').close(); } catch { hasBetterSqlite = false; }
let dir, file, db, other;
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-lock-'));
  file = path.join(dir, 'db', 'data.sqlite');
  vi.stubEnv('DATA_DIR', dir);
  delete global._dbAdapter;
  vi.resetModules();
  db = await (await import('@/lib/db/driver.js')).getAdapter();
  db.run(`INSERT INTO apiKeys(id,key,name,createdAt) VALUES ('k',?,'translate','now')`, [KEY]);
  other = new DatabaseSync(file);
});
afterEach(() => {
  vi.doUnmock('@/lib/workerQueue.js');
  vi.doUnmock('@/lib/auditFilter.js');
  vi.restoreAllMocks();
  other.close();
  db.close();
  delete global._dbAdapter;
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});
const rows = () => db.all('SELECT * FROM requestAudit ORDER BY rowid');
const fields = (requestId, request = 'ế😀', response = { result: 'success' }) => (
  { requestId, timestamp: '2026-01-05T12:00:00.000Z', endpoint: '/v1/x', request, response, status: 'success', httpStatus: 200 });

it('keeps every request made while the database is locked, however many', async () => {
  const { withRequestAudit, drainRequestAudits } = await import('@/lib/requestAudit.js');
  const { recordUserText } = await import('@/lib/auditPayload.js');
  const send = async (i) => {
    const req = new Request('http://localhost/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${KEY}` }, body: `{"prompt":"n${i}"}` });
    const res = await withRequestAudit(req, async () => {
      const got = await req.json();
      recordUserText(req, got);
      return Response.json({ got });
    });
    return res.json();
  };
  await send(0);
  await drainRequestAudits();
  other.exec('BEGIN IMMEDIATE');
  const started = performance.now();
  for (let i = 1; i <= 60; i++) expect(await send(i)).toEqual({ got: { prompt: `n${i}` } });
  expect(performance.now() - started).toBeLessThan(1500); // replies do not wait for the history
  await new Promise(resolve => setTimeout(resolve, 2500));
  expect(rows()).toHaveLength(1);
  other.exec('ROLLBACK');
  await drainRequestAudits();
  expect(rows().map(r => r.request)).toEqual(Array.from({ length: 61 }, (_, i) => `"n${i}"`));
  expect(rows().every(r => r.apiKeyId === 'k' && r.apiKeyName === 'translate' && r.status === 'success')).toBe(true);
}, 20000);

it('drops only the texts, never the record, once 64 MB wait for the database', async () => {
  const { saveCompletedAudit } = await import('@/lib/db/repos/auditWriter.js');
  await saveCompletedAudit(KEY, fields('first'));
  other.exec('BEGIN IMMEDIATE');
  const body = 'x'.repeat(1_000_000 - 5);
  const saved = Array.from({ length: 70 }, (_, i) => saveCompletedAudit(KEY, fields(`r${i}`, body, { result: 'fail', error: 'small' })));
  await new Promise(resolve => setTimeout(resolve, 200));
  other.exec('ROLLBACK');
  await Promise.all(saved);
  const stored = rows().slice(1);
  expect(stored.map(r => r.requestId)).toEqual(Array.from({ length: 70 }, (_, i) => `r${i}`));
  expect(stored.filter(r => r.request === `"${body}"` && r.response === '{"result":"fail","error":"small"}')).toHaveLength(67);
  expect(stored.filter(r => r.request === '{"omitted":"overloaded"}' && r.response === '{"result":"fail"}')).toHaveLength(3);

  // The memory was given back.
  await saveCompletedAudit(KEY, fields('next', body));
  expect(rows().at(-1).request).toBe(`"${body}"`);
}, 20000);

it('keeps the start of a text over 1 million characters and says so, without half a credential at the cut', async () => {
  const { saveCompletedAudit } = await import('@/lib/db/repos/auditWriter.js');
  const stored = async text => {
    await saveCompletedAudit(KEY, fields(`r${text.length}`, text));
    return JSON.parse(rows().at(-1).request);
  };
  expect(await stored('đ'.repeat(1_000_000))).toBe('đ'.repeat(1_000_000));
  expect(await stored('đ'.repeat(1_000_001))).toMatchObject({ truncated: true, originalLength: 1_000_001 });
  // The limit falls after "hunt": too short to look like a secret any more.
  const start = `token=abc1 ${'đ'.repeat(999_974)} password: `;
  expect(await stored(`${start}hunter2 ${'x'.repeat(5_000_000)}`)).toEqual({
    text: start.replace('abc1', '[REDACTED]'), truncated: true, originalLength: start.length + 5_000_008,
  });
}, 20000);

it('never queues for an unknown key, and writes what still waits when the process ends, once', async () => {
  let queued = 0;
  vi.doMock('@/lib/auditFilter.js', () => ({ filterInWorker: async (op, values) => values.map(v => JSON.stringify(v)) }));
  vi.doMock('@/lib/workerQueue.js', () => ({ createWorkerQueue: () => () => { queued++; return new Promise(() => {}); } }));
  const { saveCompletedAudit } = await import('@/lib/db/repos/auditWriter.js');
  const { saveWaiting } = await import('@/lib/db/writerWorker.js');
  void saveCompletedAudit(KEY, fields('a'));
  void saveCompletedAudit('unknown', fields('b'));
  void saveCompletedAudit(KEY, fields('c'));
  await vi.waitFor(() => expect(queued).toBe(2));
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(queued).toBe(2);
  db.run(`INSERT INTO requestAudit(requestId,timestamp,endpoint,request,status) VALUES('a','t','/v1/x','{}','success')`); // the worker was faster
  saveWaiting();
  saveWaiting();
  expect(rows().map(r => [r.requestId, r.request])).toEqual([['a', '{}'], ['c', '"ế😀"']]);
});

it.each(['node:sqlite', ...(hasBetterSqlite ? ['better-sqlite3'] : [])])('lets the process stop cleanly within seconds while the database stays locked (%s)', async driver => {
  const src = pathToFileURL(path.resolve(import.meta.dirname, '../../src')).href;
  const script = path.join(dir, 'child.mjs');
  fs.writeFileSync(script, `
    import { registerHooks } from 'node:module';
    registerHooks({
      resolve(spec, ctx, next) {
        if (!spec.startsWith('@/')) return next(spec, ctx);
        const url = ${JSON.stringify(src)} + '/' + spec.slice(2);
        try { return next(url, ctx); } catch { return next(url + '.js', ctx); }
      },
    });
    if (${driver === 'better-sqlite3'}) {
      const { createBetterSqliteAdapter } = await import('@/lib/db/adapters/betterSqliteAdapter.js');
      global._dbAdapter = { instance: createBetterSqliteAdapter(${JSON.stringify(file)}), initPromise: null, logged: true };
    }
    const { saveCompletedAudit } = await import('@/lib/db/repos/auditWriter.js');
    const { saveRequestUsage } = await import('@/lib/db/repos/usageRepo.js');
    await saveCompletedAudit(${JSON.stringify(KEY)}, ${JSON.stringify(fields('first'))});
    await saveRequestUsage({ provider: 'openai', model: 'gpt-4', usageCallId: 'first' });
    process.stdin.once('data', () => {
      void saveCompletedAudit(${JSON.stringify(KEY)}, ${JSON.stringify(fields('late'))});
      void saveRequestUsage({ provider: 'openai', model: 'gpt-4', usageCallId: 'late' });
      setTimeout(() => process.kill(process.pid, 'SIGTERM'), 700); // both workers are waiting for the lock
    });
    console.log((await (await import('@/lib/db/driver.js')).getAdapter()).driver, 'ready');`);
  const child = spawn(process.execPath, [script], { env: { ...process.env, DATA_DIR: dir }, stdio: ['pipe', 'pipe', 'ignore'] });
  try {
    const exited = new Promise(resolve => child.once('exit', resolve));
    await new Promise(resolve => child.stdout.on('data', text => { if (String(text).includes(`${driver} ready`)) resolve(); }));
    other.exec('BEGIN IMMEDIATE');
    const started = performance.now();
    child.stdin.write('go');
    expect(await exited).toBe(0);
    expect(performance.now() - started).toBeLessThan(8000); // one 5 s wait on the main thread, not one per writer
    other.exec('ROLLBACK');
    expect(rows().map(r => r.requestId)).toEqual(['first']);
  } finally {
    child.kill('SIGKILL');
  }
}, 40000);
