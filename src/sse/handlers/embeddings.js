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
import { getKeyAccessContext, enforceKeyAccess } from "../services/keyAccess.js";
import { handleEmbeddingsCore } from "open-sse/handlers/embeddingsCore.js";
import { handleComboChat } from "open-sse/services/combo.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { saveRequestUsage } from "@/lib/usageDb.js";
import { sanitizeAuditString } from "@/lib/security/restrictedIngress/index.js";
import { withIngress, readIngressBody, authorizeIngress, checkIngressTarget } from "@/lib/security/restrictedIngress/routeGuard.js";
import { estimateInputTokens } from "open-sse/utils/usageTracking.js";
import { getIngressContext, formatSafeErrorForLog } from "open-sse/utils/restrictedLogContext.js";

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
  return withIngress("embeddings", request, options, () => handleEmbeddingsRequest(request));
}

async function handleEmbeddingsRequest(request) {
  let body;
  try {
    body = await readIngressBody(request);
  } catch {
    log.warn("EMBEDDINGS", "Invalid JSON body");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    log.warn("EMBEDDINGS", "Request body must be a JSON object");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Request body must be a JSON object");
  }

  const url = new URL(request.url);
  const modelStr = body.model;
  const safeModelLog = sanitizeAuditString(modelStr ?? "", 128) || "";

  log.request("POST", `${url.pathname} | ${safeModelLog}`);

  const missingInput = () => {
    if (body.input) return null;
    log.warn("EMBEDDINGS", "Missing input");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing required field: input");
  };
  const ingressDenied = await authorizeIngress(request, body, { beforeModelPolicyCheck: missingInput });
  if (ingressDenied) return ingressDenied;

  // Log API key (masked)
  const apiKey = extractApiKey(request);
  if (apiKey) {
    log.debug("AUTH", `API Key: ${log.maskKey(apiKey)}`);
  } else {
    log.debug("AUTH", "No API key provided (local mode)");
  }

  // Enforce API key if enabled in settings
  const settings = await getSettings();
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

  const inputDenied = missingInput();
  if (inputDenied) return inputDenied;

  // Per-key access control: checked before any credential lookup.
  const keyAccessDenied = await enforceKeyAccess(await getKeyAccessContext(request), modelStr);
  if (keyAccessDenied) return keyAccessDenied;

  // Combo: try each member model with the same account/model fallback as chat.
  // Fusion and capability auto-switch are chat-only, so embeddings always walk the list.
  const comboModels = await getComboModels(modelStr);
  if (comboModels) {
    const strategy = settings.comboStrategies?.[modelStr]?.fallbackStrategy || settings.comboStrategy || "fallback";
    const comboStrategy = strategy === "fusion" ? "fallback" : strategy;
    log.info("EMBEDDINGS", `Combo "${safeModelLog}" with ${comboModels.length} models (strategy: ${comboStrategy})`);
    return handleComboChat({
      body,
      models: comboModels,
      handleSingleModel: (b, m) => handleSingleModelEmbeddings(b, m, url, apiKey),
      log,
      comboName: modelStr,
      comboStrategy,
      comboStickyLimit: settings.comboStickyRoundRobinLimit,
      autoSwitch: false,
    });
  }

  return handleSingleModelEmbeddings(body, modelStr, url, apiKey);
}

/**
 * Embeddings for one provider/model string: resolve, then credential + fallback loop.
 * @returns {Promise<Response>}
 */
async function handleSingleModelEmbeddings(body, modelStr, url, apiKey) {
  const modelInfo = await getModelInfo(modelStr);
  if (!modelInfo.provider) {
    log.warn("EMBEDDINGS", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  const { provider, model } = modelInfo;

  const targetDenied = await checkIngressTarget(modelStr, provider, model);
  if (targetDenied) return targetDenied;
  const { restricted, enforce, clientSignal, requestId, onPersistError } = getIngressContext();

  if (modelStr !== `${provider}/${model}`) {
    log.info("ROUTING", `${modelStr} → ${provider}/${model}`);
  } else {
    log.info("ROUTING", `Provider: ${provider}, Model: ${model}`);
  }

  // Credential + fallback loop (mirrors handleChat)
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;

  const recordUsage = async (credentials, tokens, status) => {
    const entry = {
      provider,
      model,
      connectionId: credentials.connectionId,
      apiKey,
      endpoint: url.pathname,
      tokens,
      status,
      ...(requestId ? { requestId } : {}),
      ...(enforce ? { usageCallId: crypto.randomUUID() } : {}),
    };
    if (!enforce) {
      saveRequestUsage(entry).catch(() => {});
      return;
    }
    await saveRequestUsage(entry, { throwOnError: true }).catch((err) => onPersistError?.(err, entry));
  };
  // Enforce only: counted from body.input when the provider reports no prompt tokens (e.g. Gemini) or the client left.
  const estimatedUsage = () => {
    const tokens = Math.max(1, estimateInputTokens({ input: body.input }));
    return { prompt_tokens: tokens, completion_tokens: 0, total_tokens: tokens, estimated: true };
  };

  while (true) {
    if (clientSignal?.aborted) return errorResponse(499, "Request aborted");
    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model);

    // All accounts unavailable
    if (!credentials || credentials.allRateLimited) {
      if (credentials?.allRateLimited) {
        const status = lastStatus || Number(credentials.lastErrorCode) || HTTP_STATUS.SERVICE_UNAVAILABLE;
        const errorMsg = formatSafeErrorForLog(lastError || credentials.lastError || "Unavailable", status);
        log.warn("EMBEDDINGS", `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
        return unavailableResponse(status, restricted ? errorMsg : `[${provider}/${model}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman);
      }
      if (excludeConnectionIds.size === 0) {
        log.error("AUTH", `No credentials for provider: ${provider}`);
        return errorResponse(HTTP_STATUS.BAD_REQUEST, restricted ? "Provider unavailable" : `No credentials for provider: ${provider}`);
      }
      log.warn("EMBEDDINGS", "No more accounts available", { provider });
      const status = lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE;
      return errorResponse(status, restricted ? formatSafeErrorForLog(lastError, status) : lastError || "All accounts unavailable");
    }

    log.info("AUTH", `\x1b[32mUsing ${provider} account: ${credentials.connectionName}\x1b[0m`);

    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

    const result = await handleEmbeddingsCore({
      body: { ...body, model: `${provider}/${model}` },
      modelInfo: { provider, model },
      credentials: refreshedCredentials,
      log,
      signal: clientSignal,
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
      const usage = exactEmbeddingUsage(result.usage) || (enforce ? estimatedUsage() : null);
      if (usage) await recordUsage(credentials, usage, "success");
      return result.response;
    }

    if (result.status === 499 || clientSignal?.aborted) {
      if (enforce && result.fetchStarted) await recordUsage(credentials, estimatedUsage(), "client_cancel");
      return result.response || errorResponse(499, "Request aborted");
    }

    const { shouldFallback } = await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model);

    if (shouldFallback) {
      log.warn("AUTH", `Account ${credentials.connectionName} unavailable (${result.status}), trying fallback`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      continue;
    }

    return result.response;
  }
}
