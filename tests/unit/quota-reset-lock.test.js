import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
}));

vi.mock("@/lib/localDb", () => dbMocks);
vi.mock("@/lib/network/connectionProxy", () => ({
  pickProxyPoolId: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
}));
vi.mock("@/shared/constants/providers.js", () => ({
  FREE_PROVIDERS: {},
  resolveProviderId: (provider) => ({ cx: "codex", cc: "claude" }[provider] || provider),
}));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

const { markAccountUnavailable, syncQuotaLocks, clearQuotaLocks } = await import("../../src/sse/services/auth.js");
const { isModelLockActive } = await import("../../open-sse/services/accountFallback.js");
const { isCodexReviewModel } = await import("../../open-sse/config/providerModels.js");
const { parseClaudeQuotaReset, DefaultExecutor } = await import("../../open-sse/executors/default.js");
const { CodexExecutor } = await import("../../open-sse/executors/codex.js");
const { createErrorResult } = await import("../../open-sse/utils/error.js");

const NOW = new Date("2026-12-07T10:00:00.000Z").getTime();
const H = 60 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();
const sec = (ms) => String(Math.floor(ms / 1000));
const lastPatch = () => dbMocks.updateProviderConnection.mock.calls.at(-1)?.[1];
const headers = (obj) => new Headers(Object.entries(obj).map(([k, v]) => [`anthropic-ratelimit-unified${k}`, v]));

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  dbMocks.getProviderConnections.mockResolvedValue([{ id: "acc-a", name: "acc-a" }]);
});
afterEach(() => vi.useRealTimers());

describe("isModelLockActive", () => {
  it("an expired per-model lock does not mask an active account lock", () => {
    const conn = { "modelLock_gpt-5.5": iso(NOW - H), modelLock___all: iso(NOW + 5 * H) };
    expect(isModelLockActive(conn, "gpt-5.5")).toBe(true);
  });
  it("is false when every lock is expired", () => {
    expect(isModelLockActive({ "modelLock_gpt-5.5": iso(NOW - 1), modelLock___all: iso(NOW - 1) }, "gpt-5.5")).toBe(false);
  });
});

describe("markAccountUnavailable", () => {
  it("codex: lockAll locks the whole account until the exact reset (no 30-minute cap)", async () => {
    await markAccountUnavailable("acc-a", 429, "usage limit", "codex", "gpt-5.5", NOW + 5 * H, true);
    expect(lastPatch()).toMatchObject({ modelLock___all: iso(NOW + 5 * H), errorCode: 429, testStatus: "unavailable" });
    expect(lastPatch()["modelLock_gpt-5.5"]).toBeUndefined();
  });

  it("resolves aliases (cx) for the uncapped rule and the lookup", async () => {
    await markAccountUnavailable("acc-a", 429, "usage limit", "cx", "gpt-5.5", NOW + 5 * H, true);
    expect(dbMocks.getProviderConnections).toHaveBeenCalledWith({ provider: "codex" });
    expect(lastPatch().modelLock___all).toBe(iso(NOW + 5 * H));
  });

  it("without lockAll the lock stays per model", async () => {
    await markAccountUnavailable("acc-a", 429, "usage limit", "codex", "codex-auto-review", NOW + 5 * H, false);
    expect(lastPatch()).toMatchObject({ "modelLock_codex-auto-review": iso(NOW + 5 * H) });
  });

  it("other providers keep the 30-minute cap", async () => {
    await markAccountUnavailable("acc-a", 429, "limit", "glm", "glm-5", NOW + 5 * H);
    expect(lastPatch()["modelLock_glm-5"]).toBe(iso(NOW + 30 * 60 * 1000));
  });

  it("caps absurd resets at 8 days and ignores NaN/Infinity", async () => {
    await markAccountUnavailable("acc-a", 429, "limit", "claude", "m", NOW * 1000, true);
    expect(lastPatch().modelLock___all).toBe(iso(NOW + 8 * 24 * H));
    // A weekly reset slightly past 7 days is kept exactly
    await markAccountUnavailable("acc-a", 429, "limit", "codex", "m", NOW + 7 * 24 * H + 10 * 60 * 1000, true);
    expect(lastPatch().modelLock___all).toBe(iso(NOW + 7 * 24 * H + 10 * 60 * 1000));
    await expect(markAccountUnavailable("acc-a", 429, "limit", "claude", "m", Infinity, true)).resolves.toBeTruthy();
    await expect(markAccountUnavailable("acc-a", 429, "limit", "claude", "m", NaN, true)).resolves.toBeTruthy();
  });

  it("asks the repo to keep a later stored lock (atomic, inside its transaction)", async () => {
    await markAccountUnavailable("acc-a", 429, "limit", "claude", "m", NOW + 5 * H, true);
    expect(dbMocks.updateProviderConnection.mock.calls.at(-1)[2]).toEqual({ keepLaterLocks: true });
  });
});

