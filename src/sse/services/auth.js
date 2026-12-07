import { getProviderConnections, getProviderConnectionById, validateApiKey, updateProviderConnection, getSettings, getProxyPools } from "@/lib/localDb";
import { resolveConnectionProxyConfig, pickProxyPoolId } from "@/lib/network/connectionProxy";
import { formatRetryAfter, checkFallbackError, isModelLockActive, buildModelLockUpdate, getEarliestModelLockUntil, MODEL_LOCK_PREFIX, MODEL_LOCK_ALL } from "open-sse/services/accountFallback.js";
import { isCodexReviewModel } from "open-sse/config/providerModels.js";
import { MAX_RATE_LIMIT_COOLDOWN_MS } from "open-sse/config/errorConfig.js";
import { invalidateClaudeUsageCache } from "open-sse/services/usage/claude.js";
import { resolveProviderId, FREE_PROVIDERS } from "@/shared/constants/providers.js";
import { getAntigravityQuotaCache } from "./antigravityQuota.js";
import * as log from "../utils/logger.js";

// Quota providers whose reported reset time is trusted instead of the 30-minute cap.
const UNCAPPED_RESET_PROVIDERS = new Set(["antigravity", "codex", "claude"]);
// Safety ceiling against a wrong unit (ms vs s) from upstream: longest real window is weekly,
// plus 1 day of slack so a reset a few minutes past 7d isn't cut short.
const MAX_UNCAPPED_RESET_MS = 8 * 24 * 60 * 60 * 1000;

// Mutex to prevent race conditions during account selection
let selectionMutex = Promise.resolve();

const GITHUB_MONTHLY_USAGE_LIMIT = "you've reached your additional usage limit for your plan";

function githubMonthlyResetMs(status, errorText, provider) {
  if (resolveProviderId(provider) !== "github" || Number(status) !== 402) return null;
  if (!String(errorText || "").toLowerCase().includes(GITHUB_MONTHLY_USAGE_LIMIT)) return null;
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
}

/**
 * Get provider credentials from localDb
 * Filters out unavailable accounts and returns the selected account based on strategy
 * @param {string} provider - Provider name
 * @param {Set<string>|string|null} excludeConnectionIds - Connection ID(s) to exclude (for retry with next account)
 * @param {string|null} model - Model name for per-model rate limit filtering
 */
