/**
 * Recover Codex model locks invalidated by a usage reset outside 9router.
 *
 * A Codex usage_limit_reached response carries resets_at, and the local model
 * lock keeps that deadline. A reset credit consumed in the Codex app (or any
 * other out-of-band reset) frees the upstream window immediately, but the lock
 * would keep rejecting requests until the old deadline. Before reporting every
 * account as limited, ask the usage endpoint whether the limit is still in
 * force and clear the stale lock when it is not.
 */

import { getProviderConnections } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { isModelLockActive } from "open-sse/services/accountFallback.js";
import { recoverQuotaLocks } from "./quotaLocks.js";
import { getCodexUsage } from "open-sse/services/usage.js";
import * as log from "../utils/logger.js";

// A genuinely limited account keeps failing requests, so cap the probes at one
// usage read per connection every 3 min instead of adding one GET per request.
const PROBE_TTL_MS = 180_000;
const probeTimes = new Map();

function buildProxyOptions(config) {
  return {
    connectionProxyEnabled: config.connectionProxyEnabled === true,
    connectionProxyUrl: config.connectionProxyUrl || "",
    connectionNoProxy: config.connectionNoProxy || "",
    vercelRelayUrl: config.vercelRelayUrl || "",
    strictProxy: false,
  };
}

async function probeConnection(conn, model) {
  let connection = conn;
  try {
    const proxyConfig = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
    const proxyOptions = buildProxyOptions(proxyConfig);

    try {
      // The usage route itself imports auth, which registers this recovery hook.
      const { refreshAndUpdateCredentials } = await import("@/app/api/usage/[connectionId]/route.js");
      const refreshed = await refreshAndUpdateCredentials(connection, false, proxyOptions);
      connection = refreshed.connection || connection;
    } catch (refreshError) {
      log.debug("AUTH", `codex | refresh before usage probe failed: ${refreshError.message}`);
    }
    if (!connection.accessToken) return false;

    const fetchStartedAt = Date.now();
    const usage = await getCodexUsage(connection.accessToken, proxyOptions);
    return recoverQuotaLocks(conn, usage, model, fetchStartedAt);
  } catch (error) {
    log.debug("AUTH", `codex | usage recovery probe failed: ${error.message}`);
    return false;
  }
}

/**
 * Probe locked Codex connections and clear locks the upstream has released.
 * @param {string} providerId - resolved provider id
 * @param {string|null} model - requested model
 * @returns {Promise<boolean>} true when at least one connection was unlocked
 */
export async function recoverCodexRateLimitLocks(providerId, model) {
  if (providerId !== "codex") return false;

  try {
    const connections = await getProviderConnections({ provider: providerId, isActive: true });
    const now = Date.now();
    for (const [id, probedAt] of probeTimes) {
      if (now - probedAt >= PROBE_TTL_MS) probeTimes.delete(id);
    }

    const locked = connections.filter((conn) =>
      isModelLockActive(conn, model) && Number(conn.errorCode) === 429
    );
    if (locked.length === 0) return false;

    let recovered = false;
    for (const conn of locked) {
      if (now - (probeTimes.get(conn.id) || 0) < PROBE_TTL_MS) continue;
      // Claim the slot before awaiting so concurrent requests share one probe.
      probeTimes.set(conn.id, now);
      if (await probeConnection(conn, model)) recovered = true;
    }
    return recovered;
  } catch (error) {
    log.debug("AUTH", `codex | usage recovery failed: ${error.message}`);
    return false;
  }
}