describe("executor parseError", () => {
  it("codex usage_limit_reached returns lockAll with resets_at", () => {
    const body = JSON.stringify({ error: { type: "usage_limit_reached", message: "limit", resets_at: (NOW + 5 * H) / 1000 } });
    const parsed = new CodexExecutor().parseError(new Response(null, { status: 429 }), body);
    expect(parsed).toMatchObject({ status: 429, resetsAtMs: NOW + 5 * H, lockAll: true });
  });

  it("codex other 429 has no lockAll", () => {
    const parsed = new CodexExecutor().parseError(new Response(null, { status: 429 }), JSON.stringify({ error: { type: "rate_limit" } }));
    expect(parsed.lockAll).toBeUndefined();
  });

  it("isCodexReviewModel covers review ids and variants only", () => {
    for (const id of ["codex-auto-review", "gpt-5.6-sol-review(high)", "gpt-5.6-sol-review-high-fast", "gpt-6.2-sol-review"]) {
      expect(isCodexReviewModel(id)).toBe(true);
    }
    for (const id of ["gpt-5.5", "gpt-5.6-sol-high", "", null]) expect(isCodexReviewModel(id)).toBe(false);
  });
});

describe("parseClaudeQuotaReset", () => {
  const r5 = NOW + 5 * H;
  const r7 = NOW + 6 * 24 * H;

  it("5h rejected only → 5h reset, lockAll", () => {
    expect(parseClaudeQuotaReset(headers({ "-5h-status": "rejected", "-5h-reset": sec(r5), "-7d-status": "allowed", "-7d-reset": sec(r7) })))
      .toEqual({ resetsAtMs: Math.floor(r5 / 1000) * 1000, lockAll: true });
  });

  it("7d rejected (with or without 5h) → latest reset, even with an odd claim", () => {
    const h = headers({ "-5h-status": "rejected", "-5h-reset": sec(r5), "-7d-status": "rejected", "-7d-reset": sec(r7), "-representative-claim": "weird" });
    expect(parseClaudeQuotaReset(h)).toEqual({ resetsAtMs: Math.floor(r7 / 1000) * 1000, lockAll: true });
  });

  it("unified rejected: account claims lock all, model claims lock the model", () => {
    const base = { "-status": "rejected", "-reset": sec(r7) };
    expect(parseClaudeQuotaReset(headers({ ...base, "-representative-claim": "seven_day" })).lockAll).toBe(true);
    expect(parseClaudeQuotaReset(headers({ ...base, "-representative-claim": "seven_day_opus" })).lockAll).toBe(false);
  });

  it("overage-only rejection, past/NaN resets or missing headers → null", () => {
    expect(parseClaudeQuotaReset(headers({ "-overage-status": "rejected", "-status": "allowed", "-reset": sec(r5) }))).toBeNull();
    expect(parseClaudeQuotaReset(headers({ "-status": "rejected", "-reset": sec(NOW - H) }))).toBeNull();
    expect(parseClaudeQuotaReset(headers({ "-status": "rejected", "-reset": "abc" }))).toBeNull();
    expect(parseClaudeQuotaReset(new Headers({ "x-should-retry": "true" }))).toBeNull();
  });

  it("only the claude provider uses it; anthropic API key falls back", () => {
    const res = () => new Response(null, { status: 429, headers: headers({ "-status": "rejected", "-reset": sec(r5), "-representative-claim": "five_hour" }) });
    const body = JSON.stringify({ error: { message: "quota" } });
    expect(new DefaultExecutor("claude").parseError(res(), body)).toMatchObject({ resetsAtMs: Math.floor(r5 / 1000) * 1000, lockAll: true, message: "quota" });
    expect(new DefaultExecutor("anthropic").parseError(res(), body).lockAll).toBeUndefined();
  });
});