export async function getProviderCredentials(provider, excludeConnectionIds = null, model = null, options = {}) {
  // Normalize to Set for consistent handling
  const excludeSet = excludeConnectionIds instanceof Set
    ? excludeConnectionIds
    : (excludeConnectionIds ? new Set([excludeConnectionIds]) : new Set());
  const preferredConnectionId = options?.preferredConnectionId || null;
  const requestedModel = options?.requestedModel || model;
  // Acquire mutex to prevent race conditions
  const currentMutex = selectionMutex;
  let resolveMutex;
  selectionMutex = new Promise(resolve => { resolveMutex = resolve; });

  try {
    await currentMutex;

    // Resolve alias to provider ID (e.g., "kc" -> "kilocode")
    const providerId = resolveProviderId(provider);

    // Inject a virtual connection for no-auth free providers (with optional proxy pool from settings)
    if (FREE_PROVIDERS[providerId]?.noAuth) {
      const settings = await getSettings();
      const override = (settings.providerStrategies || {})[providerId] || {};
      const strategy = override.rotateStrategy || "none";
      let pickedId = override.proxyPoolId || null;
      if (strategy !== "none") {
        const allPools = await getProxyPools({ isActive: true });
        const poolIds = allPools.filter(p => p.proxyUrl).map(p => p.id);
        pickedId = pickProxyPoolId(poolIds, strategy, providerId);
      }
      const resolvedProxy = await resolveConnectionProxyConfig({ proxyPoolId: pickedId || "" });
      return {
        id: "noauth",
        connectionName: "Public",
        isActive: true,
        accessToken: "public",
        providerSpecificData: {
          connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
          connectionProxyUrl: resolvedProxy.connectionProxyUrl,
          connectionNoProxy: resolvedProxy.connectionNoProxy,
          connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
          vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
        },
      };
    }

    const connections = await getProviderConnections({ provider: providerId, isActive: true });
    log.debug("AUTH", `${provider} | total connections: ${connections.length}, excludeIds: ${excludeSet.size > 0 ? [...excludeSet].join(",") : "none"}, model: ${model || "any"}`);

    if (connections.length === 0) {
      log.warn("AUTH", `No credentials for ${provider}`);
      return null;
    }

    // Antigravity quota cache is lazy: only populated after that account returns 409/429.
    const isAntigravity = providerId === "antigravity";
    const antigravityQuotaCache = isAntigravity && model ? getAntigravityQuotaCache() : null;

    // Filter out model-locked, excluded, and Antigravity quota-exhausted connections.
    const availableConnections = connections.filter(c => {
      if (excludeSet.has(c.id)) return false;
      if (isModelLockActive(c, model)) return false;
      const enabled = c.providerSpecificData?.enabledModels;
      if (providerId === "codex" && Array.isArray(enabled) && enabled.length && requestedModel && !enabled.includes(requestedModel)) return false;
      // Antigravity: skip if live quota exhausted for this model
      if (isAntigravity && model && antigravityQuotaCache) {
        const quota = antigravityQuotaCache.get(c.id)?.[model];
        if (quota && quota.remainingPercentage <= 0 && quota.resetAt && new Date(quota.resetAt).getTime() > Date.now()) {
          const account = c.id?.slice(0, 8) || "unknown";
          log.info("AG_QUOTA", `${account} | CACHE_BLOCK ${model} — skip upstream until ${quota.resetAt}`);
          return false;
        }
      }
      return true;
    });

    log.debug("AUTH", `${provider} | available: ${availableConnections.length}/${connections.length}`);
    connections.forEach(c => {
      const excluded = excludeSet.has(c.id);
      const locked = isModelLockActive(c, model);
      if (excluded || locked) {
        const lockUntil = getEarliestModelLockUntil(c);
        log.debug("AUTH", `  → ${c.id?.slice(0, 8)} | ${excluded ? "excluded" : ""} ${locked ? `modelLocked(${model}) until ${lockUntil}` : ""}`);
      }
    });

    if (availableConnections.length === 0) {
      // Find earliest persistent lock or lazy Antigravity quota-cache reset for retry timing.
      const lockedConns = connections.filter(c => isModelLockActive(c, model));
      const expiries = lockedConns.map(c => getEarliestModelLockUntil(c)).filter(Boolean);
      if (isAntigravity && model && antigravityQuotaCache) {
        connections.forEach((c) => {
          const resetAt = antigravityQuotaCache.get(c.id)?.[model]?.resetAt;
          if (resetAt && new Date(resetAt).getTime() > Date.now()) expiries.push(resetAt);
        });
      }
      const earliest = expiries.sort()[0] || null;
      if (earliest) {
        const earliestConn = lockedConns[0];
        log.warn("AUTH", `${provider} | all ${connections.length} accounts locked for ${model || "all"} (${formatRetryAfter(earliest)}) | lastError=${earliestConn?.lastError?.slice(0, 50)}`);
        return {
          allRateLimited: true,
          retryAfter: earliest,
          retryAfterHuman: formatRetryAfter(earliest),
          lastError: earliestConn?.lastError || null,
          lastErrorCode: earliestConn?.errorCode || null
        };
      }
      log.warn("AUTH", `${provider} | all ${connections.length} accounts unavailable`);
      return null;
    }

    const settings = await getSettings();
    // Per-provider strategy overrides global setting
    const providerOverride = (settings.providerStrategies || {})[providerId] || {};
    const strategy = providerOverride.fallbackStrategy || settings.fallbackStrategy || "fill-first";

    let connection;
    // Pin to preferred connection if specified and available
    if (preferredConnectionId) {
      connection = availableConnections.find((c) => c.id === preferredConnectionId);
      if (connection) {
        log.info("AUTH", `${provider} | pinned to ${connection.id?.slice(0, 8)} (${connection.name || connection.email || "unnamed"})`);
      }
    }
    if (connection) {
      // skip strategy
    } else if (strategy === "round-robin") {
      const stickyLimit = providerOverride.stickyRoundRobinLimit || settings.stickyRoundRobinLimit || 3;

      // Sort by lastUsed (most recent first) to find current candidate
      const byRecency = [...availableConnections].sort((a, b) => {
        if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
        if (!a.lastUsedAt) return 1;
        if (!b.lastUsedAt) return -1;
        return new Date(b.lastUsedAt) - new Date(a.lastUsedAt);
      });

      const current = byRecency[0];
      const currentCount = current?.consecutiveUseCount || 0;

      if (current && current.lastUsedAt && currentCount < stickyLimit) {
        // Stay with current account
        connection = current;
        // Update lastUsedAt and increment count (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: (connection.consecutiveUseCount || 0) + 1
        });
      } else {
        // Pick the least recently used (excluding current if possible)
        const sortedByOldest = [...availableConnections].sort((a, b) => {
          if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
          if (!a.lastUsedAt) return -1;
          if (!b.lastUsedAt) return 1;
          return new Date(a.lastUsedAt) - new Date(b.lastUsedAt);
        });

        connection = sortedByOldest[0];

        // Update lastUsedAt and reset count to 1 (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: 1
        });
      }
    } else {
      // Default: fill-first (already sorted by priority in getProviderConnections)
      connection = availableConnections[0];
    }

    const resolvedProxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});

    return {
      authType: connection.authType,
      apiKey: connection.apiKey,
      accessToken: connection.accessToken,
      refreshToken: connection.refreshToken,
      idToken: connection.idToken,
      expiresAt: connection.expiresAt,
      expiresIn: connection.expiresIn,
      lastRefreshAt: connection.lastRefreshAt,
      projectId: connection.projectId,
      connectionName: connection.displayName || connection.name || connection.email || connection.id,
      copilotToken: connection.providerSpecificData?.copilotToken,
      providerSpecificData: {
        ...(connection.providerSpecificData || {}),
        connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
        connectionProxyUrl: resolvedProxy.connectionProxyUrl,
        connectionNoProxy: resolvedProxy.connectionNoProxy,
        connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
        vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
      },
      connectionId: connection.id,
      // Include current status for optimization check
      testStatus: connection.testStatus,
      lastError: connection.lastError,
      // Pass full connection for clearAccountError to read modelLock_* keys
      _connection: connection
    };
  } finally {
    if (resolveMutex) resolveMutex();
  }
}

