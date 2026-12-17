export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { initConsoleLogCapture } = await import("@/lib/consoleLogBuffer");
    initConsoleLogCapture();

    // Server-only: lets capabilities.js read the synced catalog without pulling
    // node:fs into the dashboard's browser bundle.
    const { installCatalogSource } = await import("open-sse/providers/catalogOverride.js");
    await installCatalogSource();

    // Server-only: the caps a user declared for a custom model live in the
    // database; handed to capabilities.js the same way.
    const { installCustomCapsSource } = await import("open-sse/providers/customCapsOverride.js");
    await installCustomCapsSource();

    const { startModelCatalogSync } = await import("@/lib/modelCatalog/sync.js");
    startModelCatalogSync();

    // Restricted ingress boot check: warn loudly (console + ingress-audit.jsonl) if
    // MODE=enforce && REQUIRE_RESTRICTED_KEY=true with 0 active non-expired restricted keys.
    try {
      await checkRestrictedIngressBootReadiness();
    } catch (e) {
      console.warn("[INGRESS] Boot readiness check failed:", e?.message || e);
    }
  }
}

export async function checkRestrictedIngressBootReadiness() {
  const coreMod = await import("../restricted-ingress-core.cjs");
  const core = coreMod.default || coreMod;
  const config = core.getRestrictedIngressConfig(process.env, { dedupeWarnings: true });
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
    core.writeIngressAuditEvent({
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
