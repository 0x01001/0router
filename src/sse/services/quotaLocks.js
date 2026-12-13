import { getProviderConnectionById, updateProviderConnection } from "@/lib/localDb";
import { resolveProviderId } from "@/shared/constants/providers.js";
import { isCodexReviewModel } from "open-sse/config/providerModels.js";
import { getModelLockKey, isModelLockActive, MODEL_LOCK_PREFIX, MODEL_LOCK_ALL } from "open-sse/services/accountFallback.js";
import * as log from "../utils/logger.js";

// ── Quota page → lock sync ──────────────────────────────────────────────────
export const QUOTA_SYNC_PROVIDERS = new Set(["codex", "claude"]);
// Claude "weekly <name> (7d)" rows that are product buckets, not models.
const CLAUDE_NON_MODEL_BUCKETS = new Set(["oauth_apps", "oauth apps", "cowork", "overage_included", "overage included", "omelette"]);

// Codex credits (paid top-up) keep serving after the 5h/weekly quota runs out.
// Shape from the Codex usage API: { has_credits, unlimited, balance } (balance is a decimal string).
function codexCreditsAvailable(credits) {
  if (!credits || typeof credits !== "object") return false;
  if (credits.unlimited === true) return true;
  if (credits.has_credits !== true) return false;
  const balance = Number(credits.balance);
  return !(Number.isFinite(balance) && balance <= 0);
}

// Claude Extra Usage (paid overage) keeps serving after the 5h/weekly quota runs out.
function claudeExtraUsageAvailable(extra) {
  if (!extra || extra.is_enabled !== true) return false;
  if (Number.isFinite(extra.utilization) && extra.utilization >= 100) return false;
  if (Number.isFinite(extra.monthly_limit) && Number.isFinite(extra.used_credits) && extra.used_credits >= extra.monthly_limit) return false;
  return true;
}

function summarizeWindows(windows, now, limitReached = false) {
  const valid = windows.filter((w) => w && typeof w === "object" && Number.isFinite(w.remaining));
  const exhausted = valid.filter((w) => w.remaining <= 0);
  const resets = exhausted.map((w) => Date.parse(w.resetAt)).filter((t) => Number.isFinite(t) && t > now);
  return {
    hasData: valid.length > 0,
    isExhausted: exhausted.length > 0 || limitReached === true,
    maxFutureResetAt: resets.length ? Math.max(...resets) : null,
  };
}

// [{ summary, keys, canCreate }] — which lock keys each quota scope governs.
function quotaScopes(providerId, usage, fresh, now, probeModel) {
  const q = usage.quotas;
  // A probe is for one request. The quota page synchronizes every existing model lock.
  const lockedModels = probeModel === undefined
    ? Object.keys(fresh).filter((k) => k.startsWith(MODEL_LOCK_PREFIX) && k !== MODEL_LOCK_ALL && fresh[k])
    : probeModel ? [getModelLockKey(probeModel)] : [];
  const modelOf = (key) => key.slice(MODEL_LOCK_PREFIX.length);

  if (providerId === "codex") {
    return [
      // With credits left the account still serves requests: only an upstream 429 may lock it.
      {
        summary: summarizeWindows([q.session, q.weekly], now, usage.limitReached),
        // Older main-quota 429s were stored against the requested model rather than __all.
        keys: probeModel && !isCodexReviewModel(probeModel) ? [MODEL_LOCK_ALL, getModelLockKey(probeModel)] : [MODEL_LOCK_ALL],
        canCreate: !codexCreditsAvailable(usage.credits),
      },
      {
        summary: summarizeWindows([q.review_session, q.review_weekly], now, usage.reviewLimitReached),
        keys: lockedModels.filter((k) => isCodexReviewModel(modelOf(k))),
        canCreate: false,
      },
    ];
  }

  // With Extra Usage left the account still serves requests: only an upstream 429 may lock it.
  const scopes = [{
    summary: summarizeWindows([q["session (5h)"], q["weekly (7d)"]], now),
    keys: [MODEL_LOCK_ALL],
    canCreate: !claudeExtraUsageAvailable(usage.extraUsage),
  }];
  for (const [label, window] of Object.entries(q)) {
    const name = label.match(/^weekly (.+) \(7d\)$/)?.[1]?.trim().toLowerCase();
    if (!name || CLAUDE_NON_MODEL_BUCKETS.has(name)) continue;
    const needle = name.replace(/\s+/g, "-");
    scopes.push({
      summary: summarizeWindows([window], now),
      keys: lockedModels.filter((k) => modelOf(k).toLowerCase().includes(needle)),
      canCreate: false,
    });
  }
  return scopes;
}

// Compare the lock state, not updatedAt: token refresh can legitimately change the row
// during a probe, and two failures can share a millisecond timestamp.
function sameQuotaState(before, after) {
  for (const key of ["provider", "authType", "isActive", "testStatus", "errorCode", "lastError", "lastErrorAt", "quotaResetAt", "backoffLevel"]) {
    if (before[key] !== after[key]) return false;
  }
  for (const row of [before, after]) {
    for (const key in row) {
      if (key.startsWith(MODEL_LOCK_PREFIX) && before[key] !== after[key]) return false;
    }
  }
  return true;
}