/**
 * Mark account+model as unavailable — locks modelLock_${model} in DB.
 * All errors (429, 401, 5xx, etc.) lock per model, not per account.
 * @param {string} connectionId
 * @param {number} status - HTTP status code from upstream
 * @param {string} errorText
 * @param {string|null} provider
 * @param {string|null} model - The specific model that triggered the error
 * @returns {{ shouldFallback: boolean, cooldownMs: number }}
 */
export async function markAccountUnavailable(connectionId, status, errorText, provider = null, model = null, resetsAtMs = null, lockAll = false) {
  if (!connectionId || connectionId === "noauth") return { shouldFallback: false, cooldownMs: 0 };
  // Normalize aliases ("cx"/"cc") so the connection lookup and provider rules agree.
  const providerId = provider ? resolveProviderId(provider) : null;
  const connections = await getProviderConnections({ provider: providerId });
  const conn = connections.find(c => c.id === connectionId);
  const backoffLevel = conn?.backoffLevel || 0;

  // GitHub premium-request exhaustion is account-wide until the next UTC month.
  const githubResetAtMs = githubMonthlyResetMs(status, errorText, provider);
  const now = Date.now();

  // Provider-specific precise cooldown (e.g. codex usage_limit_reached resets_at) overrides backoff
  let shouldFallback, cooldownMs, newBackoffLevel;
  if (githubResetAtMs) {
    shouldFallback = true;
    cooldownMs = githubResetAtMs - now;
    newBackoffLevel = 0;
  } else if (Number.isFinite(resetsAtMs) && resetsAtMs > now) {
    shouldFallback = true;
    // Quota providers report the real reset (5h / weekly). Trust it, bounded against bad units.
    cooldownMs = UNCAPPED_RESET_PROVIDERS.has(providerId)
      ? Math.min(resetsAtMs - now, MAX_UNCAPPED_RESET_MS)
      : Math.min(resetsAtMs - now, MAX_RATE_LIMIT_COOLDOWN_MS);
    newBackoffLevel = 0;
  } else {
    ({ shouldFallback, cooldownMs, newBackoffLevel } = checkFallbackError(status, errorText, backoffLevel, providerId));
  }
  if (!shouldFallback) return { shouldFallback: false, cooldownMs: 0 };
  // Fallback without cooldown (e.g. 404 model not found): let the caller try the
  // next account, but don't lock this one or flag it unavailable.
  if (!(cooldownMs > 0)) return { shouldFallback: true, cooldownMs: 0 };

  const reason = typeof errorText === "string" ? errorText.slice(0, 200) : "Provider error";
  const lockUpdate = buildModelLockUpdate(githubResetAtMs || lockAll ? null : model, cooldownMs);

  // keepLaterLocks: the repo compares against the stored expiry inside its transaction, so
  // concurrent 429s can't shorten a longer lock (a read-then-write here would race).
  await updateProviderConnection(connectionId, {
    ...lockUpdate,
    testStatus: "unavailable",
    lastError: reason,
    errorCode: status,
    lastErrorAt: new Date().toISOString(),
    backoffLevel: newBackoffLevel ?? backoffLevel
  }, { keepLaterLocks: true });

  // A cached quota read from before this 429 must not be used to reopen the lock.
  if (providerId === "claude" && conn?.accessToken) invalidateClaudeUsageCache(conn.accessToken);

  const lockKey = Object.keys(lockUpdate)[0];
  const connName = conn?.displayName || conn?.name || conn?.email || connectionId.slice(0, 8);
  log.warn("AUTH", `${connName} locked ${lockKey} for ${Math.round(cooldownMs / 1000)}s [${status}]`);

  if (provider && status && reason) {
    console.error(`❌ ${provider} [${status}]: ${reason}`);
  }

  return { shouldFallback: true, cooldownMs };
}

