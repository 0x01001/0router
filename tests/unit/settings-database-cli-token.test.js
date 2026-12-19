import { describe, it, expect, vi, beforeEach } from "vitest";

// /api/settings/database exports/imports every provider credential. Skipping the password
// re-check must require the real machine-bound CLI token, not just the header's presence.
const mocks = vi.hoisted(() => ({
  exportDb: vi.fn(),
  importDb: vi.fn(),
  getSettings: vi.fn(),
  verifyDashboardPassword: vi.fn(),
  getConsistentMachineId: vi.fn(),
}));

vi.mock("next/server", () => ({
  NextResponse: {
    next: vi.fn(),
    json: vi.fn((body, init) => ({ status: init?.status || 200, body })),
    redirect: vi.fn(),
  },
}));
vi.mock("@/lib/localDb", () => ({
  exportDb: mocks.exportDb,
  importDb: mocks.importDb,
  getSettings: mocks.getSettings,
  validateApiKey: vi.fn(),
}));
vi.mock("@/lib/network/outboundProxy", () => ({ applyOutboundProxyEnv: vi.fn() }));
vi.mock("@/lib/auth/dashboardSession", () => ({
  verifyDashboardPassword: mocks.verifyDashboardPassword,
  verifyDashboardAuthToken: vi.fn(),
}));
vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: mocks.getConsistentMachineId }));

const { GET, POST } = await import("../../src/app/api/settings/database/route.js");

const VALID_CLI_TOKEN = "machine-bound-cli-token";

function getRequest(headers = {}) {
  return { headers: new Headers(headers) };
}

function postRequest(body, headers = {}) {
  return { headers: new Headers(headers), json: async () => body };
}

describe("settings/database CLI token bypass", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getConsistentMachineId.mockResolvedValue(VALID_CLI_TOKEN);
    mocks.verifyDashboardPassword.mockImplementation(async (pw) => pw === "correct-password");
    mocks.exportDb.mockResolvedValue({ providerConnections: [{ accessToken: "secret" }] });
    mocks.getSettings.mockResolvedValue({});
  });

  it("GET rejects a forged CLI token header without the password", async () => {
    const res = await GET(getRequest({ "x-9r-cli-token": "anything" }));
    expect(res.status).toBe(401);
    expect(mocks.exportDb).not.toHaveBeenCalled();
  });

  it("GET rejects an empty request", async () => {
    const res = await GET(getRequest());
    expect(res.status).toBe(401);
    expect(mocks.exportDb).not.toHaveBeenCalled();
  });

  it("GET exports with the valid CLI token", async () => {
    const res = await GET(getRequest({ "x-9r-cli-token": VALID_CLI_TOKEN }));
    expect(res.status).toBe(200);
    expect(mocks.exportDb).toHaveBeenCalledOnce();
  });

  it("GET exports with a forged CLI token but the correct password", async () => {
    const res = await GET(getRequest({ "x-9r-cli-token": "anything", "x-9r-password": "correct-password" }));
    expect(res.status).toBe(200);
    expect(mocks.exportDb).toHaveBeenCalledOnce();
  });

  it("POST rejects a forged CLI token header without the password", async () => {
    const res = await POST(postRequest({ providerConnections: [] }, { "x-9r-cli-token": "anything" }));
    expect(res.status).toBe(401);
    expect(mocks.importDb).not.toHaveBeenCalled();
  });

  it("POST imports with the valid CLI token", async () => {
    const res = await POST(postRequest({ providerConnections: [] }, { "x-9r-cli-token": VALID_CLI_TOKEN }));
    expect(res.status).toBe(200);
    expect(mocks.importDb).toHaveBeenCalledWith({ providerConnections: [] });
  });

  it("POST imports with the correct password and strips it from the payload", async () => {
    const res = await POST(postRequest({ password: "correct-password", providerConnections: [] }));
    expect(res.status).toBe(200);
    expect(mocks.importDb).toHaveBeenCalledWith({ providerConnections: [] });
  });
});
