import { getRestrictedIngressConfig, writeIngressAuditEvent } from "./index.js";

/**
 * Boot check: warn loudly (console + ingress-audit.jsonl) if MODE=enforce &&
 * REQUIRE_RESTRICTED_KEY=true with 0 active non-expired restricted keys.
 */
export async function checkRestrictedIngressBootReadiness() {
  const config = getRestrictedIngressConfig(process.env, { dedupeWarnings: true });
  if (config.mode !== "enforce" || !config.requireRestrictedKey) {
    return { warned: false, activeRestrictedCount: null };
  }

  const { getApiKeys } = await import("@/lib/db/repos/apiKeysRepo.js");
  const { isKeyExpired } = await import("@/shared/utils/keyLimits.js");
  const keys = await getApiKeys();
  const activeRestricted = (keys || []).filter(
    (k) => k && k.isActive === true && k.access?.restricted === true && !isKeyExpired(k)
  );

  if (activeRestricted.length === 0) {
    writeIngressAuditEvent({
      mode: config.mode,
      action: "boot_warning",
      reason: "no_active_restricted_keys",
      message:
        "RESTRICTED_INGRESS_MODE=enforce and RESTRICTED_INGRESS_REQUIRE_RESTRICTED_KEY=true, " +
        "but SQLite has 0 active non-expired API keys with access.restricted=true. " +
        "All restricted-ingress requests will be rejected with 403 until at least one restricted key is created/enabled.",
    });
    return { warned: true, activeRestrictedCount: 0 };
  }
  return { warned: false, activeRestrictedCount: activeRestricted.length };
}
