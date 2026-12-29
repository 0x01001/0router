import fs from "node:fs";
import path from "node:path";
import initSqlJs from "sql.js";
import { PRAGMA_SQL } from "../schema.js";

// sql.js keeps the DB in memory. Durability comes from an append-only journal:
// every committed mutation is appended + fsynced as one line
// `{"n":seq,"e":[[sql,params?],...]}` BEFORE the call returns. A checkpoint
// atomically replaces data.sqlite (tmp + fsync + rename) with PRAGMA
// user_version = last folded seq, then truncates the journal. On open, lines with
// n <= user_version are skipped, so a crash between rename and truncate never
// double-applies. Only a torn final line (no "\n", never acknowledged) is dropped;
// any other damage fails closed.
const CHECKPOINT_DELAY_MS = 30 * 1000;
const CHECKPOINT_BYTES = 16 * 1024 * 1024;

let SQL = null;

async function loadSql() {
  if (SQL) return SQL;
  SQL = await initSqlJs();
  return SQL;
}

export const journalPath = (filePath) => `${filePath}.sqljs-journal`;

const encodeParam = (p) => (ArrayBuffer.isView(p) ? { $b: Buffer.from(p.buffer, p.byteOffset, p.byteLength).toString("base64") } : p);
const decodeParam = (p) => (p && typeof p === "object" && typeof p.$b === "string" ? new Uint8Array(Buffer.from(p.$b, "base64")) : p);

