// Opens the gateway's database for the maintenance commands (`make backup`, `make clear`).
import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "../../src/lib/dataDir.js";

const { DatabaseSync } = await import("node:sqlite").catch(() => {
  console.error("[db] Node 22.5 or newer is required (set NODE_BIN=/path/to/node)");
  process.exit(1);
});
export const dataDir = getDataDir();
export const file = path.join(dataDir, "db", "data.sqlite");
if (!fs.existsSync(file)) {
  console.error(`[db] No database at ${file}`);
  process.exit(1);
}
export const mb = (f) => `${(fs.statSync(f).size / 1048576).toFixed(1)} MB`;

export const db = new DatabaseSync(file);
db.exec("PRAGMA busy_timeout = 60000");
