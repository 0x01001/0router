import crypto from "node:crypto";
import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import { getSettings } from "@/lib/localDb";
import { getModelInfo, getComboModels } from "../services/model.js";
import {
  getKeyAccessContext,
  enforceKeyAccess,
} from "../services/keyAccess.js";
import { handleEmbeddingsCore } from "open-sse/handlers/embeddingsCore.js";
import { handleComboChat } from "open-sse/services/combo.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { saveRequestUsage } from "@/lib/usageDb.js";
import {
  getRestrictedIngressConfig,
  matchesRestrictedIngress,
  getRequestHostForAudit,
  restrictedErrorResponse,
  auditRestrictedEvent,
  maskKeyForAudit,
  sanitizeAuditString,
  acquireInflightSlot,
} from "@/lib/security/restrictedIngress/index.js";
import { estimateInputTokens } from "open-sse/utils/usageTracking.js";
import { verifyResolvedLeafTarget } from "@/lib/security/restrictedIngress/endpointKindGuard.js";
import { authorizeRestrictedEndpointRequest } from "@/lib/security/restrictedIngress/authorizeEndpoint.js";
import { recordUserText } from "@/lib/auditPayload.js";
import {
  runWithRestrictedLogContext,
  isInRestrictedLogContext,
  formatSafeErrorForLog,
} from "open-sse/utils/restrictedLogContext.js";

function exactEmbeddingUsage(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.estimated === true) return null;
  const promptTokens = raw.prompt_tokens ?? raw.input_tokens;
  const completionTokens = raw.completion_tokens ?? raw.output_tokens ?? 0;
  const totalTokens = raw.total_tokens;
  if (!Number.isSafeInteger(promptTokens) || promptTokens <= 0 || completionTokens !== 0 || totalTokens !== promptTokens) return null;
  return { prompt_tokens: promptTokens, completion_tokens: 0, total_tokens: totalTokens };
}

/**
 * Handle embeddings request for the SSE/Next.js server.
 * Follows the same auth + fallback pattern as handleChat.
 *
 * @param {Request} request
 */
export async function handleEmbeddings(request, options = null) {
  const restrictedConfig =
    options?.restrictedIngressConfig || getRestrictedIngressConfig(process.env, { dedupeWarnings: true });
  const isRestrictedIngress =
    options?.restrictedIngress ?? matchesRestrictedIngress(request, restrictedConfig);
  const execute = () => handleEmbeddingsInner(request, options, restrictedConfig, isRestrictedIngress);
  return isRestrictedIngress ? runWithRestrictedLogContext(execute) : execute();
}

