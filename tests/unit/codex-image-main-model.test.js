import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { resolveCodexImageMainModel } = await import("../../open-sse/handlers/imageProviders/codex.js");
const { _resetCodexModelCatalogCache } = await import("../../open-sse/services/codexModelCatalog.js");

const CREDS = { accessToken: "codex-token", providerSpecificData: { chatgptAccountId: "account-123" } };

// Only the models catalog is answered; anything else (e.g. npm version lookup) 404s.
function mockCatalog(models, { status = 200 } = {}) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (String(url).includes("/codex/models")) {
      return new Response(JSON.stringify({ models }), { status });
    }
    return new Response("{}", { status: 404 });
  });
}

function catalogCalls(spy) {
  return spy.mock.calls.filter(([url]) => String(url).includes("/codex/models"));
}

beforeEach(() => {
  _resetCodexModelCatalogCache();
  vi.stubEnv("CODEX_CLI_VERSION", "1.2.3");
  vi.stubEnv("CODEX_IMAGE_MAIN_MODEL", "");
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("resolveCodexImageMainModel", () => {
  it("uses env CODEX_IMAGE_MAIN_MODEL as-is without fetching the catalog", async () => {
    vi.stubEnv("CODEX_IMAGE_MAIN_MODEL", " gpt-6.2-astra ");
    const spy = mockCatalog([{ slug: "gpt-6.1-sol", visibility: "list", priority: 1 }]);
    expect(await resolveCodexImageMainModel(CREDS)).toBe("gpt-6.2-astra");
    expect(catalogCalls(spy)).toHaveLength(0);
  });

  it("prefers gpt-6.1-sol when the account catalog has it", async () => {
    mockCatalog([
      { slug: "gpt-6.2-sol", visibility: "list", priority: 1 },
      { slug: "gpt-6.1-sol", visibility: "list", priority: 5 },
    ]);
    expect(await resolveCodexImageMainModel(CREDS)).toBe("gpt-6.1-sol");
  });

  it("falls back to the highest-priority listed model, skipping hidden ones", async () => {
    mockCatalog([
      { slug: "gpt-5.6-sol", visibility: "list", priority: 9 },
      { slug: "gpt-reserve", visibility: "hide", priority: 1 },
      { slug: "gpt-6.2-sol", visibility: "list", priority: 2 },
    ]);
    expect(await resolveCodexImageMainModel(CREDS)).toBe("gpt-6.2-sol");
  });

  it("fails open to gpt-6.1-sol when the catalog request errors", async () => {
    mockCatalog([], { status: 500 });
    expect(await resolveCodexImageMainModel(CREDS)).toBe("gpt-6.1-sol");
  });

  it("fails open to gpt-6.1-sol when fetch throws", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    expect(await resolveCodexImageMainModel(CREDS)).toBe("gpt-6.1-sol");
  });

  it("sends Codex identity headers and caches the catalog per account", async () => {
    const spy = mockCatalog([{ slug: "gpt-6.2-sol", visibility: "list", priority: 1 }]);
    await resolveCodexImageMainModel(CREDS);
    await resolveCodexImageMainModel(CREDS);
    const calls = catalogCalls(spy);
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe("https://chatgpt.com/backend-api/codex/models?client_version=1.2.3");
    expect(calls[0][1].headers).toMatchObject({
      authorization: "Bearer codex-token",
      "chatgpt-account-id": "account-123",
      originator: "codex_cli_rs",
      version: "1.2.3",
    });

    await resolveCodexImageMainModel({ ...CREDS, providerSpecificData: { chatgptAccountId: "account-456" } });
    expect(catalogCalls(spy)).toHaveLength(2);
  });
});