function fsyncDir(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch {
    // Windows cannot fsync a directory; rename is still atomic there.
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Both the journal and the database hold credentials, and rename() carries the
// temp file's mode onto data.sqlite.
function openPrivate(file, flags) {
  const fd = fs.openSync(file, flags, 0o600);
  try { fs.fchmodSync(fd, 0o600); } catch { /* Some mounts refuse chmod; never block the DB on it. */ }
  return fd;
}

function writeAll(fd, buf) {
  for (let off = 0; off < buf.length;) off += fs.writeSync(fd, buf, off, buf.length - off);
}

/** Records with n > base, in order. Throws on anything but a torn final line. */
function readJournal(filePath, base) {
  const file = journalPath(filePath);
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, "utf8");
  const end = text.lastIndexOf("\n");
  if (end < 0) return [];
  const records = [];
  let expected = base + 1;
  for (const line of text.slice(0, end).split("\n")) {
    let rec;
    try { rec = JSON.parse(line); } catch { rec = null; }
    if (!Number.isSafeInteger(rec?.n) || !Array.isArray(rec.e)) throw new Error(`[sqljs] corrupt journal ${file}`);
    if (rec.n <= base) continue;
    if (rec.n !== expected) throw new Error(`[sqljs] journal gap in ${file}: expected ${expected}, got ${rec.n}`);
    records.push(rec);
    expected++;
  }
  return records;
}

function applyRecord(target, rec) {
  for (const [sql, params] of rec.e) {
    if (params) target.run(sql, params.map(decodeParam));
    else target.exec(sql);
  }
}

/**
 * Fold a journal left by a crashed sql.js run into a native adapter (driver switched
 * on restart). One transaction applies the records and stamps user_version, so a
 * crash before the journal is removed only re-skips them.
 */
export function replaySqlJsJournal(adapter, filePath) {
  const file = journalPath(filePath);
  if (!fs.existsSync(file)) return 0;
  const base = Number(adapter.get("PRAGMA user_version")?.user_version) || 0;
  const records = readJournal(filePath, base);
  if (records.length) {
    adapter.transaction(() => {
      for (const rec of records) applyRecord(adapter, rec);
      adapter.exec(`PRAGMA user_version = ${records.at(-1).n}`);
    });
  }
  fs.rmSync(file, { force: true });
  fsyncDir(path.dirname(file));
  return records.length;
}

export async function createSqlJsAdapter(filePath) {
  // A native driver's un-checkpointed WAL is invisible to sql.js: opening the main
  // file alone would silently drop those commits, and a later checkpoint would orphan them.
  const wal = `${filePath}-wal`;
  if (fs.existsSync(wal) && fs.statSync(wal).size > 0) {
    throw new Error(`[sqljs] ${wal} holds uncheckpointed native commits; open with a native driver first`);
  }
  const SQLLib = await loadSql();
  const buf = fs.existsSync(filePath) ? fs.readFileSync(filePath) : null;
  const db = new SQLLib.Database(buf);
  db.exec(PRAGMA_SQL);
  // Schema is created/synced by migrate.js after adapter init

  function rawRun(sql, params) {
    const stmt = db.prepare(sql);
    try {
      if (params?.length) stmt.bind(params);
      stmt.step();
    } finally {
      stmt.free();
    }
  }

  let seq = Number(db.exec("PRAGMA user_version")[0]?.values?.[0]?.[0]) || 0;
  const replayed = readJournal(filePath, seq);
  for (const rec of replayed) {
    db.exec("SAVEPOINT replay");
    applyRecord({ run: rawRun, exec: (sql) => db.exec(sql) }, rec);
    db.exec("RELEASE replay");
    seq = rec.n;
  }

  const jfile = journalPath(filePath);
  const fd = openPrivate(jfile, "a");
  let journalBytes = fs.fstatSync(fd).size;
  let checkpointedSeq = -1;
  let broken = null;
  let timer = null;
  let depth = 0;
  let txEntries = [];

  function append(entries) {
    const line = Buffer.from(JSON.stringify({ n: seq + 1, e: entries }) + "\n");
    try {
      writeAll(fd, line);
      fs.fsyncSync(fd);
    } catch (e) {
      // Drop the partial line so later records stay replayable; otherwise stop writing.
      try { fs.ftruncateSync(fd, journalBytes); fs.fsyncSync(fd); } catch { broken = e; }
      throw e;
    }
    seq++;
    journalBytes += line.length;
    if (journalBytes >= CHECKPOINT_BYTES) scheduleCheckpoint(0);
    else if (!timer) scheduleCheckpoint(CHECKPOINT_DELAY_MS);
  }

  function scheduleCheckpoint(ms) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      try { checkpoint(); } catch (e) { console.error("[sqljs] checkpoint failed (journal kept):", e); }
    }, ms);
    if (typeof timer.unref === "function") timer.unref();
  }

  // Full export: only from timers/close, never per write. Never runs mid-transaction
  // because transactions are synchronous.
  function checkpoint() {
    if (seq === checkpointedSeq && journalBytes === 0) return;
    db.exec(`PRAGMA user_version = ${seq}`); // ponytail: 32-bit seq, ~2^31 writes per DB file
    const data = db.export();
    db.exec(PRAGMA_SQL); // export() reopens the handle and resets pragmas
    const tmp = `${filePath}.tmp-${process.pid}`;
    const out = openPrivate(tmp, "w");
    try {
      writeAll(out, Buffer.from(data));
      fs.fsyncSync(out);
    } finally {
      fs.closeSync(out);
    }
    fs.renameSync(tmp, filePath);
    fsyncDir(path.dirname(filePath));
    fs.ftruncateSync(fd, 0);
    fs.fsyncSync(fd);
    journalBytes = 0;
    checkpointedSeq = seq;
  }

  function transaction(fn) {
    if (broken) throw broken;
    const outer = depth === 0;
    const mark = txEntries.length;
    const sp = `sp_${Math.random().toString(36).slice(2)}`;
    db.exec(`SAVEPOINT ${sp}`);
    depth++;
    try {
      const result = fn();
      if (outer && txEntries.length) append(txEntries);
      db.exec(`RELEASE ${sp}`);
      return result;
    } catch (e) {
      txEntries.length = mark;
      try { db.exec(`ROLLBACK TO ${sp}`); db.exec(`RELEASE ${sp}`); } catch {}
      throw e;
    } finally {
      depth--;
      if (outer) txEntries = [];
    }
  }

  function mutate(entry, fn) {
    return transaction(() => {
      const result = fn();
      txEntries.push(entry);
      return result;
    });
  }

  function run(sql, params = []) {
    return mutate([sql, params.map(encodeParam)], () => {
      rawRun(sql, params);
      const changes = db.getRowsModified();
      const lastInsertRowid = db.exec("SELECT last_insert_rowid() as id")[0]?.values?.[0]?.[0] ?? null;
      return { changes, lastInsertRowid };
    });
  }

  function get(sql, params = []) {
    const stmt = db.prepare(sql);
    try {
      if (params?.length) stmt.bind(params);
      if (stmt.step()) return stmt.getAsObject();
      return undefined;
    } finally {
      stmt.free();
    }
  }

  function all(sql, params = []) {
    const stmt = db.prepare(sql);
    try {
      if (params?.length) stmt.bind(params);
      const rows = [];
      while (stmt.step()) rows.push(stmt.getAsObject());
      return rows;
    } finally {
      stmt.free();
    }
  }

  function exec(sql) {
    mutate([sql], () => db.exec(sql));
  }

  const flush = () => { try { checkpoint(); } catch {} };
  process.on("beforeExit", flush);
  process.on("SIGINT", flush);
  process.on("SIGTERM", flush);

  function close() {
    clearTimeout(timer);
    process.off("beforeExit", flush);
    process.off("SIGINT", flush);
    process.off("SIGTERM", flush);
    try {
      checkpoint();
    } finally {
      fs.closeSync(fd);
      db.close();
    }
  }

  // After a crash: fold replayed records and drop any torn tail before appending again.
  if (journalBytes) checkpoint();

  return { driver: "sql.js", run, get, all, exec, transaction, checkpoint, close, raw: db };
}