async function handleEmbeddingsInner(request, options, restrictedConfig, isRestrictedIngress) {
  const restrictedMode = options?.restrictedIngressMode ?? restrictedConfig.mode;
  const isEnforceRestricted = isRestrictedIngress && restrictedMode === "enforce";
  const isActiveRestricted = isRestrictedIngress && restrictedMode !== "off";

  let body;
  if (options?.preParsedBody !== undefined) {
    body = options.preParsedBody;
  } else {
    try {
      body = await request.json();
      recordUserText(request, body);
    } catch {
      log.warn("EMBEDDINGS", "Invalid JSON body");
      return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      log.warn("EMBEDDINGS", "Request body must be a JSON object");
      return errorResponse(HTTP_STATUS.BAD_REQUEST, "Request body must be a JSON object");
    }
  }

  const url = new URL(request.url);
  const modelStr = body.model;
  const safeModelLog = sanitizeAuditString(modelStr ?? "", 128) || "";

  log.request("POST", `${url.pathname} | ${safeModelLog}`);

  const settings = await getSettings();
  let apiKey;
  let keyAccess;
  let combosSnapshot = null;

  if (isActiveRestricted) {
    const authResult = await authorizeRestrictedEndpointRequest({
      endpoint: "embeddings",
      request,
      pathname: url.pathname,
      modelStr,
      settings,
      restrictedConfig,
      isEnforceRestricted,
      log,
      logTag: "EMBEDDINGS",
      beforeModelPolicyCheck: () => {
        if (!body.input) {
          log.warn("EMBEDDINGS", "Missing input");
          return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing required field: input");
        }
        return null;
      },
    });
    if (authResult.deniedResponse) return authResult.deniedResponse;
    apiKey = authResult.apiKey;
    keyAccess = authResult.keyAccess;
    combosSnapshot = authResult.combosSnapshot;
  } else {
    apiKey = extractApiKey(request);
    if (apiKey) {
      log.debug("AUTH", `API Key: ${log.maskKey(apiKey)}`);
    } else {
      log.debug("AUTH", "No API key provided (local mode)");
    }

    if (settings.requireApiKey) {
      if (!apiKey) {
        log.warn("AUTH", "Missing API key (requireApiKey=true)");
        return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
      }
      const valid = await isValidApiKey(apiKey);
      if (!valid) {
        log.warn("AUTH", "Invalid API key (requireApiKey=true)");
        return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
      }
    }

    if (!modelStr) {
      log.warn("EMBEDDINGS", "Missing model");
      return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
    }

    if (!body.input) {
      log.warn("EMBEDDINGS", "Missing input");
      return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing required field: input");
    }

    const keyAccessDenied = await enforceKeyAccess(await getKeyAccessContext(request), modelStr);
    if (keyAccessDenied) return keyAccessDenied;
  }

  const clientSignal = isEnforceRestricted ? (request?.signal || null) : null;
  // Audit requestId (withRequestAudit) doubles as the usage requestId.
  const requestId = options?.requestId || (isEnforceRestricted ? crypto.randomUUID() : null);
  const onPersistError = isEnforceRestricted
    ? (err, entry) => {
        auditRestrictedEvent({
          mode: "enforce",
          action: "usage_persist_error",
          reason: "db_write_failed",
          method: request?.method || "POST",
          pathname: url.pathname,
          host: getRequestHostForAudit(request, restrictedConfig),
          model: entry?.model || modelStr,
          maskedKey: maskKeyForAudit(entry?.apiKey || apiKey),
          message: formatSafeErrorForLog(err, null, true),
        });
      }
    : null;

  let inflightSlot = null;
  if (isEnforceRestricted && restrictedConfig.maxInflightPerKey >= 1) {
    inflightSlot = acquireInflightSlot(apiKey, restrictedConfig.maxInflightPerKey);
    if (!inflightSlot.acquired) {
      auditRestrictedEvent({
        mode: "enforce",
        action: "deny",
        reason: "inflight_limit_exceeded",
        method: request?.method || "POST",
        pathname: url.pathname,
        host: getRequestHostForAudit(request, restrictedConfig),
        model: modelStr,
        maskedKey: maskKeyForAudit(apiKey),
        status: 429,
      });
      return restrictedErrorResponse(429, "Too many concurrent requests for this API key", {
        type: "rate_limit_error",
        code: "inflight_limit_exceeded",
        allowCors: restrictedConfig.allowCors,
        mode: "enforce",
      });
    }
  }

  const restrictedCtx = {
    isRestrictedIngress,
    isEnforceRestricted,
    restrictedConfig,
    combosSnapshot,
    clientSignal,
    requestId,
    onPersistError,
  };

  const runEmbedExecution = async () => {
    // Combo: try each member model with the same account/model fallback as chat.
    // Fusion and capability auto-switch are chat-only, so embeddings always walk the list.
    const comboModels = await getComboModels(modelStr);
    if (comboModels) {
      const strategy = settings.comboStrategies?.[modelStr]?.fallbackStrategy || settings.comboStrategy || "fallback";
      let comboStrategy = strategy === "fusion" ? "fallback" : strategy;
      if (isEnforceRestricted && comboStrategy === "smart") {
        comboStrategy = "fallback";
      }
      log.info("EMBEDDINGS", `Combo "${safeModelLog}" with ${comboModels.length} models (strategy: ${comboStrategy})`);
      return handleComboChat({
        body,
        models: comboModels,
        handleSingleModel: (b, m) => handleSingleModelEmbeddings(b, m, url, apiKey, restrictedCtx),
        log,
        comboName: modelStr,
        comboStrategy,
        comboStickyLimit: settings.comboStickyRoundRobinLimit,
        autoSwitch: false,
        sessionSticky: isEnforceRestricted ? false : undefined,
        resolveSmartChoice: null,
        clientSignal,
      });
    }

    return handleSingleModelEmbeddings(body, modelStr, url, apiKey, restrictedCtx);
  };

  if (!inflightSlot) {
    return runEmbedExecution();
  }

  try {
    return await runEmbedExecution();
  } finally {
    inflightSlot.releaseOnce();
  }
}

/**
 * Embeddings for one provider/model string: resolve, then credential + fallback loop.
 * @returns {Promise<Response>}
 */
