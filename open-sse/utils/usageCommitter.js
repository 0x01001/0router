import crypto from "node:crypto";

/**
 * Deferred usage committer for combo/nested-combo/fusion/streaming flows on
 * restricted ingress (MODE=enforce).
 *
 * Lives in open-sse/utils/ (zero imports from src/@/) so open-sse/ stays
 * independently packagable in Docker.
 *
 * Semantics:
 * - record(entry): attaches unique usageCallId (preserving any existing one).
 *   - Deferred until accept() / promote() / commitOnClientCancel() / discard().
 *   - Pass-through after accept() (commits late SSE completion directly to DB).
 *   - Pass-through after promote() (forwards late SSE completion up to parentCommitter).
 * - accept():
 *   - If child committer: marks promoted=true and calls parentCommitter.promote(pendingEntries)
 *     preserving original usageCallIds.
 *   - If root committer: marks accepted=true and commits pendingEntries to DB.
 * - commitOnClientCancel(extraEntry?):
 *   - Walks to root committer (shared settledCancel guard runs ONCE) and commits all
 *     accumulated/cancel entries so disconnects before accept() are never lost.
 * - discard():
 *   - Clears pendingEntries (0 DB rows) and ignores any late record() calls.
 */
export function createUsageCommitter({
  commitFn,
  requestId = null,
  parentCommitter = null,
  onPersistError = null,
} = {}) {
  const effectiveRequestId = requestId || parentCommitter?._requestId || crypto.randomUUID();
  const root = parentCommitter
    ? parentCommitter._root
    : {
        settledCancel: false,
        committedCallIds: new Set(),
        persistPromises: [],
      };

  const pendingEntries = [];
  let accepted = false;
  let promoted = false;
  let discarded = false;

  function normalizeEntry(entry) {
    return {
      ...entry,
      requestId: entry.requestId || effectiveRequestId,
      usageCallId: entry.usageCallId || crypto.randomUUID(),
      status: entry.status || "success",
    };
  }

  function commitSingle(entry) {
    const normalized = normalizeEntry(entry);
    if (root.committedCallIds.has(normalized.usageCallId)) {
      return Promise.resolve();
    }
    root.committedCallIds.add(normalized.usageCallId);

    if (typeof commitFn !== "function") {
      return Promise.resolve();
    }

    const p = Promise.resolve()
      .then(() => commitFn(normalized))
      .catch((err) => {
        try {
          onPersistError?.(err, normalized);
        } catch {}
      });
    root.persistPromises.push(p);
    return p;
  }

  function commitBatch(entries) {
    if (!Array.isArray(entries) || entries.length === 0) return Promise.resolve();
    return Promise.all(entries.map((e) => commitSingle(e))).then(() => {});
  }

  function hasPendingCallId(callId) {
    return pendingEntries.some((e) => e.usageCallId === callId);
  }

  function isEffectivelyDiscarded() {
    return discarded || Boolean(parentCommitter?.isDiscarded);
  }

  const committer = {
    _root: root,
    _requestId: effectiveRequestId,

    get isRoot() {
      return !parentCommitter;
    },
    get isAccepted() {
      return accepted;
    },
    get isPromoted() {
      return promoted;
    },
    get isDiscarded() {
      return isEffectivelyDiscarded();
    },
    get pendingCount() {
      return pendingEntries.length;
    },

    record(entry) {
      if (!entry || typeof entry !== "object") return Promise.resolve();
      if (isEffectivelyDiscarded()) return Promise.resolve();

      const normalized = normalizeEntry(entry);

      if (promoted && parentCommitter) {
        return parentCommitter.record(normalized);
      }
      if (accepted || root.settledCancel) {
        return commitSingle(normalized);
      }
      if (!hasPendingCallId(normalized.usageCallId)) {
        pendingEntries.push(normalized);
      }
      return Promise.resolve();
    },

    promote(entries) {
      if (!Array.isArray(entries) || entries.length === 0) return Promise.resolve();
      if (isEffectivelyDiscarded()) return Promise.resolve();

      // Preserve every entry's original usageCallId verbatim
      const normalizedList = entries.map((e) => normalizeEntry(e));

      if (promoted && parentCommitter) {
        return parentCommitter.promote(normalizedList);
      }
      if (accepted || root.settledCancel) {
        return commitBatch(normalizedList);
      }
      for (const item of normalizedList) {
        if (!hasPendingCallId(item.usageCallId)) {
          pendingEntries.push(item);
        }
      }
      return Promise.resolve();
    },

    accept() {
      if (isEffectivelyDiscarded() || accepted || promoted) {
        return committer.waitForPersistence();
      }
      if (root.settledCancel) {
        return committer.waitForPersistence();
      }

      const batch = pendingEntries.splice(0, pendingEntries.length);
      if (parentCommitter) {
        promoted = true;
        return parentCommitter.promote(batch);
      }

      accepted = true;
      return commitBatch(batch);
    },

    discard() {
      if (accepted || promoted || discarded || root.settledCancel) return;
      discarded = true;
      pendingEntries.length = 0;
    },

    commitOnClientCancel(extraEntry = null) {
      if (isEffectivelyDiscarded()) {
        return Promise.resolve();
      }
      if (extraEntry && typeof extraEntry === "object") {
        const normalized = normalizeEntry({ ...extraEntry, status: "client_cancel" });
        if (!hasPendingCallId(normalized.usageCallId)) {
          pendingEntries.push(normalized);
        }
      }

      const batch = pendingEntries.splice(0, pendingEntries.length);

      if (parentCommitter) {
        promoted = true;
        if (batch.length > 0) {
          parentCommitter.promote(batch);
        }
        return parentCommitter.commitOnClientCancel();
      }

      if (root.settledCancel) {
        // Still commit any newly arrived extraEntry with unseen usageCallId if not yet committed
        return batch.length > 0 ? commitBatch(batch) : committer.waitForPersistence();
      }

      root.settledCancel = true;
      accepted = true;
      return commitBatch(batch);
    },

    createChild() {
      return createUsageCommitter({
        commitFn,
        requestId: effectiveRequestId,
        parentCommitter: committer,
        onPersistError,
      });
    },

    async waitForPersistence() {
      let seen = 0;
      while (seen < root.persistPromises.length) {
        const slice = root.persistPromises.slice(seen);
        seen = root.persistPromises.length;
        await Promise.allSettled(slice);
      }
    },
  };

  return committer;
}
