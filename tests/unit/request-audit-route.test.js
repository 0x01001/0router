import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { SignJWT } from "jose";
import { NextRequest } from "next/server";

const SECRET_TEXT = vi.hoisted(() => {
  const secret = "request-audit-test-secret";
  vi.stubEnv("JWT_SECRET", secret);
  return secret;
});

const db = vi.hoisted(() => ({ get: vi.fn(), all: vi.fn() }));

vi.mock("@/lib/db/driver.js", () => ({ getAdapter: async () => db }));
vi.mock("@/lib/localDb", () => ({ getSettings: async () => ({ requireLogin: false }) }));
vi.mock("@/lib/dataDir", () => ({ DATA_DIR: "/nonexistent-test-data-dir" }));

const { createDashboardAuthToken } = await import("../../src/lib/auth/dashboardSession.js");
const { GET } = await import("../../src/app/api/usage/request-audit/route.js");

const ROW = {
  requestId: "req-1",
  apiKeyId: "key-1",
  apiKeyName: "ci",
  timestamp: "2026-12-21T00:00:00Z",
  endpoint: "/v1/chat/completions",
  status: "success",
  httpStatus: 200,
};

const call = (query = "", token) =>
  GET(new NextRequest(`http://localhost/api/usage/request-audit${query}`, {
    headers: token ? { cookie: `auth_token=${token}` } : {},
  }));

let admin;
beforeEach(async () => {
  vi.clearAllMocks();
  admin ??= await createDashboardAuthToken();
});
afterAll(() => vi.unstubAllEnvs());

describe("GET /api/usage/request-audit", () => {
  it("rejects missing, forged and non-authenticated sessions even with requireLogin=false", async () => {
    const forged = await new SignJWT({ authenticated: true }).setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("1h").sign(new TextEncoder().encode("attacker"));
    const notAuthed = await new SignJWT({ authenticated: false }).setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("1h").sign(new TextEncoder().encode(SECRET_TEXT));
    for (const token of [undefined, forged, notAuthed]) {
      const res = await call("?requestId=req-1", token);
      expect(res.status).toBe(401);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
    }
    expect(db.get).not.toHaveBeenCalled();
    expect(db.all).not.toHaveBeenCalled();
  });

  it("returns paginated metadata only, filtered by apiKeyId and apiKeyName", async () => {
    db.get.mockReturnValue({ c: 3 });
    db.all.mockReturnValue([ROW]);

    const res = await call("?apiKeyId=key-1&apiKeyName=ci&page=2&pageSize=2", admin);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      items: [ROW],
      pagination: { page: 2, pageSize: 2, totalItems: 3, totalPages: 2 },
    });
    const [sql, params] = db.all.mock.calls[0];
    expect(sql).not.toMatch(/\brequest\b,|\bresponse\b/);
    expect(params).toEqual(["key-1", "ci", 2, 2]);
  });

  it("returns full parsed detail by requestId and 404 when absent", async () => {
    db.get.mockReturnValueOnce({ ...ROW, request: '{"model":"m"}', response: '{"ok":true}' });
    const res = await call("?requestId=req-1", admin);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ...ROW, request: { model: "m" }, response: { ok: true } });
    expect(db.get.mock.calls[0][1]).toEqual(["req-1"]);

    db.get.mockReturnValueOnce(undefined);
    expect((await call("?requestId=missing", admin)).status).toBe(404);
  });

  it("defaults to page 1 / pageSize 20 and reports zero pages for an empty result", async () => {
    db.get.mockReturnValue({ c: 0 });
    db.all.mockReturnValue([]);
    const res = await call("", admin);
    expect(await res.json()).toEqual({
      items: [],
      pagination: { page: 1, pageSize: 20, totalItems: 0, totalPages: 0 },
    });
    expect(db.all.mock.calls[0][1]).toEqual([20, 0]);
  });

  it("accepts the pageSize upper bound and offsets by (page - 1) * pageSize", async () => {
    db.get.mockReturnValue({ c: 250 });
    db.all.mockReturnValue([]);
    const res = await call("?page=3&pageSize=100", admin);
    expect((await res.json()).pagination).toEqual({ page: 3, pageSize: 100, totalItems: 250, totalPages: 3 });
    expect(db.all.mock.calls[0][1]).toEqual([100, 200]);
  });

  it.each([
    "?page=0", "?page=00", "?page=abc", "?page=1.5", "?page=+1", "?page=1e2", "?page=1234567",
    "?pageSize=0", "?pageSize=000", "?pageSize=101", "?pageSize=-1",
    "?apiKeyId=", `?apiKeyName=${"x".repeat(257)}`, "?requestId=",
  ])("rejects invalid query %s with 400", async (q) => {
    expect((await call(q, admin)).status).toBe(400);
    expect(db.all).not.toHaveBeenCalled();
  });
});