describe("createErrorResult", () => {
  it("keeps extraHeaders as 4th arg and lockAll as 5th", () => {
    const r = createErrorResult(429, "x", NOW + H, { "retry-after": "10" }, true);
    expect(r.lockAll).toBe(true);
    expect(r.response.headers.get("retry-after")).toBe("10");
  });
});

describe("syncQuotaLocks", () => {
  const codexUsage = (session, weekly, extra = {}) => ({
    plan: "plus",
    quotas: { session: { remaining: session, resetAt: iso(NOW + 2 * H) }, weekly: { remaining: weekly, resetAt: iso(NOW + 3 * 24 * H) } },
    ...extra,
  });

  it("closed loop: clean → exhausted locks with 429 → recovered clears and reactivates", async () => {
    dbMocks.getProviderConnectionById.mockResolvedValueOnce({ id: "acc-a", errorCode: null, testStatus: "active" });
    await syncQuotaLocks({ id: "acc-a", provider: "codex" }, codexUsage(0, 0));
    const locked = lastPatch();
    expect(locked).toMatchObject({ modelLock___all: iso(NOW + 3 * 24 * H), errorCode: 429, testStatus: "unavailable" });

    dbMocks.getProviderConnectionById.mockResolvedValueOnce({ id: "acc-a", ...locked });
    await syncQuotaLocks({ id: "acc-a", provider: "codex" }, codexUsage(50, 80), { fetchStartedAt: NOW + 1000 });
    expect(lastPatch()).toMatchObject({ modelLock___all: null, testStatus: "active", errorCode: null });
  });

  it("moves an existing lock to the new reset time", async () => {
    dbMocks.getProviderConnectionById.mockResolvedValue({ id: "acc-a", errorCode: 429, modelLock___all: iso(NOW + 5 * 24 * H), lastErrorAt: iso(NOW - H) });
    await syncQuotaLocks({ id: "acc-a", provider: "codex" }, codexUsage(0, 100), { fetchStartedAt: NOW });
    expect(lastPatch().modelLock___all).toBe(iso(NOW + 2 * H));
  });

  it("exhausted without a future reset (or limitReached) keeps the lock", async () => {
    dbMocks.getProviderConnectionById.mockResolvedValue({ id: "acc-a", errorCode: 429, modelLock___all: iso(NOW + H), lastErrorAt: iso(NOW - H) });
    await syncQuotaLocks({ id: "acc-a", provider: "codex" }, { quotas: { session: { remaining: 0, resetAt: null } } });
    await syncQuotaLocks({ id: "acc-a", provider: "codex" }, codexUsage(40, 40, { limitReached: true }));
    expect(dbMocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("never reopens from stale/older data, empty or legacy payloads, or non-429 locks", async () => {
    const locked = { id: "acc-a", errorCode: 429, modelLock___all: iso(NOW + H), lastErrorAt: iso(NOW) };
    dbMocks.getProviderConnectionById.mockResolvedValue(locked);
    const claudeOk = { plan: "Claude Code", quotas: { "session (5h)": { remaining: 90, resetAt: iso(NOW + H) } } };
    await syncQuotaLocks({ id: "acc-a", provider: "claude" }, { ...claudeOk, _meta: { fetchedAt: NOW + 1, isStale: true } });
    await syncQuotaLocks({ id: "acc-a", provider: "claude" }, { ...claudeOk, _meta: { fetchedAt: NOW - 1000, isStale: false } });
    await syncQuotaLocks({ id: "acc-a", provider: "claude" }, { plan: "Pro", quotas: { five_hour: 1 } });
    await syncQuotaLocks({ id: "acc-a", provider: "codex" }, { quotas: {} });
    await syncQuotaLocks({ id: "acc-a", provider: "codex" }, { message: "unavailable" });
    await syncQuotaLocks({ id: "acc-a", provider: "glm" }, codexUsage(100, 100));
    dbMocks.getProviderConnectionById.mockResolvedValue({ ...locked, errorCode: 401 });
    await syncQuotaLocks({ id: "acc-a", provider: "codex" }, codexUsage(100, 100), { fetchStartedAt: NOW + 1 });
    expect(dbMocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("codex review: session left but weekly exhausted keeps review locks", async () => {
    dbMocks.getProviderConnectionById.mockResolvedValue({
      id: "acc-a", errorCode: 429, lastErrorAt: iso(NOW - H),
      "modelLock_codex-auto-review": iso(NOW + H),
    });
    await syncQuotaLocks({ id: "acc-a", provider: "codex" }, {
      quotas: {
        session: { remaining: 100, resetAt: iso(NOW + H) },
        review_session: { remaining: 50, resetAt: iso(NOW + H) },
        review_weekly: { remaining: 0, resetAt: iso(NOW + 4 * 24 * H) },
      },
    }, { fetchStartedAt: NOW });
    expect(lastPatch()["modelLock_codex-auto-review"]).toBe(iso(NOW + 4 * 24 * H));
    expect(lastPatch().modelLock___all).toBeUndefined();
  });

  it("claude model window updates only existing matching locks, ignores product buckets", async () => {
    dbMocks.getProviderConnectionById.mockResolvedValue({
      id: "acc-a", errorCode: 429, lastErrorAt: iso(NOW - H),
      "modelLock_claude-opus-4-5": iso(NOW + H),
      "modelLock_claude-sonnet-4-5": iso(NOW + H),
    });
    await syncQuotaLocks({ id: "acc-a", provider: "claude" }, {
      plan: "Claude Code",
      _meta: { fetchedAt: NOW, isStale: false },
      quotas: {
        "session (5h)": { remaining: 80, resetAt: iso(NOW + H) },
        "weekly (7d)": { remaining: 60, resetAt: iso(NOW + 5 * 24 * H) },
        "weekly opus (7d)": { remaining: 0, resetAt: iso(NOW + 2 * 24 * H) },
        "weekly oauth_apps (7d)": { remaining: 0, resetAt: iso(NOW + 3 * 24 * H) },
      },
    });
    const patch = lastPatch();
    expect(patch["modelLock_claude-opus-4-5"]).toBe(iso(NOW + 2 * 24 * H));
    expect(patch["modelLock_claude-sonnet-4-5"]).toBeUndefined();
    expect(patch.modelLock___all).toBeUndefined();
    expect(patch.testStatus).toBe("unavailable");
  });

  it("claude: exhausted base quota with Extra Usage left does not create an account lock", async () => {
    dbMocks.getProviderConnectionById.mockResolvedValue({ id: "acc-a", errorCode: null, testStatus: "active" });
    const quotas = { "session (5h)": { remaining: 0, resetAt: iso(NOW + H) }, "weekly (7d)": { remaining: 10, resetAt: iso(NOW + 5 * 24 * H) } };
    await syncQuotaLocks({ id: "acc-a", provider: "claude" }, {
      plan: "Claude Code", _meta: { fetchedAt: NOW, isStale: false }, quotas,
      extraUsage: { is_enabled: true, monthly_limit: 5000, used_credits: 120, utilization: 2.4 },
    });
    expect(dbMocks.updateProviderConnection).not.toHaveBeenCalled();

    // Extra Usage spent (or disabled) → lock as usual
    await syncQuotaLocks({ id: "acc-a", provider: "claude" }, {
      plan: "Claude Code", _meta: { fetchedAt: NOW, isStale: false }, quotas,
      extraUsage: { is_enabled: true, monthly_limit: 5000, used_credits: 5000, utilization: 100 },
    });
    expect(lastPatch().modelLock___all).toBe(iso(NOW + H));
  });

  it("ignores usage reads started before a manual quota reset", async () => {
    dbMocks.getProviderConnectionById.mockResolvedValue({ id: "acc-a", errorCode: null, testStatus: "active", quotaResetAt: iso(NOW) });
    await syncQuotaLocks({ id: "acc-a", provider: "codex" }, codexUsage(0, 0), { fetchStartedAt: NOW - 5000 });
    expect(dbMocks.updateProviderConnection).not.toHaveBeenCalled();
    await syncQuotaLocks({ id: "acc-a", provider: "codex" }, codexUsage(0, 0), { fetchStartedAt: NOW + 1 });
    expect(lastPatch().modelLock___all).toBe(iso(NOW + 3 * 24 * H));
  });

  it("codex: exhausted quota with credits left does not create an account lock", async () => {
    dbMocks.getProviderConnectionById.mockResolvedValue({ id: "acc-a", errorCode: null, testStatus: "active" });
    for (const credits of [{ has_credits: true, balance: "12.5" }, { unlimited: true }, { has_credits: true }]) {
      await syncQuotaLocks({ id: "acc-a", provider: "codex" }, codexUsage(0, 0, { credits }), { fetchStartedAt: NOW });
    }
    expect(dbMocks.updateProviderConnection).not.toHaveBeenCalled();

    // No/zero credits → lock as usual
    await syncQuotaLocks({ id: "acc-a", provider: "codex" }, codexUsage(0, 0, { credits: { has_credits: true, balance: "0" } }), { fetchStartedAt: NOW });
    expect(lastPatch().modelLock___all).toBe(iso(NOW + 3 * 24 * H));
  });

  it("codex: credits do not stop an existing 429 lock from being moved", async () => {
    dbMocks.getProviderConnectionById.mockResolvedValue({ id: "acc-a", errorCode: 429, modelLock___all: iso(NOW + H), lastErrorAt: iso(NOW - H) });
    await syncQuotaLocks({ id: "acc-a", provider: "codex" }, codexUsage(0, 100, { credits: { has_credits: true, balance: "5" } }), { fetchStartedAt: NOW });
    expect(lastPatch().modelLock___all).toBe(iso(NOW + 2 * H));
  });

  it("swallows errors", async () => {
    dbMocks.getProviderConnectionById.mockRejectedValue(new Error("db down"));
    await expect(syncQuotaLocks({ id: "acc-a", provider: "codex" }, codexUsage(0, 0))).resolves.toBeUndefined();
  });
});

describe("clearQuotaLocks", () => {
  it("stamps the reset and reactivates only 429-locked accounts", async () => {
    dbMocks.getProviderConnectionById.mockResolvedValueOnce({ id: "acc-a", errorCode: 429 });
    await clearQuotaLocks("acc-a");
    expect(lastPatch()).toEqual({ quotaResetAt: iso(NOW), testStatus: "active" });
    dbMocks.getProviderConnectionById.mockResolvedValueOnce({ id: "acc-a", errorCode: 401 });
    await clearQuotaLocks("acc-a");
    expect(lastPatch()).toEqual({ quotaResetAt: iso(NOW) });
  });
});

describe("claude usage cache generation", () => {
  it("a fetch in flight during invalidation is not written back to the cache", async () => {
    vi.useRealTimers();
    const fetchMock = vi.fn();
    vi.doMock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: fetchMock }));
    vi.resetModules();
    const claude = await import("../../open-sse/services/usage/claude.js");
    const body = (u) => ({ ok: true, status: 200, json: async () => ({ five_hour: { utilization: u, resets_at: null } }) });

    let release;
    fetchMock.mockImplementationOnce(() => new Promise((r) => { release = () => r(body(100)); }));
    const inFlight = claude.getClaudeUsage("tok");
    claude.invalidateClaudeUsageCache("tok");
    release();
    expect((await inFlight).quotas["session (5h)"].used).toBe(100);

    fetchMock.mockResolvedValueOnce(body(10));
    expect((await claude.getClaudeUsage("tok")).quotas["session (5h)"].used).toBe(10);
    vi.doUnmock("../../open-sse/utils/proxyFetch.js");
  });
});