export async function recoverQuotaLocks(connection, usage, model, fetchStartedAt) {
  const updated = await syncQuotaLocks(connection, usage, { fetchStartedAt, probeModel: model ?? null });
  return !!updated && !isModelLockActive(updated, model);
}

/**
 * Re-align quota locks with a live quota read (quota page load / refresh or recovery probe).
 * Providers can reset early or move the reset time, so the lock follows the quota:
 * exhausted → lock until the latest reset; available again → drop the 429 lock.
 * Never touches non-429 locks, never reopens from stale data. Errors are swallowed.
 */
export async function syncQuotaLocks(connection, usage, { fetchStartedAt, probeModel } = {}) {
  try {
    const providerId = resolveProviderId(connection?.provider);
    if (!QUOTA_SYNC_PROVIDERS.has(providerId) || !connection?.id) return;
    if (usage?.message) return;
    const quotas = usage?.quotas;
    if (!quotas || typeof quotas !== "object" || Array.isArray(quotas) || Object.keys(quotas).length === 0) return;
    // Claude legacy fallback returns raw org JSON under quotas — not quota windows.
    if (providerId === "claude" && usage.plan !== "Claude Code") return;

    // Re-read: a chat request may have locked the account while the usage fetch was in flight.
    const fresh = await getProviderConnectionById(connection.id);
    if (!fresh) return;
    if (fresh.errorCode != null && Number(fresh.errorCode) !== 429) return;

    const now = Date.now();
    const fetchedAt = usage?._meta?.fetchedAt ?? fetchStartedAt ?? now;
    // A read started before a manual quota reset describes the pre-reset quota: ignore it entirely.
    const quotaResetAtMs = fresh.quotaResetAt ? Date.parse(fresh.quotaResetAt) : NaN;
    if (Number.isFinite(quotaResetAtMs) && fetchedAt < quotaResetAtMs) return;
    const lastErrorAtMs = fresh.lastErrorAt ? Date.parse(fresh.lastErrorAt) : NaN;
    const canClearOrShorten = !usage?._meta?.isStale && (!Number.isFinite(lastErrorAtMs) || fetchedAt >= lastErrorAtMs);
    const is429 = Number(fresh.errorCode) === 429;
    const probing = probeModel !== undefined;
    if (probing && (!is429 || !canClearOrShorten || !sameQuotaState(connection, fresh))) return;
    const activeMs = (key) => {
      const t = fresh[key] ? Date.parse(fresh[key]) : NaN;
      return Number.isFinite(t) && t > now ? t : null;
    };

    const patch = {};
    let locked = false;
    let cleared = false;
    const scopes = quotaScopes(providerId, usage, fresh, now, probeModel);
    // Don't release the only lock blocking a known exhausted request. With two locks
    // the main scope can recover independently while the requested model stays locked.
    if (probing && scopes[0].summary.isExhausted) return;
    const modelExhausted = probing && scopes.some(({ keys, summary }) => keys.length && summary.isExhausted);
    if (modelExhausted && !activeMs(getModelLockKey(probeModel))) return;
    for (const { summary, keys, canCreate } of scopes) {
      if (modelExhausted && !keys.includes(MODEL_LOCK_ALL)) continue;
      for (const key of keys) {
        const current = activeMs(key);
        if (summary.isExhausted && summary.maxFutureResetAt) {
          if (!current && !canCreate) continue;
          if (current && current > summary.maxFutureResetAt && !canClearOrShorten) continue;
          if (current === summary.maxFutureResetAt) continue;
          patch[key] = new Date(summary.maxFutureResetAt).toISOString();
          locked = true;
        } else if (summary.hasData && !summary.isExhausted && canClearOrShorten && current && is429) {
          patch[key] = null;
          cleared = true;
        }
      }
    }

    if (probing && !cleared) return;
    // Drop expired lock keys in the same write.
    for (const key of Object.keys(fresh)) {
      if (key.startsWith(MODEL_LOCK_PREFIX) && fresh[key] && !(key in patch) && !activeMs(key)) {
        patch[key] = null;
        cleared = true;
      }
    }

    if (locked) {
      Object.assign(patch, {
        testStatus: "unavailable",
        errorCode: 429,
        lastError: fresh.lastError || "Quota exhausted",
        lastErrorAt: fresh.lastErrorAt || new Date(now).toISOString(),
      });
    } else if (cleared && is429) {
      const stillActive = Object.keys(fresh).some((k) => k.startsWith(MODEL_LOCK_PREFIX) && !(k in patch) && activeMs(k));
      // testStatus "active" wipes every modelLock_* in the repo, so only when none remain.
      if (!stillActive) Object.assign(patch, { testStatus: "active", lastError: null, errorCode: null, lastErrorAt: null, backoffLevel: 0 });
    }

    if (Object.keys(patch).length === 0) return;
    const updated = await updateProviderConnection(connection.id, patch, {
      ifCurrent: (current) => sameQuotaState(fresh, current),
    });
    if (!updated) return;
    log.info("AUTH", `${fresh.displayName || fresh.name || fresh.email || connection.id.slice(0, 8)} quota sync → ${JSON.stringify(patch)}`);
    return updated;
  } catch (error) {
    log.warn("AUTH", `quota lock sync failed: ${error.message}`);
  }
}
