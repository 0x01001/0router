// Request-audit storage durability: sql.js journal replay after a real SIGKILL,
// replay into a native driver on restart, atomic checkpoint folding, and startup
// reconciliation of stale pending audits without touching live owners.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '../..');
const SRC = path.join(ROOT, 'src');
const mod = (p) => pathToFileURL(path.join(SRC, p)).href;
const OWNER = 'requestAuditOwner:';
vi.setConfig({ testTimeout: 60000 }); // each crash case boots a child Node process

let dir, dbFile, journal, opened;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-persist-'));
  dbFile = path.join(dir, 'db', 'data.sqlite');
  journal = `${dbFile}.sqljs-journal`;
  opened = [];
  vi.stubEnv('DATA_DIR', dir);
  delete global._dbAdapter;
  vi.resetModules();
});

afterEach(() => {
  for (const a of opened) try { a.close(); } catch {}
  delete global._dbAdapter;
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

// Runs `body` in a fresh Node process that writes through the sql.js adapter
// (full migrations + repo) and then dies with SIGKILL: no close, no exit hooks.
function crashChild(body) {
  fs.writeFileSync(path.join(dir, 'child.mjs'), `
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
registerHooks({
  resolve(spec, ctx, next) {
    if (!spec.startsWith('@/')) return next(spec, ctx);
    const url = pathToFileURL(${JSON.stringify(SRC)} + '/' + spec.slice(2)).href;
    try { return next(url, ctx); } catch { return next(url + '.js', ctx); }
  },
});
const { ensureDirs, DATA_FILE } = await import(${JSON.stringify(mod('lib/db/paths.js'))});
const { createSqlJsAdapter } = await import(${JSON.stringify(mod('lib/db/adapters/sqljsAdapter.js'))});
const { runMigrationOnce } = await import(${JSON.stringify(mod('lib/db/migrate.js'))});
ensureDirs();
const db = await createSqlJsAdapter(DATA_FILE);
await runMigrationOnce(db);
// migrate.js already loaded driver.js, which captured global._dbAdapter: mutate it, don't replace it.
(global._dbAdapter ??= { initPromise: null, logged: true }).instance = db;
const repo = await import(${JSON.stringify(mod('lib/db/repos/requestAuditRepo.js'))});
${body}
process.kill(process.pid, 'SIGKILL');`);
  const res = spawnSync(process.execPath, [path.join(dir, 'child.mjs')], {
    env: { ...process.env, DATA_DIR: dir }, encoding: 'utf8', timeout: 60000,
  });
  expect(res.signal, res.stderr).toBe('SIGKILL');
}

const WORKLOAD = `
db.run("INSERT INTO apiKeys(id, key, name, createdAt) VALUES ('k', 'cred', 'translate', 'now')");
await repo.beginAudit({ requestId: 'sealed', identity: { id: 'k', name: 'translate' }, endpoint: '/v1/chat/completions', body: '{"q":"hi"}' });
await repo.finishAudit({ requestId: 'sealed', status: 'success', httpStatus: 200, response: '{"a":"yo"}' });
await repo.beginAudit({ requestId: 'inflight', identity: { id: 'k', name: 'translate' }, endpoint: '/v1/messages', body: '{"q":"long"}' });
`;

async function openSqlJs() {
  const { createSqlJsAdapter } = await import('@/lib/db/adapters/sqljsAdapter.js');
  const a = await createSqlJsAdapter(dbFile);
  opened.push(a);
  return a;
}

const audits = (db) => db.all('SELECT requestId, status, httpStatus, request, response FROM requestAudit ORDER BY requestId');

it('acknowledged writes survive SIGKILL via the journal, with no per-write full export', async () => {
  crashChild(WORKLOAD);
  // Nothing was checkpointed: every acknowledged write lives only in the journal.
  expect(fs.existsSync(dbFile)).toBe(false);
  expect(fs.statSync(journal).size).toBeGreaterThan(0);

  const db = await openSqlJs();
  expect(audits(db)).toEqual([
    { requestId: 'inflight', status: 'pending', httpStatus: null, request: '{"q":"long"}', response: null },
    { requestId: 'sealed', status: 'success', httpStatus: 200, request: '{"q":"hi"}', response: '{"a":"yo"}' },
  ]);
  // Open folds the replay into an atomic checkpoint and empties the journal.
  expect(fs.existsSync(dbFile)).toBe(true);
  expect(fs.statSync(journal).size).toBe(0);
  expect(db.get('SELECT value FROM _meta WHERE key = ?', [OWNER + 'sealed'])).toBeUndefined();

  const { reconcileStaleAudits } = await import('@/lib/db/repos/requestAuditRepo.js');
  reconcileStaleAudits(db);
  expect(audits(db).map((r) => r.status)).toEqual(['interrupted', 'success']);
  expect(db.get('SELECT COUNT(*) AS c FROM _meta WHERE key LIKE ?', [OWNER + '%']).c).toBe(0);
});

it('a native driver replays a crashed sql.js journal on restart and reconciles the dead owner', async () => {
  crashChild(WORKLOAD);
  const { getAdapter } = await import('@/lib/db/driver.js');
  const db = await getAdapter();
  opened.push(db);
  expect(db.driver).not.toBe('sql.js');
  expect(fs.existsSync(journal)).toBe(false);
  expect(audits(db)).toMatchObject([
    { requestId: 'inflight', status: 'interrupted', response: null },
    { requestId: 'sealed', status: 'success', response: '{"a":"yo"}' },
  ]);
  // Sealed rows stay immutable after the replay re-created the triggers.
  expect(() => db.run("UPDATE requestAudit SET response = NULL WHERE requestId = 'sealed'")).toThrow();
});

it('a crash between checkpoint rename and journal truncate never double-applies', async () => {
  crashChild(WORKLOAD);
  const stale = fs.readFileSync(journal); // already-folded records
  (await openSqlJs()).close(); // folds into data.sqlite with user_version = last seq
  opened = [];
  // Simulate the crash window: folded records still in the journal, plus a torn,
  // never-acknowledged tail.
  fs.writeFileSync(journal, Buffer.concat([stale, Buffer.from('{"n":999,"e":[["INSERT INTO')]));

  const again = await openSqlJs();
  expect(audits(again).map((r) => r.requestId)).toEqual(['inflight', 'sealed']);
  again.run("INSERT INTO apiKeys(id, key, name, createdAt) VALUES ('k2', 'cred2', 'x', 'now')");
  again.close();
  opened = [];
  const third = await openSqlJs();
  expect(third.get("SELECT name FROM apiKeys WHERE id = 'k2'")).toEqual({ name: 'x' });
});

it.skipIf(process.platform === 'win32')('keeps the sql.js database and journal readable by the owner only', async () => {
  const mode = (f) => (fs.statSync(f).mode & 0o777).toString(8);
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  fs.writeFileSync(journal, '', { mode: 0o644 }); // left by a build that did not restrict it
  fs.chmodSync(journal, 0o644);
  const db = await openSqlJs();
  db.exec('CREATE TABLE t(v TEXT)');
  db.run('INSERT INTO t VALUES (?)', ['CREDENTIAL']);
  expect(fs.readFileSync(journal, 'utf8')).toContain('CREDENTIAL');
  expect(mode(journal)).toBe('600');
  db.close();
  opened = [];
  expect(mode(dbFile)).toBe('600'); // the checkpoint renames a new file into place
});

it('fails closed on a damaged journal line instead of silently skipping writes', async () => {
  crashChild(WORKLOAD);
  const lines = fs.readFileSync(journal, 'utf8').split('\n');
  lines[1] = lines[1].slice(0, 10); // complete line, corrupt content, records after it
  fs.writeFileSync(journal, lines.join('\n'));
  const { createSqlJsAdapter, replaySqlJsJournal } = await import('@/lib/db/adapters/sqljsAdapter.js');
  await expect(createSqlJsAdapter(dbFile)).rejects.toThrow(/corrupt journal/);
  expect(() => replaySqlJsJournal({ get: () => ({ user_version: 0 }) }, dbFile)).toThrow(/corrupt journal/);
});

it('reconciles only provably dead owners and keeps markers out of the response', async () => {
  const { getAdapter } = await import('@/lib/db/driver.js');
  const db = await getAdapter();
  opened.push(db);
  const repo = await import('@/lib/db/repos/requestAuditRepo.js');
  db.run("INSERT INTO apiKeys(id, key, name, createdAt) VALUES ('k', 'cred', 'translate', 'now')");
  expect(await repo.findAuditKey('cred')).toEqual({ id: 'k', name: 'translate' });
  expect(await repo.findAuditKey('nope')).toBeNull();

  const identity = { id: 'k', name: 'translate' };
  for (const id of ['mine', 'live', 'dead', 'reused', 'remote']) {
    await repo.beginAudit({ requestId: id, identity, endpoint: '/v1/x', body: '{}' });
  }
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  const host = os.hostname();
  const mark = (id, owner) => db.run('UPDATE _meta SET value = ? WHERE key = ?', [JSON.stringify(owner), OWNER + id]);
  mark('live', { id: 'other', pid: process.ppid, host });
  mark('dead', { id: 'other', pid: gone, host });
  mark('reused', { id: 'previous-boot', pid: process.pid, host });
  mark('remote', { id: 'other', pid: gone, host: `${host}-elsewhere` });

  expect(db.get("SELECT response FROM requestAudit WHERE requestId = 'mine'")).toEqual({ response: null });
  repo.reconcileStaleAudits(db);
  const status = Object.fromEntries(db.all('SELECT requestId, status FROM requestAudit').map((r) => [r.requestId, r.status]));
  expect(status).toEqual({ mine: 'pending', live: 'pending', dead: 'interrupted', reused: 'interrupted', remote: 'pending' });

  await repo.finishAudit({ requestId: 'mine', status: 'success', httpStatus: 200, response: '{"ok":1}' });
  expect(db.get("SELECT value FROM _meta WHERE key = ?", [OWNER + 'mine'])).toBeUndefined();
  // A reconciled or already-sealed audit cannot be finished again.
  await expect(repo.finishAudit({ requestId: 'dead', status: 'success', httpStatus: 200, response: '{}' })).rejects.toThrow(/not pending/);
  await expect(repo.finishAudit({ requestId: 'mine', status: 'error', httpStatus: 500, response: '{}' })).rejects.toThrow(/not pending/);
  // Duplicate begin is rejected atomically: no orphan owner marker.
  await expect(repo.beginAudit({ requestId: 'mine', identity, endpoint: '/v1/x', body: '{}' })).rejects.toThrow();
  expect(db.get("SELECT value FROM _meta WHERE key = ?", [OWNER + 'mine'])).toBeUndefined();
});
