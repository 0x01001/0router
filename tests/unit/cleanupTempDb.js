import fs from "node:fs";

export function cleanupTempDb(dir) {
  if (!dir) return;
  // Windows keeps the database and WAL files locked until SQLite closes.
  global._dbAdapter?.instance?.close();
  delete global._dbAdapter;
  fs.rmSync(dir, { recursive: true, force: true });
}
