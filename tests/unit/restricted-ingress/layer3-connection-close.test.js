import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const core = require("../../../restricted-ingress-core.cjs");

const URL_NGROK = "https://demo.ngrok-free.dev/v1/chat/completions";
const URL_LOCAL = "http://localhost:20128/v1/chat/completions";

// README §2.2 group 1 (transport / RAM cap) must answer with Connection: close in log & enforce.
const GROUP1_CASES = [
  {
    name: "Content-Encoding != identity -> 415",
    status: 415,
    make: (url) => new Request(url, { method: "POST", headers: { "content-encoding": "gzip" }, body: "{}" }),
  },
  {
    name: "invalid Content-Length -> 400",
    status: 400,
    make: (url) => new Request(url, { method: "POST", headers: { "content-length": "100abc" }, body: "{}" }),
  },
  {
    name: "declared Content-Length > cap -> 413",
    status: 413,
    make: (url) => new Request(url, { method: "POST", headers: { "content-length": "999999" }, body: "{}" }),
  },
  {
    name: "streamed body > cap -> 413",
    status: 413,
    make: (url) => new Request(url, { method: "POST", body: JSON.stringify({ model: "m", pad: "x".repeat(5000) }) }),
  },
  {
    name: "request.body null -> 400",
    status: 400,
    make: (url) => new Request(url, { method: "POST" }),
  },
];

describe("Layer 3 — Connection: close on group-1 transport errors (README §2.2)", () => {
  let tmpDataDir;
  let savedEnv;

  beforeEach(() => {
    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-connclose-"));
    savedEnv = { ...process.env };
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("RESTRICTED_INGRESS_")) delete process.env[k];
    }
    process.env.DATA_DIR = tmpDataDir;
    process.env.RESTRICTED_INGRESS_MAX_BODY_BYTES = "1024";
    process.env.RESTRICTED_INGRESS_LOG_MAX_BODY_BYTES = "2048";
    core.resetConfigWarningCache();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  });

  async function run(request, { validatePayload } = {}) {
    const { withRestrictedIngressRoute } = await import("../../../src/lib/security/restrictedIngress/routeGuard.js");
    const baseline = vi.fn(async () => new Response("baseline", { status: 200 }));
    const restricted = vi.fn(async () => new Response("restricted", { status: 200 }));
    const res = await withRestrictedIngressRoute({
      request,
      defaultPathname: "/v1/chat/completions",
      validatePayload: validatePayload || (() => ({ valid: true })),
      runBaseline: baseline,
      runRestricted: restricted,
    });
    return { res, baseline, restricted };
  }

  for (const mode of ["log", "enforce"]) {
    describe(`MODE=${mode}`, () => {
      beforeEach(() => {
        process.env.RESTRICTED_INGRESS_MODE = mode;
      });

      for (const c of GROUP1_CASES) {
        it(`group 1: ${c.name} carries Connection: close`, async () => {
          const { res, baseline, restricted } = await run(c.make(URL_NGROK));
          expect(res.status).toBe(c.status);
          expect(res.headers.get("connection")).toBe("close");
          expect(res.headers.get("x-should-retry")).toBe("false");
          expect(baseline).not.toHaveBeenCalled();
          expect(restricted).not.toHaveBeenCalled();
        });
      }

      it("group 2: invalid JSON -> 400 without Connection: close", async () => {
        const { res } = await run(new Request(URL_NGROK, { method: "POST", body: "{not json" }));
        expect(res.status).toBe(400);
        expect(res.headers.get("connection")).toBeNull();
      });

      it("group 2: non-string body.model -> 400 without Connection: close", async () => {
        const { res } = await run(new Request(URL_NGROK, { method: "POST", body: '{"model":123}' }));
        expect(res.status).toBe(400);
        expect(res.headers.get("connection")).toBeNull();
      });

      it("group 3: payload policy violation keeps prior behavior (no Connection: close)", async () => {
        const validatePayload = () => ({ valid: false, reason: "disallowed_field", message: "nope" });
        const { res, baseline, restricted } = await run(
          new Request(URL_NGROK, { method: "POST", body: '{"model":"m","tools":[]}' }),
          { validatePayload }
        );
        expect(res.headers.get("connection")).toBeNull();
        if (mode === "enforce") {
          expect(res.status).toBe(400);
          expect(restricted).not.toHaveBeenCalled();
        } else {
          expect(restricted).toHaveBeenCalledTimes(1);
          expect(baseline).not.toHaveBeenCalled();
        }
      });
    });
  }

  it("MODE=off on restricted host runs baseline untouched (no Connection: close)", async () => {
    process.env.RESTRICTED_INGRESS_MODE = "off";
    const { res, baseline } = await run(GROUP1_CASES[0].make(URL_NGROK));
    expect(baseline).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(200);
    expect(res.headers.get("connection")).toBeNull();
  });

  it("localhost in enforce runs baseline untouched (no Connection: close)", async () => {
    process.env.RESTRICTED_INGRESS_MODE = "enforce";
    const { res, baseline } = await run(GROUP1_CASES[0].make(URL_LOCAL));
    expect(baseline).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(200);
    expect(res.headers.get("connection")).toBeNull();
  });

  it("restrictedErrorResponse adds Connection: close only when closeConnection is set, never from the code", async () => {
    const { restrictedErrorResponse } = await import("../../../src/lib/security/restrictedIngress/index.js");
    for (const code of ["invalid_api_key", "model_not_allowed", "inflight_limit_exceeded", "invalid_json", "body_too_large", null]) {
      const res = restrictedErrorResponse(400, "x", { code, mode: "enforce" });
      expect(res.headers.get("connection"), String(code)).toBeNull();
    }
    const closed = restrictedErrorResponse(413, "x", { code: "anything", mode: "log", closeConnection: true });
    expect(closed.headers.get("connection")).toBe("close");
  });
});
