import { extractApiKey } from "@/sse/services/auth.js";
import {
  getKeyAccessContext,
  resolveKeyAccessByApiKey,
  createSyntheticKeyAccessContext,
  extractClientApiKey,
  enforceKeyAccess,
} from "@/sse/services/keyAccess.js";
import { getCombos } from "@/lib/db/repos/combosRepo.js";
import { errorResponse } from "open-sse/utils/error.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { assertEndpointTargetsAllowed } from "./endpointKindGuard.js";
import {
  getRequestHostForAudit,
  extractRestrictedApiKey,
  restrictedErrorResponse,
  stripCorsFromResponse,
  auditRestrictedEvent,
  maskKeyForAudit,
} from "./index.js";

function finalizeRestrictedDenial(response, isEnforceRestricted, allowCors) {
  if (!isEnforceRestricted || !response) return response;
  let out = allowCors ? response : stripCorsFromResponse(response);
  if ([400, 401, 403, 413, 415].includes(out.status) && !out.headers.get("x-should-retry")) {
    const headers = new Headers(out.headers);
    headers.set("x-should-retry", "false");
    out = new Response(out.body, { status: out.status, statusText: out.statusText, headers });
  }
  return out;
}

/**
 * Unified 6-step Layer 3A authorization & endpoint-policy guard shared by
 * `src/sse/handlers/chat.js` and `src/sse/handlers/embeddings.js`.
 *
 * Step order (exact contract):
 *   1. Single DB lookup via resolveKeyAccessByApiKey (existence + isActive)
 *   2. keyAccess.denied (401 key_expired / 429 quota_exceeded) — baseline, BEFORE REQUIRE_RESTRICTED_KEY
 *   3. REQUIRE_RESTRICTED_KEY=true check
 *   (optional caller required-field check, e.g. missing model / embeddings missing input)
 *   4. Recursive endpoint-kind verification (assertEndpointTargetsAllowed)
 *   5. Env-level ALLOWED_MODELS / ALLOWED_<ENDPOINT>_MODELS (enforceKeyAccess parity)
 *   6. Per-key allowlist (enforceKeyAccess baseline)
 */
