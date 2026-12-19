import { describe, it, expect, vi, afterEach } from "vitest";
import {
  acquireInflightSlot,
  getHungPersistenceCount,
  getInflightCount,
  MAX_HUNG_PERSISTENCE,
  resetInflightCounts,
  wrapResponseWithInflightRelease,
} from "@/lib/security/restrictedIngress/inflightLimiter.js";

const KEY = "sk-test-inflight-timeout";
const TIMEOUT_MS = 30_000;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetInflightCounts();
});

describe("wrapResponseWithInflightRelease persistence timeout", () => {
  it("releases the slot after the timeout when waitForPersistence never settles", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const slot = acquireInflightSlot(KEY, 1);
    expect(getInflightCount(KEY)).toBe(1);

    const done = wrapResponseWithInflightRelease(new Response("ok"), {
      releaseOnce: slot.releaseOnce,
      waitForPersistence: () => new Promise(() => {}),
    });

    await vi.advanceTimersByTimeAsync(TIMEOUT_MS - 1);
    expect(getInflightCount(KEY)).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(getInflightCount(KEY)).toBe(0);
    expect(acquireInflightSlot(KEY, 1).acquired).toBe(true);
    expect(warn).toHaveBeenCalled();
    expect(warn.mock.calls.flat().join(" ")).not.toContain(KEY);
  });

  it("releases immediately on normal settle, once, and clears the timer", async () => {
    vi.useFakeTimers();
    const releaseOnce = vi.fn();

    await wrapResponseWithInflightRelease(new Response("ok"), {
      releaseOnce,
      waitForPersistence: async () => {},
    });

    expect(releaseOnce).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS * 2);
    expect(releaseOnce).toHaveBeenCalledTimes(1);
  });

  it("SSE: does not release before stream ends, then times out a hung persistence", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const slot = acquireInflightSlot(KEY, 1);
    let ctrl;
    const upstream = new ReadableStream({ start(c) { ctrl = c; } });
    const res = await wrapResponseWithInflightRelease(
      new Response(upstream, { headers: { "content-type": "text/event-stream" } }),
      { releaseOnce: slot.releaseOnce, waitForPersistence: () => new Promise(() => {}) },
    );

    const reader = res.body.getReader();
    ctrl.enqueue(new TextEncoder().encode("data: x\n\n"));
    await reader.read();
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS * 2);
    expect(getInflightCount(KEY)).toBe(1); // stream still open

    ctrl.close();
    const readDone = reader.read();
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    expect((await readDone).done).toBe(true);
    expect(getInflightCount(KEY)).toBe(0);
  });
});

describe("hung persistence cap", () => {
  function hangOne(key, waitForPersistence) {
    const slot = acquireInflightSlot(key, 1);
    expect(slot.acquired).toBe(true);
    return wrapResponseWithInflightRelease(new Response("ok"), { releaseOnce: slot.releaseOnce, waitForPersistence });
  }

  it("counts timed-out writes and decrements when each finally settles (resolve or reject)", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let resolveA, rejectB;
    const a = hangOne("k-a", () => new Promise((r) => { resolveA = r; }));
    const b = hangOne("k-b", () => new Promise((_, j) => { rejectB = j; }));
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    await Promise.all([a, b]);
    expect(getHungPersistenceCount()).toBe(2);

    resolveA();
    rejectB(new Error("db down"));
    await vi.advanceTimersByTimeAsync(0);
    expect(getHungPersistenceCount()).toBe(0);
  });

  it("writes that settle before the timeout are never counted", async () => {
    vi.useFakeTimers();
    await hangOne("k-fast", async () => {});
    await hangOne("k-fail", async () => { throw new Error("x"); });
    expect(getHungPersistenceCount()).toBe(0);
  });

  it("refuses new slots for every key at the cap, and accepts again once one settles", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const resolvers = [];
    const pending = [];
    for (let i = 0; i < MAX_HUNG_PERSISTENCE; i++) {
      pending.push(hangOne(`k-${i}`, () => new Promise((r) => resolvers.push(r))));
    }
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    await Promise.all(pending);
    expect(getHungPersistenceCount()).toBe(MAX_HUNG_PERSISTENCE);
    expect(getInflightCount("k-0")).toBe(0); // slots were released by the timeout

    const refused = acquireInflightSlot("fresh-key", 5);
    expect(refused.acquired).toBe(false);
    expect(getInflightCount("fresh-key")).toBe(0);

    resolvers[0]();
    await vi.advanceTimersByTimeAsync(0);
    expect(getHungPersistenceCount()).toBe(MAX_HUNG_PERSISTENCE - 1);
    expect(acquireInflightSlot("fresh-key", 5).acquired).toBe(true);
  });

  it("the cap does not apply when the limiter is disabled (no key / no max)", () => {
    getHungPersistenceCount(); // ensure the shared state exists
    for (let i = 0; i < MAX_HUNG_PERSISTENCE; i++) globalThis[Symbol.for("9router.restrictedIngressHungPersistence")].count++;
    expect(acquireInflightSlot("", 5).acquired).toBe(true);
    expect(acquireInflightSlot("k", 0).acquired).toBe(true);
    expect(acquireInflightSlot("k", 5).acquired).toBe(false);
  });
});
