import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getProviderConnectionById: vi.fn(),
  getAdapter: vi.fn(),
  updateProviderConnection: vi.fn(),
  getSettings: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
  refreshAndUpdateCredentials: vi.fn(),
  getCodexUsage: vi.fn(),
}));

vi.mock("@/lib/db/driver.js", () => ({ getAdapter: mocks.getAdapter }));
vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: mocks.getProviderConnectionById,
  getProviderConnections: mocks.getProviderConnections,
  updateProviderConnection: mocks.updateProviderConnection,
  getSettings: mocks.getSettings,
  getProxyPools: vi.fn(),
  validateApiKey: vi.fn(),
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig,
  pickProxyPoolId: vi.fn(),
}));
vi.mock("@/shared/constants/providers.js", () => ({
  FREE_PROVIDERS: {},
  resolveProviderId: (provider) => provider,
}));
vi.mock("@/sse/services/antigravityQuota.js", () => ({
  getAntigravityQuotaCache: () => new Map(),
  getAntigravityModelQuota: () => null,
}));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));
vi.mock("@/app/api/usage/[connectionId]/route.js", () => ({
  refreshAndUpdateCredentials: mocks.refreshAndUpdateCredentials,
}));
vi.mock("open-sse/services/usage.js", () => ({
  getCodexUsage: mocks.getCodexUsage,
  getCodexRateLimitResetCredits: vi.fn(),
  consumeCodexRateLimitResetCredit: vi.fn(),
  consumeClaudeResetGrant: vi.fn(),
  getUsageForProvider: vi.fn(),
}));

const MODEL = "gpt-6.2-sol";
const REVIEW = "gpt-5.6-sol-review-high-fast";
const healthy = { limitReached: false, quotas: { session: { remaining: 90 } } };
const LOCK_UNTIL = "2099-01-01T00:00:00.000Z";

function lockedConnection(overrides = {}) {
  return {
    id: "codex-1",
    provider: "codex",
    authType: "oauth",
    accessToken: "token",
    isActive: true,
    testStatus: "unavailable",
    errorCode: 429,
    lastError: "[429]: The usage limit has been reached",
    lastErrorAt: "2026-11-30T12:07:11.717Z",
    providerSpecificData: {},
    [`modelLock_${MODEL}`]: LOCK_UNTIL,
    ...overrides,
  };
}

function clearedConnection(connection) {
  return {
    ...connection,
    testStatus: "active",
    errorCode: null,
    lastError: null,
    [`modelLock_${MODEL}`]: null,
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-08T00:00:00Z"));
  mocks.getProviderConnectionById.mockResolvedValue(lockedConnection());
  mocks.updateProviderConnection.mockImplementation(async (id, patch) => ({ id, ...patch }));
  mocks.resolveConnectionProxyConfig.mockResolvedValue({});
  mocks.getSettings.mockResolvedValue({ providerStrategies: {} });
  mocks.refreshAndUpdateCredentials.mockImplementation(async (connection) => ({ connection, refreshed: false }));
});

afterEach(() => vi.useRealTimers());

