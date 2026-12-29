// DB safety backups — taken ONLY before a schema change (see migrate.js).
//
// ⚠️ AGENT/DEV NOTES:
// - Backups are a best-effort safety net before schema migrations. There is NO
//   automated restore path; recovery is manual (copy a backup file back).
// - Backups intentionally EXCLUDE the rows of `requestDetails` (large append-only
//   observability log) and `requestAudit` (what users typed). Their tables, indexes
//   and triggers are kept (empty) so a copied-back backup stays schema-complete
//   and restorable. `make backup` (scripts/backup-db.mjs) is the full, manual copy.
// - Only the newest KEEP_BACKUPS are kept; older ones are pruned automatically.
import fs from "node:fs";
import path from "node:path";
import { BACKUPS_DIR, ensureDirs } from "./paths.js";
import { timestampSlug, getAppVersion } from "./version.js";

const KEEP_BACKUPS = 3;

// Tables whose ROWS are excluded from safety backups (large and/or sensitive).
const BACKUP_EXCLUDE_TABLES = new Set(["requestDetails", "requestAudit"]);

export function makeBackupDir(label) {
  ensureDirs();
  const ver = getAppVersion();
  const slug = `${label}-${ver}-${timestampSlug()}`;
  const dir = path.join(BACKUPS_DIR, slug);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function backupFile(srcPath, destDir, destName = null) {
  if (!fs.existsSync(srcPath)) return null;
  const name = destName || path.basename(srcPath);
  const dest = path.join(destDir, name);
  fs.copyFileSync(srcPath, dest);
  return dest;
}

const quoteIdent = (name) => `"${name.replace(/"/g, '""')}"`;

// sqlite_master.sql is normalized ("CREATE [UNIQUE ]INDEX name ...", no IF NOT EXISTS,
// no schema qualifier), so prefixing the object name retargets it at the attached DB.
const toBakSchema = (sql) => sql.replace(/^CREATE\s+((?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER|VIEW))\s+/i, "CREATE $1 bak.");

// sql.js keeps the DB in memory and ATTACH would only write to its virtual FS:
// copy the in-memory DB, drop+recreate excluded tables empty, write the file.
function backupSqlJs(adapter, dest) {
  const copy = new adapter.raw.constructor(adapter.raw.export());
  try {
    for (const name of BACKUP_EXCLUDE_TABLES) {
      const objects = copy.exec(
        `SELECT sql FROM sqlite_master WHERE tbl_name = ? AND sql IS NOT NULL ORDER BY type = 'table' DESC`,
        [name],
      )[0]?.values.map(([sql]) => sql);
      if (!objects) continue;
      // DROP TABLE removes rows without firing the BEFORE DELETE protection triggers.
      copy.exec(`DROP TABLE ${quoteIdent(name)}`);
      for (const sql of objects) copy.exec(sql);
    }
    copy.exec("VACUUM");
    fs.writeFileSync(dest, Buffer.from(copy.export()));
  } finally {
    copy.close();
  }
}

// Lightweight DB backup: a schema-complete copy (tables, indexes, triggers, views)
// holding every row EXCEPT those of BACKUP_EXCLUDE_TABLES, so the backup stays
// small regardless of observability-log size and carries no audit bodies.
export function backupDbLite(adapter, destDir, destName = "data.sqlite") {
  const dest = path.join(destDir, destName);
  try { fs.rmSync(dest, { force: true }); } catch {}
  if (adapter.driver === "sql.js") {
    backupSqlJs(adapter, dest);
    return dest;
  }
  const escaped = dest.replace(/'/g, "''");

  adapter.exec(`ATTACH DATABASE '${escaped}' AS bak`);
  try {
    const objects = adapter.all(
      `SELECT type, name, sql FROM main.sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'`,
    );
    const tables = objects.filter((o) => o.type === "table");

    adapter.transaction(() => {
      for (const t of tables) {
        adapter.exec(toBakSchema(t.sql));
        if (!BACKUP_EXCLUDE_TABLES.has(t.name)) {
          adapter.exec(`INSERT INTO bak.${quoteIdent(t.name)} SELECT * FROM main.${quoteIdent(t.name)}`);
        }
      }
      // Indexes/views/triggers after the rows: faster bulk copy, and insert triggers stay quiet.
      for (const o of objects) if (o.type !== "table") adapter.exec(toBakSchema(o.sql));
    });
  } finally {
    try { adapter.exec("DETACH DATABASE bak"); } catch {}
  }
  return dest;
}

export function pruneOldBackups() {
  if (!fs.existsSync(BACKUPS_DIR)) return;
  const entries = fs.readdirSync(BACKUPS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => ({ name: e.name, full: path.join(BACKUPS_DIR, e.name), mtime: fs.statSync(path.join(BACKUPS_DIR, e.name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);

  for (const old of entries.slice(KEEP_BACKUPS)) {
    try { fs.rmSync(old.full, { recursive: true, force: true }); } catch {}
  }
}
