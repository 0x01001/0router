/**
 * Shared cancellation helpers for open-sse (no imports from src/@/).
 */

export const FUSION_PANEL_CANCELLED = Symbol.for("9router.fusionPanelCancelled");

export function createAbortError(reason) {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason ? reason : "Request aborted");
  err.name = "AbortError";
  return err;
}

/**
 * Recognizes client disconnect / cancellation uniformly across Node fetch
 * (`AbortError`) and Next.js 16 (`ResponseAborted`), while distinguishing
 * internal fusion straggler cancellation (`FUSION_PANEL_CANCELLED`).
 */
export function isClientAbortError(err, clientSignal = null) {
  if (err === FUSION_PANEL_CANCELLED || err?.reason === FUSION_PANEL_CANCELLED) {
    return false;
  }
  if (clientSignal?.aborted === true) {
    if (clientSignal.reason === FUSION_PANEL_CANCELLED) return false;
    return true;
  }
  if (err && typeof err === "object") {
    if (err.name === "ResponseAborted") return true;
    if (err.name === "AbortError") {
      if (clientSignal && !clientSignal.aborted) return false;
      return true;
    }
  }
  return false;
}

/**
 * Sleeps for `ms` ms, rejecting immediately if `signal` is already aborted or
 * aborts mid-sleep. Always removes both timer and abort listener to avoid leaks.
 */
export function abortableSleep(ms, signal = null) {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }
  if (!(ms > 0)) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    let timer = null;
    const onAbort = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      reject(createAbortError(signal.reason));
    };
    timer = setTimeout(() => {
      timer = null;
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/**
 * Combines multiple optional AbortSignals safely.
 */
export function combineSignals(...signals) {
  const valid = signals.filter(Boolean);
  if (valid.length === 0) return undefined;
  if (valid.length === 1) return valid[0];
  return AbortSignal.any(valid);
}
