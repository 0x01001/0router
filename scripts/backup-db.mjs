// `make backup`: takes a snapshot of the whole database, then empties the request history.
// Usage statistics, accounts, API keys, combos and settings stay. The gateway keeps running: the snapshot
// only reads, and the history goes in small steps. The file keeps its size: SQLite fills the
// freed space with new records first, and shrinking it (`make clear`) locks it for seconds.
import fs from "node:fs";
import path from "node:path";
import { dataDir, db, file, mb } from "./lib/open-db.mjs";

// History tables, with the columns that show a row is still the one in the backup.
const HISTORY = { requestAudit: ["requestId", "status"], requestDetails: ["id", "data"] };

// Not in db/backups: the gateway keeps only the newest three folders there.
const dir = path.join(dataDir, "backups");
const target = path.join(dir, `data-${new Date().toISOString().replace(/[:.]/g, "-")}.sqlite`);
const BATCH = 50;

try {
  // The copy holds credentials: created private, before anything is in it.
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(target, "", { flag: "wx", mode: 0o600 });
  db.prepare("VACUUM INTO ?").run(target);
  db.prepare("ATTACH DATABASE ? AS bak").run(target);
  const [{ quick_check: health }] = db.prepare("PRAGMA bak.quick_check").all();
  if (health !== "ok") throw new Error(`the copy is damaged: ${health}`);
  // SQLite does not flush this copy to disk by itself.
  const fd = fs.openSync(target, "r+");
  fs.fsyncSync(fd);
  fs.closeSync(fd);
} catch (error) {
  fs.rmSync(target, { force: true });
  console.error(`[backup] Failed, nothing was deleted: ${error.message}`);
  process.exit(1);
}
console.log(`[backup] Saved ${target} (${mb(target)})`);

try {
  for (const [table, columns] of Object.entries(HISTORY)) {
    if (!db.prepare("SELECT 1 FROM bak.sqlite_master WHERE type = 'table' AND name = ?").get(table)) continue;
    const guard = db.prepare("SELECT sql FROM main.sqlite_master WHERE type = 'trigger' AND name = ?").get(`protect_${table}`);
    // Rows the gateway added or changed since the snapshot are not in it, so they stay.
    const same = columns.map((c) => `b.${c} IS t.${c}`).join(" AND ");
    const batch = `DELETE FROM main.${table} WHERE rowid IN (
      SELECT t.rowid FROM main.${table} t WHERE EXISTS (SELECT 1 FROM bak.${table} b WHERE ${same}) LIMIT ${BATCH})`;
    let total = 0;
    for (let changes = 1; changes; total += changes) {
      db.exec("BEGIN IMMEDIATE");
      // The trigger that protects the history is lifted inside the transaction only, so a crash cannot leave it off.
      if (guard) db.exec(`DROP TRIGGER main.protect_${table}`);
      ({ changes } = db.prepare(batch).run());
      if (guard) db.exec(guard.sql);
      db.exec("COMMIT");
      await new Promise((resolve) => setTimeout(resolve, 10)); // The gateway's turn to write.
    }
    console.log(`[backup] Cleared ${table}: ${total}`);
  }
} catch (error) {
  // Closing the connection undoes the unfinished step.
  console.error(`[backup] The snapshot is saved but the history was not fully cleared, run it again: ${error.message}`);
  process.exit(1);
}
const free = db.prepare("PRAGMA main.freelist_count").get().freelist_count * db.prepare("PRAGMA main.page_size").get().page_size;
console.log(`[backup] ${(free / 1048576).toFixed(1)} MB of the ${mb(file)} database file is free for new records (\`make clear\` returns it to the disk)`);
db.close();
console.log("[backup] To restore: stop the gateway, delete data.sqlite-wal and data.sqlite-shm, copy the backup over data.sqlite");