export async function authorizeRestrictedEndpointRequest({
  endpoint,
  request,
  pathname,
  modelStr,
  settings,
  restrictedConfig,
  isEnforceRestricted,
  log,
  logTag,
  beforeModelPolicyCheck = null,
}) {
  const hostForAudit = getRequestHostForAudit(request, restrictedConfig);
  const strictApiKey = extractRestrictedApiKey(request);

  // Enforce uses ONLY extractRestrictedApiKey; log preserves baseline extractors
  // while independently shadowing strict extractor failures.
  const apiKey = isEnforceRestricted ? strictApiKey : extractApiKey(request);
  if (!isEnforceRestricted && !strictApiKey) {
    auditRestrictedEvent({
      mode: "log",
      action: "shadow",
      reason: "auth_failed",
      method: request.method || "POST",
      pathname,
      host: hostForAudit,
      model: modelStr,
    });
  }

  if (apiKey) {
    log?.debug?.("AUTH", `API Key: ${log.maskKey(apiKey)}`);
  } else {
    log?.debug?.("AUTH", "No API key provided");
  }

  // Step 1: Single DB lookup (existence + isActive + limits + restricted)
  const resolved = await resolveKeyAccessByApiKey(apiKey);
  if (!resolved.found || !resolved.active) {
    if (isEnforceRestricted) {
      log?.warn?.("AUTH", apiKey ? "Invalid API key (restricted enforce)" : "Missing API key (restricted enforce)");
      auditRestrictedEvent({
        mode: "enforce",
        action: "deny",
        reason: "auth_failed",
        method: request.method || "POST",
        pathname,
        host: hostForAudit,
        model: modelStr,
        maskedKey: maskKeyForAudit(apiKey),
        status: 401,
      });
      return {
        deniedResponse: restrictedErrorResponse(401, apiKey ? "Invalid API key" : "Missing API key", {
          type: "authentication_error",
          code: "invalid_api_key",
          allowCors: restrictedConfig.allowCors,
          mode: "enforce",
        }),
      };
    }
    if (strictApiKey) {
      auditRestrictedEvent({
        mode: "log",
        action: "shadow",
        reason: "auth_failed",
        method: request.method || "POST",
        pathname,
        host: hostForAudit,
        model: modelStr,
        maskedKey: maskKeyForAudit(strictApiKey),
      });
    }
    if (settings.requireApiKey) {
      log?.warn?.("AUTH", apiKey ? "Invalid API key (requireApiKey=true)" : "Missing API key (requireApiKey=true)");
      return {
        deniedResponse: errorResponse(HTTP_STATUS.UNAUTHORIZED, apiKey ? "Invalid API key" : "Missing API key"),
      };
    }
  }

  // In enforce mode reuse resolved.keyAccess (strict 2-source extractor);
  // in log mode preserve baseline 4-source getKeyAccessContext when client passed ?key=/x-goog-api-key.
  let keyAccess;
  if (isEnforceRestricted) {
    keyAccess = resolved.keyAccess;
  } else {
    const baselineClientKey = extractClientApiKey(request);
    if (baselineClientKey && baselineClientKey === apiKey) {
      keyAccess = resolved.keyAccess;
    } else {
      keyAccess = await getKeyAccessContext(request);
    }
  }

  // Step 2: keyAccess.denied (401 key_expired / 429 quota_exceeded) — baseline, BEFORE REQUIRE_RESTRICTED_KEY
  if (keyAccess?.denied) {
    return {
      deniedResponse: finalizeRestrictedDenial(keyAccess.denied, isEnforceRestricted, restrictedConfig.allowCors),
    };
  }

  // Step 3: REQUIRE_RESTRICTED_KEY=true
  if (restrictedConfig.requireRestrictedKey && !keyAccess?.restricted) {
    if (isEnforceRestricted) {
      auditRestrictedEvent({
        mode: "enforce",
        action: "deny",
        reason: "unrestricted_key_denied",
        method: request.method || "POST",
        pathname,
        host: hostForAudit,
        model: modelStr,
        maskedKey: maskKeyForAudit(apiKey),
        status: 403,
      });
      return {
        deniedResponse: restrictedErrorResponse(403, "Restricted API key required on restricted ingress", {
          type: "forbidden",
          code: "unrestricted_key_denied",
          allowCors: restrictedConfig.allowCors,
          mode: "enforce",
        }),
      };
    }
    auditRestrictedEvent({
      mode: "log",
      action: "shadow",
      reason: "unrestricted_key_denied",
      method: request.method || "POST",
      pathname,
      host: hostForAudit,
      model: modelStr,
      maskedKey: maskKeyForAudit(apiKey),
    });
  }

  if (!modelStr) {
    log?.warn?.(logTag || endpoint.toUpperCase(), "Missing model");
    return {
      deniedResponse: finalizeRestrictedDenial(
        errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model"),
        isEnforceRestricted,
        restrictedConfig.allowCors
      ),
    };
  }

  if (typeof beforeModelPolicyCheck === "function") {
    const preCheckRes = beforeModelPolicyCheck();
    if (preCheckRes) {
      return {
        deniedResponse: finalizeRestrictedDenial(preCheckRes, isEnforceRestricted, restrictedConfig.allowCors),
      };
    }
  }

  // Load combos snapshot once and share across Steps 4, 5, and 6
  const combosSnapshot = await getCombos();

  // Step 4: Recursive endpoint-kind verification
  const kindCheck = await assertEndpointTargetsAllowed(endpoint, modelStr, restrictedConfig, {
    combos: combosSnapshot,
    settings,
  });
  if (!kindCheck.allowed) {
    if (isEnforceRestricted) {
      auditRestrictedEvent({
        mode: "enforce",
        action: "deny",
        reason: "endpoint_model_kind_mismatch",
        method: request.method || "POST",
        pathname,
        host: hostForAudit,
        model: modelStr,
        maskedKey: maskKeyForAudit(apiKey),
        status: 403,
      });
      return {
        deniedResponse: restrictedErrorResponse(403, `Model is not allowed on ${endpoint} endpoint`, {
          type: "forbidden",
          code: "endpoint_model_kind_mismatch",
          allowCors: restrictedConfig.allowCors,
          mode: "enforce",
        }),
      };
    }
    auditRestrictedEvent({
      mode: "log",
      action: "shadow",
      reason: "endpoint_model_kind_mismatch",
      method: request.method || "POST",
      pathname,
      host: hostForAudit,
      model: modelStr,
      maskedKey: maskKeyForAudit(apiKey),
    });
  }

  // Step 5: Env-level ALLOWED_MODELS / ALLOWED_<ENDPOINT>_MODELS (enforceKeyAccess parity)
  const endpointAllowList = endpoint === "embeddings"
    ? restrictedConfig.allowedEmbeddingModels
    : restrictedConfig.allowedChatModels;
  const endpointCtxName = endpoint === "embeddings"
    ? "restricted-ingress-allowed-embedding-models"
    : "restricted-ingress-allowed-chat-models";

  let envModelDenied = null;
  if (restrictedConfig.allowedModels.length > 0) {
    envModelDenied = await enforceKeyAccess(
      createSyntheticKeyAccessContext(restrictedConfig.allowedModels, "restricted-ingress-allowed-models"),
      modelStr,
      combosSnapshot
    );
  }
  if (!envModelDenied && endpointAllowList.length > 0) {
    envModelDenied = await enforceKeyAccess(
      createSyntheticKeyAccessContext(endpointAllowList, endpointCtxName),
      modelStr,
      combosSnapshot
    );
  }
  if (envModelDenied) {
    if (isEnforceRestricted) {
      auditRestrictedEvent({
        mode: "enforce",
        action: "deny",
        reason: "model_not_allowed",
        method: request.method || "POST",
        pathname,
        host: hostForAudit,
        model: modelStr,
        maskedKey: maskKeyForAudit(apiKey),
        status: 403,
      });
      return {
        deniedResponse: restrictedErrorResponse(403, "Model is not allowed on restricted ingress", {
          type: "forbidden",
          code: "model_not_allowed",
          allowCors: restrictedConfig.allowCors,
          mode: "enforce",
        }),
      };
    }
    auditRestrictedEvent({
      mode: "log",
      action: "shadow",
      reason: "model_not_allowed",
      method: request.method || "POST",
      pathname,
      host: hostForAudit,
      model: modelStr,
      maskedKey: maskKeyForAudit(apiKey),
    });
  }

  // Step 6: Per-key allowlist (baseline, enforced in both log and enforce)
  const keyAccessDenied = await enforceKeyAccess(keyAccess, modelStr, combosSnapshot);
  if (keyAccessDenied) {
    return {
      deniedResponse: finalizeRestrictedDenial(keyAccessDenied, isEnforceRestricted, restrictedConfig.allowCors),
    };
  }

  return {
    deniedResponse: null,
    apiKey,
    keyAccess,
    combosSnapshot,
  };
}