async function handleSingleModelEmbeddings(body, modelStr, url, apiKey, restrictedCtx = null) {
  const modelInfo = await getModelInfo(modelStr);
  if (!modelInfo.provider) {
    log.warn("EMBEDDINGS", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  const { provider, model } = modelInfo;

  // Defense-in-depth: verify resolved leaf target kind right before credential lookup
  if (restrictedCtx?.isEnforceRestricted && restrictedCtx?.restrictedConfig) {
    const leafCheck = await verifyResolvedLeafTarget("embeddings", provider, model, restrictedCtx.restrictedConfig, {
      combos: restrictedCtx.combosSnapshot,
      targetLabel: modelStr,
    });
    if (!leafCheck.allowed) {
      return restrictedErrorResponse(403, "Model is not allowed on embeddings endpoint", {
        type: "forbidden",
        code: "endpoint_model_kind_mismatch",
        allowCors: restrictedCtx.restrictedConfig.allowCors,
        mode: "enforce",
      });
    }
  }

  if (modelStr !== `${provider}/${model}`) {
    log.info("ROUTING", `${modelStr} → ${provider}/${model}`);
  } else {
    log.info("ROUTING", `Provider: ${provider}, Model: ${model}`);
  }

  // Credential + fallback loop (mirrors handleChat)
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;

  const effectiveSignal = restrictedCtx?.clientSignal || null;

  while (true) {
    if (effectiveSignal?.aborted) {
      return errorResponse(499, "Request aborted");
    }
    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model);

    // All accounts unavailable
    if (!credentials || credentials.allRateLimited) {
      const restrictedLog = !!restrictedCtx?.isRestrictedIngress || isInRestrictedLogContext();
      if (credentials?.allRateLimited) {
        const rawErrorMsg = lastError || credentials.lastError || "Unavailable";
        const status = lastStatus || Number(credentials.lastErrorCode) || HTTP_STATUS.SERVICE_UNAVAILABLE;
        const safeMsg = restrictedLog ? formatSafeErrorForLog(rawErrorMsg, status, true) : rawErrorMsg;
        log.warn("EMBEDDINGS", `[${provider}/${model}] ${safeMsg} (${credentials.retryAfterHuman})`);
        return unavailableResponse(status, restrictedLog ? safeMsg : `[${provider}/${model}] ${safeMsg}`, credentials.retryAfter, credentials.retryAfterHuman);
      }
      if (excludeConnectionIds.size === 0) {
        log.error("AUTH", `No credentials for provider: ${provider}`);
        return errorResponse(HTTP_STATUS.BAD_REQUEST, restrictedLog ? "Provider unavailable" : `No credentials for provider: ${provider}`);
      }
      log.warn("EMBEDDINGS", "No more accounts available", { provider });
      const finalStatus = lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE;
      const finalMsg = restrictedLog ? formatSafeErrorForLog(lastError, finalStatus, true) : (lastError || "All accounts unavailable");
      return errorResponse(finalStatus, finalMsg);
    }

    log.info("AUTH", `\x1b[32mUsing ${provider} account: ${credentials.connectionName}\x1b[0m`);

    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

    const result = await handleEmbeddingsCore({
      body: { ...body, model: `${provider}/${model}` },
      modelInfo: { provider, model },
      credentials: refreshedCredentials,
      log,
      signal: effectiveSignal,
      onCredentialsRefreshed: async (newCreds) => {
        await updateProviderCredentials(credentials.connectionId, {
          ...newCreds,
          existingProviderSpecificData: credentials.providerSpecificData,
          testStatus: "active"
        });
      },
      onRequestSuccess: async () => {
        await clearAccountError(credentials.connectionId, credentials, model);
      }
    });

    if (result.success) {
      let usage = exactEmbeddingUsage(result.usage);
      if (!usage && restrictedCtx?.isEnforceRestricted) {
        // Enforce-only: estimate input tokens directly from body.input (NO +2000 buffer)
        // when provider (e.g. Gemini) reports 0 prompt tokens. Localhost stays untouched.
        const estIn = Math.max(1, estimateInputTokens({ input: body.input }));
        usage = { prompt_tokens: estIn, completion_tokens: 0, total_tokens: estIn, estimated: true };
      }
      if (usage) {
        const usageEntry = {
          provider,
          model,
          connectionId: credentials.connectionId,
          apiKey,
          endpoint: url.pathname,
          tokens: usage,
          status: "success",
          ...(restrictedCtx?.requestId ? { requestId: restrictedCtx.requestId } : {}),
          ...(restrictedCtx?.isEnforceRestricted ? { usageCallId: crypto.randomUUID() } : {}),
        };
        if (restrictedCtx?.isEnforceRestricted) {
          await saveRequestUsage(usageEntry, { throwOnError: true }).catch((err) => {
            restrictedCtx.onPersistError?.(err, usageEntry);
          });
        } else {
          saveRequestUsage(usageEntry).catch(() => {});
        }
      }
      return result.response;
    }

    if (result.status === 499 || effectiveSignal?.aborted) {
      if (restrictedCtx?.isEnforceRestricted && result.fetchStarted) {
        const estIn = Math.max(1, estimateInputTokens({ input: body.input }));
        const cancelEntry = {
          provider,
          model,
          connectionId: credentials.connectionId,
          apiKey,
          endpoint: url.pathname,
          tokens: { prompt_tokens: estIn, completion_tokens: 0, total_tokens: estIn, estimated: true },
          status: "client_cancel",
          ...(restrictedCtx?.requestId ? { requestId: restrictedCtx.requestId } : {}),
          usageCallId: crypto.randomUUID(),
        };
        await saveRequestUsage(cancelEntry, { throwOnError: true }).catch((err) => {
          restrictedCtx.onPersistError?.(err, cancelEntry);
        });
      }
      return result.response || errorResponse(499, "Request aborted");
    }

    const { shouldFallback } = await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model);

    if (shouldFallback) {
      const restrictedLog = !!restrictedCtx?.isRestrictedIngress || isInRestrictedLogContext();
      log.warn("AUTH", `Account ${credentials.connectionName} unavailable (${result.status}), trying fallback`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = restrictedLog ? formatSafeErrorForLog(result.error, result.status, true) : result.error;
      lastStatus = result.status;
      continue;
    }

    return result.response;
  }
}
