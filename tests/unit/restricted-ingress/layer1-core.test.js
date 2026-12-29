import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const core = require("../../../restricted-ingress-core.cjs");
require("../../../custom-server.js"); // wraps http.createServer for the live tests below

function sendRawHttp(port, rawRequest) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(rawRequest);
    });
    const chunks = [];
    socket.on("data", (d) => chunks.push(d));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("close", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", (err) => {
      if (chunks.length > 0) resolve(Buffer.concat(chunks).toString("utf8"));
      else reject(err);
    });
  });
}

describe("Phase 2 — Core CJS, Layer 1 (custom-server.js) & Boot Readiness", () => {
  let tmpDataDir;
  let savedEnv;

  beforeEach(() => {
    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-layer1-"));
    savedEnv = { ...process.env };
    process.env.DATA_DIR = tmpDataDir;
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("RESTRICTED_INGRESS_")) delete process.env[k];
    }
    core.resetConfigWarningCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  });

  describe("Config parsing, fail-closed defaults & <DATA_DIR>/.env", () => {
    it("applies safe defaults when env vars are unset", () => {
      const cfg = core.getRestrictedIngressConfig({ DATA_DIR: tmpDataDir });
      expect(cfg.mode).toBe("log");
      expect(cfg.domains).toEqual([".ngrok-free.dev"]);
      expect(cfg.maxBodyBytes).toBe(786432);
      expect(cfg.logMaxBodyBytes).toBe(4194304);
      expect(cfg.maxEmbedInputs).toBe(64);
      expect(cfg.bodyReadTimeoutMs).toBe(30000);
      expect(cfg.maxInflightPerKey).toBe(0);
      expect(cfg.requireRestrictedKey).toBe(true);
      expect(cfg.allowCors).toBe(false);
      expect(cfg.allowEmbeddings).toBe(true);
      expect(cfg.warnings).toEqual([]);
    });

    it("fails closed to enforce on invalid RESTRICTED_INGRESS_MODE and logs to console + audit file", () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const cfg = core.getRestrictedIngressConfig({
        DATA_DIR: tmpDataDir,
        RESTRICTED_INGRESS_MODE: "enforced",
      });
      expect(cfg.mode).toBe("enforce");
      expect(cfg.warnings.length).toBeGreaterThan(0);
      expect(warnSpy).toHaveBeenCalled();

      const auditPath = path.join(tmpDataDir, "logs", "ingress-audit.jsonl");
      expect(fs.existsSync(auditPath)).toBe(true);
      const lines = fs.readFileSync(auditPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(lines.some((r) => r.action === "config_warning" && r.mode === "enforce")).toBe(true);
    });

    it("falls back to safe defaults on invalid positive integers and non-negative inflight cap", () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const cfg = core.getRestrictedIngressConfig({
        DATA_DIR: tmpDataDir,
        RESTRICTED_INGRESS_MAX_BODY_BYTES: "0",
        RESTRICTED_INGRESS_LOG_MAX_BODY_BYTES: "12.5",
        RESTRICTED_INGRESS_MAX_EMBED_INPUTS: "NaN",
        RESTRICTED_INGRESS_BODY_READ_TIMEOUT_MS: "500",
        RESTRICTED_INGRESS_MAX_INFLIGHT_PER_KEY: "-3",
        RESTRICTED_INGRESS_DOMAINS: "   ",
      });
      expect(cfg.maxBodyBytes).toBe(786432);
      expect(cfg.logMaxBodyBytes).toBe(4194304);
      expect(cfg.maxEmbedInputs).toBe(64);
      expect(cfg.bodyReadTimeoutMs).toBe(30000);
      expect(cfg.maxInflightPerKey).toBe(0);
      expect(cfg.domains).toEqual([".ngrok-free.dev"]);
      expect(cfg.warnings.length).toBe(6);
      expect(warnSpy).toHaveBeenCalled();

      // MAX_INFLIGHT_PER_KEY=0 is valid (disabled) with 0 warnings
      const cfgZero = core.getRestrictedIngressConfig({
        DATA_DIR: tmpDataDir,
        RESTRICTED_INGRESS_MAX_INFLIGHT_PER_KEY: "0",
      });
      expect(cfgZero.maxInflightPerKey).toBe(0);
      expect(cfgZero.warnings).toEqual([]);
    });

    it("normalizes hosts and enforces strict leading-dot subdomain matching", () => {
      expect(core.normalizeHost("DEMO.NGROK-FREE.DEV.:443")).toBe("demo.ngrok-free.dev");
      expect(core.normalizeHost("[::1]:20128")).toBe("::1");
      expect(core.normalizeHost('"demo.ngrok-free.dev:443"')).toBe("demo.ngrok-free.dev");

      expect(core.matchesRestrictedDomain("demo.ngrok-free.dev", [".ngrok-free.dev"])).toBe(true);
      expect(core.matchesRestrictedDomain("DEMO.NGROK-FREE.DEV.:443", [".ngrok-free.dev"])).toBe(true);
      expect(core.matchesRestrictedDomain("ngrok-free.dev", [".ngrok-free.dev"])).toBe(false);
      expect(core.matchesRestrictedDomain("evil-ngrok-free.dev", [".ngrok-free.dev"])).toBe(false);
      expect(core.matchesRestrictedDomain("localhost:20128", [".ngrok-free.dev"])).toBe(false);
      expect(core.matchesRestrictedDomain("127.0.0.1:20128", [".ngrok-free.dev"])).toBe(false);
      expect(core.matchesRestrictedDomain("[::1]:20128", [".ngrok-free.dev"])).toBe(false);

      // Wildcard *.ngrok-free.dev syntax normalizes to leading-dot .ngrok-free.dev
      const cfgWildcard = core.getRestrictedIngressConfig({
        DATA_DIR: tmpDataDir,
        RESTRICTED_INGRESS_DOMAINS: "*.ngrok-free.dev, api.example.com",
      });
      expect(cfgWildcard.domains).toEqual([".ngrok-free.dev", "api.example.com"]);
      expect(core.matchesRestrictedDomain("demo.ngrok-free.dev", cfgWildcard.domains)).toBe(true);
      expect(core.matchesRestrictedDomain("ngrok-free.dev", cfgWildcard.domains)).toBe(false);
      expect(core.matchesRestrictedDomain("api.example.com", cfgWildcard.domains)).toBe(true);
    });

    it("loadRestrictedIngressEnv loads only RESTRICTED_INGRESS_* without overwriting existing env", () => {
      fs.writeFileSync(
        path.join(tmpDataDir, ".env"),
        [
          "# comment",
          "RESTRICTED_INGRESS_MODE=enforce",
          "RESTRICTED_INGRESS_MAX_BODY_BYTES=512000",
          "JWT_SECRET=should-never-load",
          "export RESTRICTED_INGRESS_ALLOW_CORS='true'",
        ].join("\n"),
        "utf8"
      );

      const childEnv = {
        DATA_DIR: tmpDataDir,
        RESTRICTED_INGRESS_MODE: "log", // existing env from Docker/shell must win
      };
      const res = core.loadRestrictedIngressEnv(childEnv);
      expect(res.loaded).toEqual(["RESTRICTED_INGRESS_MAX_BODY_BYTES", "RESTRICTED_INGRESS_ALLOW_CORS"]);
      expect(childEnv.RESTRICTED_INGRESS_MODE).toBe("log");
      expect(childEnv.RESTRICTED_INGRESS_MAX_BODY_BYTES).toBe("512000");
      expect(childEnv.RESTRICTED_INGRESS_ALLOW_CORS).toBe("true");
      expect(childEnv.JWT_SECRET).toBeUndefined();
    });

    it("writes rotating JSONL audit via globalThis singleton with CR/LF stripped and length capped", () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const auditPath = path.join(tmpDataDir, "logs", "ingress-audit.jsonl");

      // Trigger rotation with small maxBytes
      for (let i = 0; i < 6; i++) {
        core.writeIngressAuditEvent(
          {
            mode: "enforce",
            action: "deny",
            reason: `test_${i}\r\ninjected`,
            host: `${"a".repeat(300)}.ngrok-free.dev\nX: y`,
            pathname: `/${"p".repeat(300)}\r\n`,
            model: `${"m".repeat(200)}\x00`,
            status: 403,
          },
          { env: { DATA_DIR: tmpDataDir }, maxBytes: 400, maxFiles: 3 }
        );
      }

      expect(globalThis[core.AUDIT_WRITER_SYMBOL]).toBeTruthy();
      expect(fs.existsSync(auditPath)).toBe(true);
      expect(fs.existsSync(`${auditPath}.1`)).toBe(true);
      expect(fs.existsSync(`${auditPath}.3`)).toBe(false);

      const record = JSON.parse(fs.readFileSync(auditPath, "utf8").trim().split("\n")[0]);
      expect(record.reason).not.toMatch(/[\r\n]/);
      expect(record.host.length).toBeLessThanOrEqual(255);
      expect(record.pathname.length).toBeLessThanOrEqual(256);
      expect(record.model.length).toBeLessThanOrEqual(128);
      expect(record.model).not.toContain("\x00");
      expect(warnSpy).toHaveBeenCalled();
    });
  });

  describe("Boot hook warning in src/instrumentation.js", () => {
    it("warns to console + audit file when MODE=enforce + REQUIRE_RESTRICTED_KEY=true and only disabled/expired restricted keys exist", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const prevAdapter = global._dbAdapter;
      global._dbAdapter = undefined;

      try {
        vi.resetModules();
        process.env.DATA_DIR = tmpDataDir;
        process.env.RESTRICTED_INGRESS_MODE = "enforce";
        process.env.RESTRICTED_INGRESS_REQUIRE_RESTRICTED_KEY = "true";

        const { createApiKey, updateApiKey } = await import("../../../src/lib/db/repos/apiKeysRepo.js");
        const { checkRestrictedIngressBootReadiness } = await import("../../../src/lib/security/restrictedIngress/bootCheck.js");

        // 1. Create a disabled restricted key and an expired restricted key
        const kDisabled = await createApiKey("Disabled Restricted", "m1");
        await updateApiKey(kDisabled.id, { isActive: false, access: { restricted: true, allow: ["translate"] } });

        const kExpired = await createApiKey("Expired Restricted", "m1");
        await updateApiKey(kExpired.id, {
          isActive: true,
          access: { restricted: true, allow: ["translate"] },
          expiresAt: "2020-01-01T00:00:00.000Z",
        });

        const res1 = await checkRestrictedIngressBootReadiness();
        expect(res1).toEqual({ warned: true, activeRestrictedCount: 0 });
        expect(warnSpy).toHaveBeenCalled();
        const auditPath = path.join(tmpDataDir, "logs", "ingress-audit.jsonl");
        const content = fs.readFileSync(auditPath, "utf8");
        expect(content).toContain("no_active_restricted_keys");

        // 2. Enable a valid non-expired restricted key -> no warning
        const kValid = await createApiKey("Active Restricted", "m1");
        await updateApiKey(kValid.id, {
          isActive: true,
          access: { restricted: true, allow: ["translate"] },
          expiresAt: "2099-01-01T00:00:00.000Z",
        });

        const res2 = await checkRestrictedIngressBootReadiness();
        expect(res2).toEqual({ warned: false, activeRestrictedCount: 1 });
      } finally {
        try { global._dbAdapter?.instance?.close?.(); } catch {}
        global._dbAdapter = prevAdapter;
      }
    });
  });

  describe("classifyRestrictedIngressAtLayer1 & multi-source host / token / header hygiene", () => {
    it("scans Host, comma X-Forwarded-Host with empty parts, RFC 7239 Forwarded, and verifies token via SHA-256 timingSafeEqual without RangeError", () => {
      // Mismatched token length must never throw RangeError
      expect(core.verifyIngressToken("short", "a-much-longer-expected-secret")).toBe(false);
      expect(core.verifyIngressToken("exact-secret", "exact-secret")).toBe(true);

      const req = {
        headers: {
          host: "172.17.0.1:20128",
          "x-forwarded-host": ", demo.ngrok-free.dev:443",
          forwarded: 'for=1.2.3.4;host="other.ngrok-free.dev:443";proto=https, for=5.6.7.8;host=localhost',
          "x-forwarded-for": "203.0.113.7, 10.0.0.1",
          "x-9r-ingress-token": "edge-secret-123",
          "x-9r-restricted-ingress": "spoofed",
          "x-9r-forwarded-host": "spoofed.local",
          "x-9r-peer-token": "spoofed-peer",
        },
        rawHeaders: [
          "Host", "172.17.0.1:20128",
          "X-Forwarded-Host", ", demo.ngrok-free.dev:443",
          "Forwarded", 'for=1.2.3.4;host="other.ngrok-free.dev:443";proto=https, for=5.6.7.8;host=localhost',
          "X-Forwarded-For", "203.0.113.7, 10.0.0.1",
          "X-9r-Ingress-Token", "edge-secret-123",
          "X-9r-Restricted-Ingress", "spoofed",
          "X-9r-Forwarded-Host", "spoofed.local",
          "X-9r-Peer-Token", "spoofed-peer",
        ],
        socket: { remoteAddress: "127.0.0.1" },
      };

      const cfg = core.getRestrictedIngressConfig({
        DATA_DIR: tmpDataDir,
        RESTRICTED_INGRESS_TOKEN: "edge-secret-123",
      });
      const state = core.classifyRestrictedIngressAtLayer1(req, cfg);
      expect(state.isRestricted).toBe(true);
      expect(state.hostMatched).toBe(true);
      expect(state.tokenMatched).toBe(true);
      expect(state.hasDuplicateHost).toBe(false);

      // Secret & spoofed headers stripped from BOTH req.headers AND req.rawHeaders
      expect(req.headers["x-9r-ingress-token"]).toBeUndefined();
      expect(req.headers["x-forwarded-for"]).toBeUndefined();
      const rawLowerNames = req.rawHeaders.filter((_, idx) => idx % 2 === 0).map((k) => k.toLowerCase());
      expect(rawLowerNames).not.toContain("x-9r-ingress-token");
      expect(rawLowerNames).not.toContain("x-forwarded-for");
      expect(req.headers["x-9r-restricted-ingress"]).toBe("1");
      expect(req.headers["x-9r-real-ip"]).toBe("203.0.113.7");
      expect(req.headers["x-9r-peer-token"]).toBe(process.env.NINEROUTER_PEER_TOKEN);
      expect(req.headers["x-9r-forwarded-host"]).toContain("demo.ngrok-free.dev:443");
      expect(req.headers["x-9r-forwarded-host"]).toContain("other.ngrok-free.dev:443");
      expect(req.headers["x-9r-forwarded-host"]).not.toContain("spoofed.local");
    });
  });

  describe("Live HTTP server tests through custom-server.js", () => {
    let server;
    let port;
    let handlerSpy;

    beforeAll(async () => {
      handlerSpy = vi.fn((req, res) => {
        if (req.url === "/v1/chat/completions" && req.headers["x-test-sse"] === "1") {
          const chunks = [];
          req.on("data", (c) => chunks.push(c));
          req.on("end", () => {
            const earlyDestroyed = req.destroyed;
            const earlyAborted = req.aborted;
            res.setHeader("Access-Control-Allow-Origin", "*");
            res.writeHead(200, { "Content-Type": "text/event-stream" });
            res.write(`data: ${JSON.stringify({ body: Buffer.concat(chunks).toString("utf8"), earlyDestroyed, earlyAborted })}\n\n`);
          });
          return;
        }
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const payload = JSON.stringify({
            method: req.method,
            url: req.url,
            body: Buffer.concat(chunks).toString("utf8"),
            headers: req.headers,
            rawHeaders: req.rawHeaders,
          });
          res.setHeader("Access-Control-Allow-Origin", "*");
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(payload)),
          });
          res.end(payload);
        });
      });

      server = http.createServer((req, res) => handlerSpy(req, res));
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      port = server.address().port;
    });

    afterAll(async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    });

    beforeEach(() => {
      handlerSpy.mockClear();
    });

    it("rejects duplicate Host in BOTH orders for HTTP (400) and upgrade in log/enforce, bypasses in off", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});

      for (const mode of ["log", "enforce"]) {
        process.env.RESTRICTED_INGRESS_MODE = mode;

        // Order A: localhost first, ngrok second
        const rA = await sendRawHttp(
          port,
          "POST /v1/chat/completions HTTP/1.1\r\nHost: localhost:20128\r\nHost: demo.ngrok-free.dev\r\nContent-Length: 2\r\n\r\n{}"
        );
        expect(rA).toContain("HTTP/1.1 400");

        // Order B: ngrok first, localhost second
        const rB = await sendRawHttp(
          port,
          "POST /v1/chat/completions HTTP/1.1\r\nHost: demo.ngrok-free.dev\r\nHost: localhost:20128\r\nContent-Length: 2\r\n\r\n{}"
        );
        expect(rB).toContain("HTTP/1.1 400");

        // Upgrade with duplicate Host (localhost first)
        const uA = await sendRawHttp(
          port,
          "GET /_next/hmr HTTP/1.1\r\nHost: localhost:20128\r\nHost: demo.ngrok-free.dev\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"
        );
        expect(uA).toContain("HTTP/1.1 400");
      }

      // MODE=off bypasses duplicate Host blocking
      process.env.RESTRICTED_INGRESS_MODE = "off";
      const rOff = await sendRawHttp(
        port,
        "GET /v1/models HTTP/1.1\r\nHost: demo.ngrok-free.dev\r\nHost: localhost:20128\r\nConnection: close\r\n\r\n"
      );
      expect(rOff).toContain("HTTP/1.1 200");
    });

    it("rejects Content-Encoding gzip/br early with 415 in both log and enforce without invoking handler", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});

      for (const mode of ["log", "enforce"]) {
        process.env.RESTRICTED_INGRESS_MODE = mode;
        handlerSpy.mockClear();

        for (const enc of ["gzip", "br"]) {
          const resp = await sendRawHttp(
            port,
            `POST /v1/chat/completions HTTP/1.1\r\nHost: demo.ngrok-free.dev\r\nContent-Encoding: ${enc}\r\nContent-Length: 4\r\n\r\n1234`
          );
          expect(resp).toContain("HTTP/1.1 415");
          expect(resp.toLowerCase()).toContain("x-should-retry: false");
          expect(resp.toLowerCase()).toContain("connection: close");
        }
        expect(handlerSpy).not.toHaveBeenCalled();
      }
    });

    it("blocks Upgrade/WebSocket/h2c in enforce (403), shadow-logs in log, and validates h2c Content-Length & secret stripping", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});

      // Enforce rejects websocket & h2c
      process.env.RESTRICTED_INGRESS_MODE = "enforce";
      const wsRes = await sendRawHttp(
        port,
        "GET /_next/hmr HTTP/1.1\r\nHost: demo.ngrok-free.dev\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"
      );
      expect(wsRes).toContain("HTTP/1.1 403");

      const h2cEnforce = await sendRawHttp(
        port,
        "POST /v1/chat/completions HTTP/1.1\r\nHost: demo.ngrok-free.dev\r\nConnection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings: AAMAAABkAAQAAP__\r\nContent-Length: 2\r\n\r\n{}"
      );
      expect(h2cEnforce).toContain("HTTP/1.1 403");

      // Log mode shadows h2c and replays WITHOUT leaking x-9r-ingress-token while keeping x-9r-real-ip & x-9r-restricted-ingress
      process.env.RESTRICTED_INGRESS_MODE = "log";
      process.env.RESTRICTED_INGRESS_TOKEN = "super-edge-token";
      const h2cLog = await sendRawHttp(
        port,
        "POST /v1/chat/completions HTTP/1.1\r\nHost: internal.local\r\nX-Forwarded-For: 198.51.100.42\r\nX-9r-Ingress-Token: super-edge-token\r\nConnection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings: AAMAAABkAAQAAP__\r\nContent-Length: 13\r\n\r\n{\"h2c\":\"yes\"}"
      );
      expect(h2cLog).toContain("HTTP/1.1 200");
      expect(h2cLog).not.toContain("super-edge-token");
      const jsonStart = h2cLog.indexOf("{");
      const parsed = JSON.parse(h2cLog.slice(jsonStart));
      expect(parsed.body).toBe('{"h2c":"yes"}');
      expect(parsed.headers["x-9r-real-ip"]).toBe("198.51.100.42");
      expect(parsed.headers["x-9r-restricted-ingress"]).toBe("1");
      expect(parsed.headers["x-9r-ingress-token"]).toBeUndefined();
      expect(parsed.rawHeaders.join(",")).not.toContain("super-edge-token");

      // Non-restricted h2c with invalid Content-Length or >16 MiB is rejected
      const badH2c = await sendRawHttp(
        port,
        "POST /v1/chat/completions HTTP/1.1\r\nHost: localhost:20128\r\nConnection: Upgrade\r\nUpgrade: h2c\r\nContent-Length: 99999999\r\n\r\n"
      );
      expect(badH2c).toContain("HTTP/1.1 413");

      // Slow h2c body exceeding bodyReadTimeoutMs returns 408
      process.env.RESTRICTED_INGRESS_MODE = "log";
      process.env.RESTRICTED_INGRESS_BODY_READ_TIMEOUT_MS = "1000";
      const slowH2c = await sendRawHttp(
        port,
        "POST /v1/chat/completions HTTP/1.1\r\nHost: demo.ngrok-free.dev\r\nConnection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings: AAMAAABkAAQAAP__\r\nContent-Length: 100\r\n\r\npartial"
      );
      expect(slowH2c).toContain("HTTP/1.1 408");
    });

    it("enforces strict raw-path allowlist before Next.js and strips CORS headers when ALLOW_CORS=false", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      process.env.RESTRICTED_INGRESS_MODE = "enforce";

      const deniedCases = [
        ["POST", "/v1/chat/completions/", "403"],
        ["POST", "//v1/chat/completions", "403"],
        ["POST", "/v1/chat/completions.rsc", "403"],
        ["POST", "/%761/chat/completions", "403"],
        ["POST", "/V1/CHAT/COMPLETIONS", "403"],
        ["POST", "/api/v1/chat/completions", "403"],
        ["GET", "/_next/static/chunk.js", "404"],
        ["GET", "/_next/image?url=foo", "404"],
        ["GET", "/favicon.ico", "404"],
        ["GET", "/dashboard", "404"],
      ];

      for (const [method, rawPath, expectedStatus] of deniedCases) {
        handlerSpy.mockClear();
        const resp = await sendRawHttp(
          port,
          `${method} ${rawPath} HTTP/1.1\r\nHost: demo.ngrok-free.dev\r\nConnection: close\r\n\r\n`
        );
        expect(resp, `${method} ${rawPath}`).toContain(`HTTP/1.1 ${expectedStatus}`);
        expect(resp.toLowerCase()).toContain("x-should-retry: false");
        expect(resp.toLowerCase()).not.toContain("access-control-allow-origin");
        expect(handlerSpy).not.toHaveBeenCalled();
      }

      // Allowed POST /v1/chat/completions succeeds, with CORS stripped when ALLOW_CORS=false
      const okResp = await sendRawHttp(
        port,
        `POST /v1/chat/completions HTTP/1.1\r\nHost: demo.ngrok-free.dev\r\nContent-Length: 15\r\nConnection: close\r\n\r\n{"model":"gpt"}`
      );
      expect(okResp).toContain("HTTP/1.1 200");
      expect(okResp.toLowerCase()).not.toContain("access-control-allow-origin");
    });

    it("replays chunked UTF-8 POST safely, rejects >cap with 413, times out Slowloris with 408, and propagates mid-SSE disconnect", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      process.env.RESTRICTED_INGRESS_MODE = "enforce";
      process.env.RESTRICTED_INGRESS_MAX_BODY_BYTES = "256";
      process.env.RESTRICTED_INGRESS_BODY_READ_TIMEOUT_MS = "1000";

      // 1. Valid multi-chunk UTF-8 POST
      const utf8Payload = JSON.stringify({ text: "Xin chào tiếng Việt & 日本語" });
      const buf = Buffer.from(utf8Payload, "utf8");
      const part1 = buf.subarray(0, 15);
      const part2 = buf.subarray(15);
      const chunkedReq =
        "POST /v1/chat/completions HTTP/1.1\r\nHost: demo.ngrok-free.dev\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n" +
        `${part1.length.toString(16)}\r\n${part1.toString("utf8")}\r\n` +
        `${part2.length.toString(16)}\r\n${part2.toString("utf8")}\r\n0\r\n\r\n`;
      const okRes = await sendRawHttp(port, chunkedReq);
      expect(okRes).toContain("HTTP/1.1 200");
      const okBody = JSON.parse(okRes.slice(okRes.indexOf("{")));
      expect(okBody.body).toBe(utf8Payload);

      // 2. Chunked POST exceeding cap -> 413 + Connection: close
      const bigChunk = "x".repeat(300);
      const bigReq =
        "POST /v1/chat/completions HTTP/1.1\r\nHost: demo.ngrok-free.dev\r\nTransfer-Encoding: chunked\r\n\r\n" +
        `${bigChunk.length.toString(16)}\r\n${bigChunk}\r\n0\r\n\r\n`;
      const bigRes = await sendRawHttp(port, bigReq);
      expect(bigRes).toContain("HTTP/1.1 413");
      expect(bigRes.toLowerCase()).toContain("connection: close");

      // 3. Slowloris chunked POST exceeding bodyReadTimeoutMs -> 408
      const slowRes = await new Promise((resolve) => {
        const sock = net.createConnection({ host: "127.0.0.1", port }, () => {
          sock.write(
            "POST /v1/chat/completions HTTP/1.1\r\nHost: demo.ngrok-free.dev\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n"
          );
          // Never send terminating 0\r\n\r\n
        });
        const data = [];
        sock.on("data", (d) => data.push(d));
        sock.on("close", () => resolve(Buffer.concat(data).toString("utf8")));
      });
      expect(slowRes).toContain("HTTP/1.1 408");
      expect(slowRes.toLowerCase()).toContain("connection: close");

      // 4. Mid-SSE client disconnect after chunked POST replay triggers res 'close' (writableFinished=false) & replay.aborted=true
      let closeObserved = null;
      const prevImpl = handlerSpy.getMockImplementation();
      handlerSpy.mockImplementationOnce((req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const earlyDestroyed = req.destroyed;
          const earlyAborted = req.aborted;
          res.on("close", () => {
            closeObserved = {
              writableFinished: res.writableFinished,
              replayAborted: req.aborted,
              earlyDestroyed,
              earlyAborted,
            };
          });
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(`data: ${Buffer.concat(chunks).toString("utf8")}\n\n`);
        });
      });

      await new Promise((resolve) => {
        const client = http.request(
          {
            host: "127.0.0.1",
            port,
            method: "POST",
            path: "/v1/chat/completions",
            headers: {
              Host: "demo.ngrok-free.dev",
              "Transfer-Encoding": "chunked",
            },
          },
          (res) => {
            res.once("data", () => {
              client.destroy();
              setTimeout(resolve, 60);
            });
          }
        );
        client.write('{"stream":true}');
        client.end();
      });
      handlerSpy.mockImplementation(prevImpl);

      expect(closeObserved).not.toBeNull();
      expect(closeObserved.earlyDestroyed).toBe(false);
      expect(closeObserved.earlyAborted).toBe(false);
      expect(closeObserved.writableFinished).toBe(false);
      expect(closeObserved.replayAborted).toBe(true);
    });

    it("in MODE=log allows >maxBodyBytes up to logMaxBodyBytes and rejects >logMaxBodyBytes with 413", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      process.env.RESTRICTED_INGRESS_MODE = "log";
      process.env.RESTRICTED_INGRESS_MAX_BODY_BYTES = "64";
      process.env.RESTRICTED_INGRESS_LOG_MAX_BODY_BYTES = "200";

      const midPayload = JSON.stringify({ data: "a".repeat(100) });
      const midResp = await sendRawHttp(
        port,
        `POST /v1/chat/completions HTTP/1.1\r\nHost: demo.ngrok-free.dev\r\nContent-Length: ${Buffer.byteLength(midPayload)}\r\nConnection: close\r\n\r\n${midPayload}`
      );
      expect(midResp).toContain("HTTP/1.1 200");

      const hugePayload = JSON.stringify({ data: "b".repeat(250) });
      const hugeResp = await sendRawHttp(
        port,
        `POST /v1/chat/completions HTTP/1.1\r\nHost: demo.ngrok-free.dev\r\nContent-Length: ${Buffer.byteLength(hugePayload)}\r\nConnection: close\r\n\r\n${hugePayload}`
      );
      expect(hugeResp).toContain("HTTP/1.1 413");
    });

    it("never interferes with localhost / 127.0.0.1 / [::1] traffic even in enforce mode", async () => {
      process.env.RESTRICTED_INGRESS_MODE = "enforce";
      process.env.RESTRICTED_INGRESS_MAX_BODY_BYTES = "16";

      for (const host of ["localhost:20128", "127.0.0.1:20128", "[::1]:20128", "local.internal:20128"]) {
        const body = JSON.stringify({ large: "z".repeat(100) });
        const resp = await sendRawHttp(
          port,
          `POST /dashboard HTTP/1.1\r\nHost: ${host}\r\nContent-Encoding: gzip\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`
        );
        expect(resp, host).toContain("HTTP/1.1 200");
        expect(resp.toLowerCase()).toContain("access-control-allow-origin: *");
      }
    });

    it("fails closed when attacker pre-sends junk x-9r-ingress-token before real token (2 headers or comma-joined)", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      process.env.RESTRICTED_INGRESS_MODE = "enforce";
      process.env.RESTRICTED_INGRESS_TOKEN = "real-edge-secret-999";

      const twoHeaders = await sendRawHttp(
        port,
        "GET /v1/models HTTP/1.1\r\nHost: internal.local\r\nx-9r-ingress-token: attacker-junk\r\nx-9r-ingress-token: real-edge-secret-999\r\nConnection: close\r\n\r\n"
      );
      expect(twoHeaders).toContain("HTTP/1.1 403");
      expect(twoHeaders.toLowerCase()).not.toContain("access-control-");

      const commaJoined = await sendRawHttp(
        port,
        "GET /v1/models HTTP/1.1\r\nHost: internal.local\r\nx-9r-ingress-token: attacker-junk, real-edge-secret-999\r\nConnection: close\r\n\r\n"
      );
      expect(commaJoined).toContain("HTTP/1.1 403");
      expect(commaJoined.toLowerCase()).not.toContain("access-control-");
    });

    it("rejects h2c upgrade with Transfer-Encoding and no Content-Length with 411 Length Required", async () => {
      const h2cChunked = await sendRawHttp(
        port,
        "POST /v1/chat/completions HTTP/1.1\r\nHost: localhost:20128\r\nConnection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings: AAMAAABkAARAAAAAAAIAAAAA\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n"
      );
      expect(h2cChunked).toContain("HTTP/1.1 411 Length Required");
    });

    it("blocks RFC 3986 empty-port Host (demo.ngrok-free.dev:) and RFC 7239 Forwarded unclosed-quote smuggling", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      process.env.RESTRICTED_INGRESS_MODE = "enforce";

      // Unit-level normalization & Forwarded parsing
      expect(core.normalizeHost("demo.ngrok-free.dev:")).toBe("demo.ngrok-free.dev");
      expect(core.normalizeHost("demo.ngrok-free.dev.:")).toBe("demo.ngrok-free.dev");
      expect(core.normalizeHost("[::1]:")).toBe("::1");
      expect(core.matchesRestrictedDomain("demo.ngrok-free.dev:", [".ngrok-free.dev"])).toBe(true);
      expect(core.matchesRestrictedDomain("demo.ngrok-free.dev.:", [".ngrok-free.dev"])).toBe(true);
      expect(core.parseForwardedHosts('for="junk, for=1.2.3.4;host=app.ngrok-free.dev')).toContain("app.ngrok-free.dev");
      expect(core.parseForwardedHosts('for="x\\", host="app.ngrok-free.dev:"')).toContain("app.ngrok-free.dev:");
      // Round 5 P1 #1: unclosed `host="x` followed by quoted proxy element MUST NOT swallow proxy host=
      expect(core.parseForwardedHosts('host="x, host="app.ngrok-free.dev:443"')).toContain("app.ngrok-free.dev:443");
      expect(core.parseForwardedHosts('host="x, host=app.ngrok-free.dev;for="[2001:db8::1]"')).toContain("app.ngrok-free.dev");
      expect(core.parseForwardedHosts('host="x, for=1.2.3.4;host="app.ngrok-free.dev"')).toContain("app.ngrok-free.dev");

      // Live Layer 1 HTTP socket tests against empty-port Host & Forwarded quote-smuggling
      const emptyPortResp = await sendRawHttp(
        port,
        "GET /v1/models HTTP/1.1\r\nHost: demo.ngrok-free.dev:\r\nConnection: close\r\n\r\n"
      );
      expect(emptyPortResp).toContain("HTTP/1.1 403");
      expect(handlerSpy).not.toHaveBeenCalled();

      const emptyPortDotResp = await sendRawHttp(
        port,
        "GET /dashboard HTTP/1.1\r\nHost: demo.ngrok-free.dev.:\r\nConnection: close\r\n\r\n"
      );
      expect(emptyPortDotResp).toContain("HTTP/1.1 404");

      const fwdQuoteResp = await sendRawHttp(
        port,
        'GET /v1/models HTTP/1.1\r\nHost: localhost:20128\r\nForwarded: for="junk, for=1.2.3.4;host=demo.ngrok-free.dev\r\nConnection: close\r\n\r\n'
      );
      expect(fwdQuoteResp).toContain("HTTP/1.1 403");
      expect(handlerSpy).not.toHaveBeenCalled();
    });

    it("preserves live HTTP/1.1 keep-alive socket when a replayed restricted POST responds without reading req body (e.g. 401)", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      process.env.RESTRICTED_INGRESS_MODE = "enforce";

      // Request #1: handler responds 401 immediately WITHOUT consuming replay body;
      // Request #2 on the SAME keep-alive TCP socket MUST succeed cleanly (socket not torn down!).
      let callNum = 0;
      handlerSpy.mockImplementationOnce((_req, res) => {
        callNum++;
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end('{"error":"unauthorized"}');
      });

      const net = await import("node:net");
      const responses = await new Promise((resolve, reject) => {
        const sock = net.createConnection({ host: "127.0.0.1", port }, () => {
          const b1 = '{"model":"openai/gpt-4o","messages":[{"role":"user","content":"unauth"}]}';
          sock.write(
            `POST /v1/chat/completions HTTP/1.1\r\nHost: demo.ngrok-free.dev\r\nContent-Type: application/json\r\nContent-Length: ${b1.length}\r\nConnection: keep-alive\r\n\r\n${b1}`
          );
        });
        let raw = "";
        let sentSecond = false;
        const timer = setTimeout(() => { sock.destroy(); resolve(raw); }, 2500);
        sock.on("data", (c) => {
          raw += c.toString("utf8");
          if (!sentSecond && raw.includes('{"error":"unauthorized"}')) {
            sentSecond = true;
            const b2 = '{"model":"openai/gpt-4o","messages":[{"role":"user","content":"second"}]}';
            sock.write(
              `POST /v1/chat/completions HTTP/1.1\r\nHost: demo.ngrok-free.dev\r\nContent-Type: application/json\r\nContent-Length: ${b2.length}\r\nConnection: close\r\n\r\n${b2}`
            );
          }
        });
        sock.on("close", () => { clearTimeout(timer); resolve(raw); });
        sock.on("error", (err) => { clearTimeout(timer); reject(err); });
      });

      expect(callNum).toBe(1);
      expect(responses).toContain("HTTP/1.1 401");
      expect(responses).toContain("HTTP/1.1 200");
      expect(responses).toContain('\\"second\\"');
    });
  });
});