// ── Quota page → lock sync ──────────────────────────────────────────────────
const QUOTA_SYNC_PROVIDERS = new Set(["codex", "claude"]);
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
function quotaScopes(providerId, usage, fresh, now) {
  const q = usage.quotas;
  const lockedModels = Object.keys(fresh).filter((k) => k.startsWith(MODEL_LOCK_PREFIX) && k !== MODEL_LOCK_ALL && fresh[k]);
  const modelOf = (key) => key.slice(MODEL_LOCK_PREFIX.length);

  if (providerId === "codex") {
    return [
      // With credits left the account still serves requests: only an upstream 429 may lock it.
      {
        summary: summarizeWindows([q.session, q.weekly], now, usage.limitReached),
        keys: [MODEL_LOCK_ALL],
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

/**
 * Re-align quota locks with a live quota read (quota page load / refresh).
 * Providers can reset early or move the reset time, so the lock follows the quota:
 * exhausted → lock until the latest reset; available again → drop the 429 lock.
 * Never touches non-429 locks, never reopens from stale data. Errors are swallowed.
 */
export async function syncQuotaLocks(connection, usage, { fetchStartedAt } = {}) {
  try {
    const providerId = resolveProviderId(connection?.provider);
    if (!QUOTA_SYNC_PROVIDERS.has(providerId) || !connection?.id) return;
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
    const activeMs = (key) => {
      const t = fresh[key] ? Date.parse(fresh[key]) : NaN;
      return Number.isFinite(t) && t > now ? t : null;
    };

    const patch = {};
    let locked = false;
    let cleared = false;
    for (const { summary, keys, canCreate } of quotaScopes(providerId, usage, fresh, now)) {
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
    await updateProviderConnection(connection.id, patch);
    log.info("AUTH", `${fresh.displayName || fresh.name || fresh.email || connection.id.slice(0, 8)} quota sync → ${JSON.stringify(patch)}`);
  } catch (error) {
    log.warn("AUTH", `quota lock sync failed: ${error.message}`);
  }
}

/**
 * After a successful manual quota reset (Claude grant / Codex credit), reopen 429 quota locks
 * and stamp quotaResetAt so in-flight pre-reset usage reads can't lock the account again.
 * If the account is still exhausted, the next request simply locks it again.
 */
export async function clearQuotaLocks(connectionId) {
  try {
    const fresh = await getProviderConnectionById(connectionId);
    if (!fresh) return;
    // Reset marker: usage reads started before it must not re-create the lock (see syncQuotaLocks).
    const patch = { quotaResetAt: new Date().toISOString() };
    // testStatus "active" makes the repo clear every modelLock_* and the error fields.
    if (Number(fresh.errorCode) === 429) patch.testStatus = "active";
    await updateProviderConnection(connectionId, patch);
  } catch (error) {
    log.warn("AUTH", `quota lock clear failed: ${error.message}`);
  }
}

/**
 * Clear account error status on successful request.
 * - Clears modelLock_${model} (the model that just succeeded)
 * - Lazy-cleans any other expired modelLock_* keys
 * - Resets error state only if no active locks remain
 * @param {string} connectionId
 * @param {object} currentConnection - credentials object (has _connection) or raw connection
 * @param {string|null} model - model that succeeded
 */
export async function clearAccountError(connectionId, currentConnection, model = null) {
  if (!connectionId || connectionId === "noauth") return;
  const conn = currentConnection._connection || currentConnection;
  const now = Date.now();
  const allLockKeys = Object.keys(conn).filter(k => k.startsWith("modelLock_"));

  if (!conn.testStatus && !conn.lastError && allLockKeys.length === 0) return;

  // Keys to clear: current model's lock + all expired locks
  const keysToClear = allLockKeys.filter(k => {
    if (model && k === `modelLock_${model}`) return true; // succeeded model
    if (model && k === "modelLock___all") return true;    // account-level lock
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() <= now;   // expired
  });

  if (keysToClear.length === 0 && conn.testStatus !== "unavailable" && !conn.lastError) return;

  // Check if any active locks remain after clearing
  const remainingActiveLocks = allLockKeys.filter(k => {
    if (keysToClear.includes(k)) return false;
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() > now;
  });

  const clearObj = Object.fromEntries(keysToClear.map(k => [k, null]));

  // Only reset error state if no active locks remain
  if (remainingActiveLocks.length === 0) {
    Object.assign(clearObj, {
      testStatus: "active",
      lastError: null,
      errorCode: null,
      lastErrorAt: null,
      backoffLevel: 0
    });
  }

  await updateProviderConnection(connectionId, clearObj);
}

/**
 * Extract API key from request headers
 */
export function extractApiKey(request) {
  // Check Authorization header first
  const authHeader = request.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) {
    return authHeader.slice(7);
  }

  // Check Anthropic x-api-key header
  const xApiKey = request.headers.get("x-api-key");
  if (xApiKey) {
    return xApiKey;
  }

  return null;
}

/**
 * Validate API key (optional - for local use can skip)
 */
export async function isValidApiKey(apiKey) {
  if (!apiKey) return false;
  return await validateApiKey(apiKey);
}
