// Migrations of this fork, counted by `forkSchemaVersion` in _meta. ../index.js and SCHEMA_VERSION belong to
// upstream 9router: a number used there by both sides would make its migration look applied and be skipped.
import requestAudit from "./001-request-audit.js";
import codexModelIds from "./002-codex-model-ids.js";

export const FORK_MIGRATIONS = [requestAudit, codexModelIds].sort((a, b) => a.version - b.version);
