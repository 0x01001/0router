import { TABLES, buildCreateTableSql } from "../../schema.js";

export default {
  version: 1,
  name: "request-audit",
  up(db) {
    db.exec(buildCreateTableSql("requestAudit", TABLES.requestAudit));
    for (const table of ["requestAudit", "requestDetails", "usageHistory"]) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS protect_${table} BEFORE DELETE ON ${table}
        BEGIN SELECT RAISE(ABORT, 'Request history cannot be deleted'); END`);
    }
    db.exec(`CREATE TRIGGER IF NOT EXISTS prevent_audit_replace BEFORE INSERT ON requestAudit
      WHEN EXISTS (SELECT 1 FROM requestAudit WHERE requestId = NEW.requestId)
      BEGIN SELECT RAISE(ABORT, 'Request audit already exists'); END`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS seal_requestAudit BEFORE UPDATE ON requestAudit
      WHEN OLD.status != 'pending' OR NEW.requestId IS NOT OLD.requestId OR NEW.request IS NOT OLD.request
        OR NEW.apiKeyId IS NOT OLD.apiKeyId OR NEW.apiKeyName IS NOT OLD.apiKeyName
        OR NEW.timestamp IS NOT OLD.timestamp OR NEW.endpoint IS NOT OLD.endpoint
      BEGIN SELECT RAISE(ABORT, 'Request audit is immutable'); END`);
  },
};