describe("Codex usage lock recovery", () => {
  it("clears a stale lock when upstream reports the limit is gone", async () => {
    const locked = lockedConnection();
    mocks.getProviderConnections.mockResolvedValue([locked]);
    mocks.getCodexUsage.mockResolvedValue(healthy);

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(true);
    expect(mocks.getCodexUsage).toHaveBeenCalledWith("token", expect.objectContaining({ strictProxy: false }));
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("codex-1", expect.objectContaining({
      testStatus: "active",
      [`modelLock_${MODEL}`]: null,
    }), expect.anything());
  });

  it("recovers main quota without activating or clearing Review and unrelated locks", async () => {
    const locked = lockedConnection({ modelLock___all: LOCK_UNTIL, [`modelLock_${REVIEW}`]: LOCK_UNTIL, modelLock_other: LOCK_UNTIL });
    mocks.getProviderConnections.mockResolvedValue([locked]);
    mocks.getProviderConnectionById.mockResolvedValue(locked);
    mocks.getCodexUsage.mockResolvedValue({ ...healthy, quotas: { ...healthy.quotas, review_weekly: { remaining: 0 } } });
    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");
    expect(await recoverCodexRateLimitLocks("codex", MODEL)).toBe(true);
    expect(mocks.updateProviderConnection.mock.calls[0][1]).toEqual({ modelLock___all: null, [`modelLock_${MODEL}`]: null });
  });

  it.each([
    ["missing", {}, false],
    ["weekly exhausted", { review_session: { remaining: 80 }, review_weekly: { remaining: 0 } }, false],
    ["flagged", { review_weekly: { remaining: 90 } }, true],
  ])("keeps the requested Review lock with main capacity but Review %s", async (_, windows, reviewLimitReached) => {
    const locked = lockedConnection({ [`modelLock_${REVIEW}`]: LOCK_UNTIL });
    mocks.getProviderConnections.mockResolvedValue([locked]);
    mocks.getProviderConnectionById.mockResolvedValue(locked);
    mocks.getCodexUsage.mockResolvedValue({ ...healthy, reviewLimitReached, quotas: { ...healthy.quotas, ...windows } });
    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");
    expect(await recoverCodexRateLimitLocks("codex", REVIEW)).toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("can release main quota without retrying a still exhausted Review request", async () => {
    const locked = lockedConnection({ modelLock___all: LOCK_UNTIL, [`modelLock_${REVIEW}`]: LOCK_UNTIL });
    mocks.getProviderConnections.mockResolvedValue([locked]);
    mocks.getProviderConnectionById.mockResolvedValue(locked);
    mocks.updateProviderConnection.mockImplementationOnce(async (_, patch) => ({ ...locked, ...patch }));
    mocks.getCodexUsage.mockResolvedValue({ ...healthy, reviewLimitReached: true });
    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");
    expect(await recoverCodexRateLimitLocks("codex", REVIEW)).toBe(false);
    expect(mocks.updateProviderConnection.mock.calls[0][1]).toEqual({ modelLock___all: null });
  });

  it("recovers Review with measured capacity, not an unrelated model", async () => {
    const locked = lockedConnection({ [`modelLock_${REVIEW}`]: LOCK_UNTIL });
    mocks.getProviderConnections.mockResolvedValue([locked]);
    mocks.getProviderConnectionById.mockResolvedValue(locked);
    mocks.getCodexUsage.mockResolvedValue({ ...healthy, quotas: { ...healthy.quotas, review_weekly: { remaining: 50 } } });
    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");
    expect(await recoverCodexRateLimitLocks("codex", REVIEW)).toBe(true);
    expect(mocks.updateProviderConnection.mock.calls[0][1]).toEqual({ [`modelLock_${REVIEW}`]: null });
  });

  it.each([
    { errorCode: 401 }, { errorCode: 503 }, { lastErrorAt: "2026-12-08T00:00:00.000Z" },
    { quotaResetAt: "2026-12-08T00:00:00.000Z" }, { modelLock_new: LOCK_UNTIL },
  ])("rejects a probe overtaken by %o even in the same millisecond", async (change) => {
    const locked = lockedConnection();
    mocks.getProviderConnections.mockResolvedValue([locked]);
    mocks.getCodexUsage.mockImplementationOnce(async () => {
      mocks.getProviderConnectionById.mockResolvedValue({ ...locked, ...change });
      return healthy;
    });
    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");
    expect(await recoverCodexRateLimitLocks("codex", MODEL)).toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("does not activate over a 429 added between the re-read and the transaction", async () => {
    const locked = lockedConnection();
    const run = vi.fn();
    mocks.getProviderConnections.mockResolvedValue([locked]);
    mocks.getCodexUsage.mockResolvedValue(healthy);
    mocks.getAdapter.mockResolvedValue({
      transaction: (fn) => fn(), run,
      get: () => ({ ...locked, data: JSON.stringify({ ...locked, modelLock_new: LOCK_UNTIL }) }),
    });
    const { updateProviderConnection } = await import("@/lib/db/repos/connectionsRepo.js");
    mocks.updateProviderConnection.mockImplementationOnce(updateProviderConnection);
    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");
    expect(await recoverCodexRateLimitLocks("codex", MODEL)).toBe(false);
    expect(mocks.getAdapter).toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("requires measured main quota, not a default false limit flag", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getCodexUsage.mockResolvedValue({ limitReached: false, quotas: {} });
    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");
    expect(await recoverCodexRateLimitLocks("codex", MODEL)).toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("keeps the lock while upstream still reports the limit", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getCodexUsage.mockResolvedValue({ limitReached: true });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("keeps the lock when the usage endpoint cannot answer", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getCodexUsage.mockResolvedValue({ message: "Codex connected. Usage API temporarily unavailable (503)." });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("probes the same connection again only after three minutes", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getCodexUsage.mockResolvedValue({ limitReached: true });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await recoverCodexRateLimitLocks("codex", MODEL);
    vi.advanceTimersByTime(179_999);
    await recoverCodexRateLimitLocks("codex", MODEL);
    expect(mocks.getCodexUsage).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await recoverCodexRateLimitLocks("codex", MODEL);
    expect(mocks.getCodexUsage).toHaveBeenCalledTimes(2);
  });

  it("fails open when the probe throws", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getCodexUsage.mockRejectedValue(new Error("network down"));

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("ignores providers other than Codex", async () => {
    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("claude", MODEL)).resolves.toBe(false);
    expect(mocks.getProviderConnections).not.toHaveBeenCalled();
  });

  it("retries account selection after clearing the stale lock", async () => {
    const locked = lockedConnection();
    mocks.getProviderConnections
      .mockResolvedValueOnce([locked])            // first selection: all locked
      .mockResolvedValueOnce([locked])            // recovery reads the lock
      .mockResolvedValue([clearedConnection(locked)]); // second selection: unlocked
    mocks.getCodexUsage.mockResolvedValue(healthy);

    const { getProviderCredentials } = await import("@/sse/services/auth.js");
    const credentials = await getProviderCredentials("codex", null, MODEL);

    expect(credentials).toMatchObject({ connectionId: "codex-1", availableAccountCount: 1 });
    expect(mocks.updateProviderConnection.mock.calls[0][1].testStatus).toBe("active");
  });
});
