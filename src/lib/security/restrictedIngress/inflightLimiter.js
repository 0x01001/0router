/**
 * Per-API-key in-flight concurrency limiter for restricted ingress (MODE=enforce).
 *
 * Counter map is stored on globalThis[Symbol.for("9router.restrictedIngressInflight")]
 * so chat and embeddings route bundles share the same per-key budget within a single
 * Node process / JS realm. (Note: does not synchronize across separate OS processes.)
 */

import * as log from "@/sse/utils/logger.js";

const INFLIGHT_SYMBOL = Symbol.for("9router.restrictedIngressInflight");
const HUNG_PERSISTENCE_SYMBOL = Symbol.for("9router.restrictedIngressHungPersistence");
// Upper bound on holding a slot for usage persistence; a hung DB must not pin a key at 429.
export const PERSISTENCE_RELEASE_TIMEOUT_MS = 30000;
// Timed-out persistence writes still pending process-wide. Past this, new slots are refused
// (fail closed) so a hung DB cannot pile up unbounded promises or let keys outrun unrecorded usage.
export const MAX_HUNG_PERSISTENCE = 64;

function getInflightMap() {
  if (!globalThis[INFLIGHT_SYMBOL]) {
    globalThis[INFLIGHT_SYMBOL] = new Map();
  }
  return globalThis[INFLIGHT_SYMBOL];
}

function getHungState() {
  if (!globalThis[HUNG_PERSISTENCE_SYMBOL]) {
    globalThis[HUNG_PERSISTENCE_SYMBOL] = { count: 0 };
  }
  return globalThis[HUNG_PERSISTENCE_SYMBOL];
}

export function getInflightCount(apiKey) {
  if (!apiKey) return 0;
  return getInflightMap().get(apiKey) || 0;
}

export function getHungPersistenceCount() {
  return getHungState().count;
}

export function resetInflightCounts() {
  getInflightMap().clear();
  getHungState().count = 0;
}

/**
 * Attempts to reserve 1 in-flight slot for `apiKey` up to `maxInflightPerKey`.
 * Returns `{ acquired, releaseOnce, current }`. `releaseOnce()` is idempotent.
 */
export function acquireInflightSlot(apiKey, maxInflightPerKey) {
  if (!apiKey || !(Number.isInteger(maxInflightPerKey) && maxInflightPerKey >= 1)) {
    return { acquired: true, releaseOnce: () => {}, current: 0 };
  }

  const map = getInflightMap();
  const current = map.get(apiKey) || 0;
  if (current >= maxInflightPerKey || getHungState().count >= MAX_HUNG_PERSISTENCE) {
    return { acquired: false, releaseOnce: () => {}, current };
  }

  map.set(apiKey, current + 1);
  let released = false;
  const releaseOnce = () => {
    if (released) return;
    released = true;
    const cur = map.get(apiKey) || 0;
    if (cur <= 1) map.delete(apiKey);
    else map.set(apiKey, cur - 1);
  };

  return { acquired: true, releaseOnce, current: current + 1 };
}

/**
 * Holds an acquired in-flight slot until:
 * - For SSE streaming responses (`text/event-stream` with body): the stream reaches
 *   EOF / error / cancel AND `waitForPersistence()` settles (never released early at TTFB!).
 * - For non-streaming / error responses: `waitForPersistence()` settles.
 * Always calls `releaseOnce()` in `finally` even if DB persistence throws or hangs
 * (bounded by PERSISTENCE_RELEASE_TIMEOUT_MS; past MAX_HUNG_PERSISTENCE pending hung writes,
 * acquireInflightSlot refuses new slots until some settle).
 */
export async function wrapResponseWithInflightRelease(response, { releaseOnce, waitForPersistence }) {
  const waitPersist = async () => {
    if (typeof waitForPersistence === "function") {
      let timer;
      let timedOut = false;
      const persist = Promise.resolve().then(waitForPersistence);
      // A timed-out write stays counted as hung until it finally settles (either way).
      const settleHung = () => {
        if (!timedOut) return;
        const hung = getHungState();
        hung.count = Math.max(0, hung.count - 1);
      };
      persist.then(settleHung, settleHung);
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          getHungState().count += 1;
          log.warn("INGRESS", `usage persistence did not settle within ${PERSISTENCE_RELEASE_TIMEOUT_MS}ms; releasing in-flight slot (hung=${getHungState().count})`);
          resolve();
        }, PERSISTENCE_RELEASE_TIMEOUT_MS);
      });
      try {
        await Promise.race([persist, timeout]);
      } catch {
        // Persistence errors are already reported via onPersistError; never stall slot release.
      } finally {
        clearTimeout(timer);
      }
    }
  };

  if (!response) {
    try {
      await waitPersist();
    } finally {
      releaseOnce();
    }
    return response;
  }

  const ct = (response.headers?.get?.("content-type") || "").toLowerCase();
  const isSSE = ct.includes("text/event-stream") && Boolean(response.body);

  if (!isSSE) {
    try {
      await waitPersist();
    } finally {
      releaseOnce();
    }
    return response;
  }

  const reader = response.body.getReader();
  let finalized = false;
  const finalizeSlot = async () => {
    if (finalized) return;
    finalized = true;
    try {
      await waitPersist();
    } finally {
      releaseOnce();
    }
  };

  const wrappedBody = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          await finalizeSlot();
          try { controller.close(); } catch {}
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        await finalizeSlot();
        try { controller.error(err); } catch {}
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } catch {
        // Ignore downstream cancel errors
      }
      await finalizeSlot();
    },
  });

  return new Response(wrappedBody, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
