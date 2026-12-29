// `make clear`: gives the empty space inside the database file back to the disk. Deletes no record.
// Writes wait while it runs (seconds), so it is separate from `make backup`.
import { db, file, mb } from "./lib/open-db.mjs";

const before = mb(file);
try {
  db.exec("VACUUM");
  // SQLite does not wait when the gateway happens to be doing the same at this moment.
  for (let tries = 100; db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get().busy; tries--) {
    if (!tries) throw new Error("the database is in use");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
} catch (error) {
  console.error(`[clear] The file did not shrink, no data was lost. Stop the gateway and run it again: ${error.message}`);
  process.exit(1);
}
db.close();
console.log(`[clear] Database file: ${before} -> ${mb(file)}`);
