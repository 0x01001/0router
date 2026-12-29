import crypto from "node:crypto";
import "open-sse/index.js";

import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import { handleAntigravityQuotaError, clearAntigravityStrikes } from "../services/antigravityQuota.js";
import { getSettings } from "@/lib/localDb";
import { getModelInfo, getComboModels } from "../services/model.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { DEFAULT_HEADROOM_URL } from "@/lib/headroom/detect";
import { getTransform as getPxpipeTransform } from "@/lib/pxpipe/loader.js";
import { appendPxpipeEvent } from "@/lib/pxpipe/events.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { classifyClaudeError } from "open-sse/utils/claudeCloaking.js";
import { upstreamResponseHeaders } from "open-sse/utils/upstreamHeaders.js";
import { isCodexReviewModel } from "open-sse/config/providerModels.js";
import { resolveProviderId } from "@/shared/constants/providers.js";
import { handleComboChat, handleFusionChat, detectRequiredCapabilities } from "open-sse/services/combo.js";
import { augmentModelsWithCapacityAdapter, withCapacityAdapterStripping, getActiveAdapterStrategy } from "open-sse/services/capacityAdapter.js";
import { handleBypassRequest } from "open-sse/utils/bypassHandler.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { FORMATS, detectFormatByEndpoint } from "open-sse/translator/formats.js";
import { resolveSessionIdentity } from "open-sse/utils/sessionManager.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import {
  getKeyAccessContext,
  enforceKeyAccess,
  filterAdapterModels,
} from "../services/keyAccess.js";
import { resolveSmartChoice } from "../services/systemoneRouter.js";
import {
  getRestrictedIngressConfig,
  matchesRestrictedIngress,
  getRequestHostForAudit,
  sanitizeRestrictedClientHeaders,
  restrictedErrorResponse,
  auditRestrictedEvent,
  maskKeyForAudit,
  acquireInflightSlot,
  wrapResponseWithInflightRelease,
} from "@/lib/security/restrictedIngress/index.js";
import { verifyResolvedLeafTarget } from "@/lib/security/restrictedIngress/endpointKindGuard.js";
import { authorizeRestrictedEndpointRequest } from "@/lib/security/restrictedIngress/authorizeEndpoint.js";
import {
  runWithRestrictedLogContext,
  isInRestrictedLogContext,
  formatSafeErrorForLog,
} from "open-sse/utils/restrictedLogContext.js";
import { FUSION_PANEL_CANCELLED } from "open-sse/utils/abortUtils.js";
import { createUsageCommitter } from "open-sse/utils/usageCommitter.js";
import { saveRequestUsage } from "@/lib/usageDb.js";
import { recordUserText } from "@/lib/auditPayload.js";

/**
 * Handle chat completion request
 * Supports: OpenAI, Claude, Gemini, OpenAI Responses API formats
 * Format detection and translation handled by translator
 */
export async function handleChat(request, clientRawRequest = null, options = null) {
  const restrictedConfig =
    options?.restrictedIngressConfig || getRestrictedIngressConfig(process.env, { dedupeWarnings: true });
  const isRestrictedIngress =
    options?.restrictedIngress ?? matchesRestrictedIngress(request, restrictedConfig);
  const execute = () => handleChatInner(request, clientRawRequest, options, restrictedConfig, isRestrictedIngress);
  return isRestrictedIngress ? runWithRestrictedLogContext(execute) : execute();
}

async function handleChatInner(request, clientRawRequest, options, restrictedConfig, isRestrictedIngress) {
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
      log.warn("CHAT", "Invalid JSON body");
      return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      log.warn("CHAT", "Request body must be a JSON object");
      return errorResponse(HTTP_STATUS.BAD_REQUEST, "Request body must be a JSON object");
    }
  }

  // Build clientRawRequest for logging (if not provided)
  if (!clientRawRequest) {
    const url = new URL(request.url);
    clientRawRequest = {
      endpoint: url.pathname,
      body,
      headers: Object.fromEntries(request.headers.entries())
    };
  }
  if (isRestrictedIngress) {
    clientRawRequest = {
      ...clientRawRequest,
      headers: sanitizeRestrictedClientHeaders(clientRawRequest.headers, { enforce: isEnforceRestricted }),
    };
  }

  // Claude Code marks a 1M-context request as `<model>[1m]`; the marker matches
  // no combo, alias or provider/model pair, so it must not reach resolution.
  // The capability travels in the anthropic-beta header, forwarded as-is.
  const { model: modelStr, contextMarker } = stripModelContextMarker(body.model);
  if (isEnforceRestricted && contextMarker) {
    return restrictedErrorResponse(400, "Context marker [1m] is not allowed on restricted ingress", {
      type: "invalid_request_error",
      code: "context_marker_disallowed",
      allowCors: restrictedConfig.allowCors,
      mode: "enforce",
    });
  }
  if (contextMarker) body.model = modelStr;

  const session = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
  const sessionId = session?.sessionId || null;

  // Request summary is emitted as the unified "▶" line in chatCore (has fmt/thinking/account)

  const settings = await getSettings();
  let apiKey;
  let keyAccess;
  let combosSnapshot = null;

  if (isActiveRestricted && (options?.restrictedIngress === true || isEnforceRestricted)) {
    const pathname = (() => {
      try { return new URL(request.url).pathname; } catch { return "/v1/chat/completions"; }
    })();
    const authResult = await authorizeRestrictedEndpointRequest({
      endpoint: "chat",
      request,
      pathname,
      modelStr,
      settings,
      restrictedConfig,
      isEnforceRestricted,
      log,
      logTag: "CHAT",
    });
    if (authResult.deniedResponse) return authResult.deniedResponse;
    apiKey = authResult.apiKey;
    keyAccess = authResult.keyAccess;
    combosSnapshot = authResult.combosSnapshot;
  } else {
    // Baseline path (non-restricted, MODE=off, or non-v1/chat/completions callers in log)
    const authHeader = request.headers.get("Authorization");
    apiKey = extractApiKey(request);
    if (authHeader && apiKey) {
      const masked = log.maskKey(apiKey);
      log.debug("AUTH", `API Key: ${masked}`);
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
      log.warn("CHAT", "Missing model");
      return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
    }

    keyAccess = await getKeyAccessContext(request);
    const keyAccessDenied = await enforceKeyAccess(keyAccess, modelStr);
    if (keyAccessDenied) return keyAccessDenied;
  }

  const clientSignal = isEnforceRestricted ? (request?.signal || null) : null;
  // Audit requestId (withRequestAudit) doubles as the usage requestId.
  const requestId = options?.requestId || (isEnforceRestricted ? crypto.randomUUID() : null);
  const persistPromises = [];
  const trackPersistPromise = (p) => {
    if (p && typeof p.then === "function") persistPromises.push(p);
  };
  const onPersistError = isEnforceRestricted
    ? (err, entry) => {
        auditRestrictedEvent({
          mode: "enforce",
          action: "usage_persist_error",
          reason: "db_write_failed",
          method: request?.method || "POST",
          pathname: clientRawRequest?.endpoint || "/v1/chat/completions",
          host: getRequestHostForAudit(request, restrictedConfig),
          model: entry?.model || modelStr,
          maskedKey: maskKeyForAudit(entry?.apiKey || apiKey),
          message: formatSafeErrorForLog(err, null, true),
        });
      }
    : null;

  // Per-key in-flight concurrency cap (enforce-only, held across SSE stream + DB persistence)
  let inflightSlot = null;
  if (isEnforceRestricted && restrictedConfig.maxInflightPerKey >= 1) {
    inflightSlot = acquireInflightSlot(apiKey, restrictedConfig.maxInflightPerKey);
    if (!inflightSlot.acquired) {
      auditRestrictedEvent({
        mode: "enforce",
        action: "deny",
        reason: "inflight_limit_exceeded",
        method: request?.method || "POST",
        pathname: clientRawRequest?.endpoint || "/v1/chat/completions",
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

  let rootCommitter = null;
  const waitForPersistence = async () => {
    let seen = 0;
    while (true) {
      if (rootCommitter) {
        await rootCommitter.waitForPersistence();
      }
      if (seen >= persistPromises.length) break;
      const slice = persistPromises.slice(seen);
      seen = persistPromises.length;
      await Promise.allSettled(slice);
    }
  };

  const restrictedCtx = {
    isRestrictedIngress,
    isEnforceRestricted,
    skipRemoteImagePrefetch: isActiveRestricted,
    restrictedConfig,
    combosSnapshot,
    keyAccess,
    clientSignal,
    requestId,
    onPersistError,
    trackPersistPromise,
    usageCommitter: null,
  };

  const runChatExecution = async () => {
    // Bypass naming/warmup requests before combo rotation (disabled on enforce restricted ingress)
    if (!isEnforceRestricted) {
      const userAgent = request?.headers?.get("user-agent") || "";
      const bypassResponse = handleBypassRequest(body, modelStr, userAgent, !!settings.ccFilterNaming);
      if (bypassResponse) return bypassResponse.response || bypassResponse;
    }

    const requiredCapabilities = isEnforceRestricted ? new Set() : detectRequiredCapabilities(body);

    // Check if model is a combo (has multiple models with fallback)
    const comboModels = await getComboModels(modelStr);
    if (comboModels) {
      if (isEnforceRestricted) {
        rootCommitter = createUsageCommitter({
          commitFn: (entry) => saveRequestUsage(entry, { throwOnError: true }),
          requestId,
          onPersistError,
        });
      }

      // Check for combo-specific strategy first, fallback to global
      const comboStrategies = settings.comboStrategies || {};
      const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
      let comboStrategy = comboSpecificStrategy || settings.comboStrategy || "fallback";
      if (isEnforceRestricted && comboStrategy === "smart") {
        comboStrategy = "fallback";
      }
      const augmentedModels = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, settings), comboModels);
      const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));

      if (comboStrategy === "fusion") {
        log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
        return handleFusionChat({
          body,
          models: comboModels,
          handleSingleModel: (b, m, isPanel, panelSignal, panelCommitter) => {
            let cleanRawReq = clientRawRequest;
            if (isPanel && clientRawRequest) {
              const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
              cleanRawReq = { ...clientRawRequest, body: cleanBody };
            }
            const subCtx = {
              ...restrictedCtx,
              clientSignal: panelSignal || clientSignal,
              usageCommitter: panelCommitter || null,
            };
            return handleSingleModelChat(b, m, cleanRawReq, request, apiKey, null, subCtx);
          },
          log,
          comboName: modelStr,
          judgeModel: comboStrategies[modelStr]?.judgeModel,
          tuning: comboStrategies[modelStr]?.fusionTuning,
          clientSignal,
          usageCommitter: rootCommitter,
        });
      }

      const comboStickyLimit = settings.comboStickyRoundRobinLimit;
      const comboCfg = comboStrategies[modelStr] || {};
      log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
      return handleComboChat({
        body,
        models: augmentedModels,
        handleSingleModel: withCapacityAdapterStripping(
          (b, m, candCommitter) =>
            handleSingleModelChat(b, m, clientRawRequest, request, apiKey, null, {
              ...restrictedCtx,
              usageCommitter: candCommitter || null,
            }),
          adapterAdded
        ),
        log,
        comboName: modelStr,
        comboStrategy,
        comboStickyLimit,
        autoSwitch: !isEnforceRestricted,
        sessionId,
        smartPolicy: comboCfg.smartPolicy || "smart",
        sessionSticky: isEnforceRestricted ? false : comboCfg.sessionSticky !== false,
        confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
        resolveSmartChoice: !isEnforceRestricted && comboStrategy === "smart"
          ? (b, m) => resolveSmartChoice({
              body: b,
              models: m,
              routerModel: comboCfg.routerModel,
              log,
            })
          : null,
        clientSignal,
        usageCommitter: rootCommitter,
      });
    }

    // Single model request — may still switch to a capacity-adapter model if the
    // target lacks a capability the request needs (e.g. no vision, request has an image).
    const soloAugmented = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter([modelStr], requiredCapabilities, settings), [modelStr]);
    if (soloAugmented.length > 1) {
      if (isEnforceRestricted) {
        rootCommitter = createUsageCommitter({
          commitFn: (entry) => saveRequestUsage(entry, { throwOnError: true }),
          requestId,
          onPersistError,
        });
      }
      const adapterAdded = soloAugmented.filter((m) => m !== modelStr);
      log.info("CHAT", `Capacity adapter for [${[...requiredCapabilities].join(",")}] on "${modelStr}" → trying ${soloAugmented.join(", ")}`);
      return handleComboChat({
        body,
        models: soloAugmented,
        handleSingleModel: withCapacityAdapterStripping(
          (b, m, candCommitter) =>
            handleSingleModelChat(b, m, clientRawRequest, request, apiKey, null, {
              ...restrictedCtx,
              usageCommitter: candCommitter || null,
            }),
          adapterAdded
        ),
        log,
        comboName: modelStr,
        comboStrategy: getActiveAdapterStrategy(requiredCapabilities, settings),
        autoSwitch: !isEnforceRestricted,
        clientSignal,
        usageCommitter: rootCommitter,
      });
    }

    return handleSingleModelChat(
      body,
      modelStr,
      clientRawRequest,
      request,
      apiKey,
      !isEnforceRestricted && contextMarker ? `${modelStr.slice(modelStr.indexOf("/") + 1)}[${contextMarker}]` : null,
      restrictedCtx
    );
  };

  if (!inflightSlot) {
    return runChatExecution();
  }

  try {
    const response = await runChatExecution();
    return await wrapResponseWithInflightRelease(response, {
      releaseOnce: inflightSlot.releaseOnce,
      waitForPersistence,
    });
  } catch (err) {
    try {
      await waitForPersistence();
    } finally {
      inflightSlot.releaseOnce();
    }
    throw err;
  }
}

/**
 * Handle single model chat request
 */
async function handleSingleModelChat(body, modelStr, clientRawRequest = null, request = null, apiKey = null, requestedModel = null, restrictedCtx = null) {
  const isRestrictedIngress = !!restrictedCtx?.isRestrictedIngress;
  const isEnforceRestricted = !!restrictedCtx?.isEnforceRestricted;
  const skipRemoteImagePrefetch = !!restrictedCtx?.skipRemoteImagePrefetch;

  const modelInfo = await getModelInfo(modelStr);

  // If provider is null, this might be a combo name - check and handle
  if (!modelInfo.provider) {
    const comboModels = await getComboModels(modelStr);
    if (comboModels) {
      const chatSettings = await getSettings();
      // Check for combo-specific strategy first, fallback to global
      const comboStrategies = chatSettings.comboStrategies || {};
      const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
      let comboStrategy = comboSpecificStrategy || chatSettings.comboStrategy || "fallback";
      if (isEnforceRestricted && comboStrategy === "smart") {
        comboStrategy = "fallback";
      }
      const requiredCapabilities = isEnforceRestricted ? new Set() : detectRequiredCapabilities(body);
      // Nested combo (a combo member that is itself a combo): reuse validated keyAccess
      // from outer handleChat when available instead of re-reading 4-source headers.
      const keyAccess = restrictedCtx ? restrictedCtx.keyAccess : await getKeyAccessContext(request);
      const augmentedModels = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, chatSettings), comboModels);
      const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));

      const nestedCommitter = isEnforceRestricted && restrictedCtx?.usageCommitter
        ? restrictedCtx.usageCommitter
        : null;

      if (comboStrategy === "fusion") {
        log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
        return handleFusionChat({
          body,
          models: comboModels,
          handleSingleModel: (b, m, isPanel, panelSignal, panelCommitter) => {
            let cleanRawReq = clientRawRequest;
            if (isPanel && clientRawRequest) {
              const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
              cleanRawReq = { ...clientRawRequest, body: cleanBody };
            }
            const subCtx = {
              ...restrictedCtx,
              clientSignal: panelSignal || restrictedCtx?.clientSignal || null,
              usageCommitter: panelCommitter || null,
            };
            return handleSingleModelChat(b, m, cleanRawReq, request, apiKey, null, subCtx);
          },
          log,
          comboName: modelStr,
          judgeModel: comboStrategies[modelStr]?.judgeModel,
          tuning: comboStrategies[modelStr]?.fusionTuning,
          clientSignal: restrictedCtx?.clientSignal || null,
          usageCommitter: nestedCommitter,
        });
      }

      const comboStickyLimit = chatSettings.comboStickyRoundRobinLimit;
      const comboCfg = comboStrategies[modelStr] || {};
      const nestedSession = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
      const nestedSessionId = nestedSession?.sessionId || null;
      log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
      return handleComboChat({
        body,
        models: augmentedModels,
        handleSingleModel: withCapacityAdapterStripping(
          (b, m, candCommitter) =>
            handleSingleModelChat(b, m, clientRawRequest, request, apiKey, null, {
              ...restrictedCtx,
              usageCommitter: candCommitter || null,
            }),
          adapterAdded
        ),
        log,
        comboName: modelStr,
        comboStrategy,
        comboStickyLimit,
        autoSwitch: !isEnforceRestricted,
        sessionId: nestedSessionId,
        smartPolicy: comboCfg.smartPolicy || "smart",
        sessionSticky: isEnforceRestricted ? false : comboCfg.sessionSticky !== false,
        confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
        resolveSmartChoice: !isEnforceRestricted && comboStrategy === "smart"
          ? (b, m) => resolveSmartChoice({
              body: b,
              models: m,
              routerModel: comboCfg.routerModel,
              log,
            })
          : null,
        clientSignal: restrictedCtx?.clientSignal || null,
        usageCommitter: nestedCommitter,
      });
    }
    log.warn("CHAT", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  const { provider, model } = modelInfo;

  // Defense-in-depth: re-verify resolved leaf target kind right before credential lookup
  if (isEnforceRestricted && restrictedCtx?.restrictedConfig) {
    const leafCheck = await verifyResolvedLeafTarget("chat", provider, model, restrictedCtx.restrictedConfig, {
      combos: restrictedCtx.combosSnapshot,
      targetLabel: modelStr,
    });
    if (!leafCheck.allowed) {
      return restrictedErrorResponse(403, "Model is not allowed on chat endpoint", {
        type: "forbidden",
        code: "endpoint_model_kind_mismatch",
        allowCors: restrictedCtx.restrictedConfig.allowCors,
        mode: "enforce",
      });
    }
  }

  // Routing shown in the unified "▶" line (client model → provider/model)

  // Extract userAgent from request (stripped on enforce restricted ingress)
  const userAgent = isEnforceRestricted ? "" : (request?.headers?.get("user-agent") || "");

  // Try with available accounts (fallback on errors)
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;
  let lastHeaders = null;

  const effectiveSignal = restrictedCtx?.clientSignal || null;

  while (true) {
    if (effectiveSignal?.aborted) {
      return errorResponse(499, "Request aborted");
    }
    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, { requestedModel: requestedModel || model });

    // All accounts unavailable
    if (!credentials || credentials.allRateLimited) {
      const restrictedLog = isRestrictedIngress || isInRestrictedLogContext();
      if (credentials?.allRateLimited) {
        const rawErrorMsg = lastError || credentials.lastError || "Unavailable";
        const status = HTTP_STATUS.SERVICE_UNAVAILABLE;
        const safeMsg = restrictedLog ? formatSafeErrorForLog(rawErrorMsg, status, true) : rawErrorMsg;
        log.warn("CHAT", `[${provider}/${model}] ${safeMsg} (${credentials.retryAfterHuman})`);
        return unavailableResponse(status, restrictedLog ? safeMsg : `[${provider}/${model}] ${safeMsg}`, credentials.retryAfter, credentials.retryAfterHuman, lastHeaders);
      }
      if (excludeConnectionIds.size === 0) {
        log.warn("AUTH", `No active credentials for provider: ${provider}`);
        return errorResponse(HTTP_STATUS.NOT_FOUND, restrictedLog ? "Provider unavailable" : `No active credentials for provider: ${provider}`);
      }
      log.warn("CHAT", "No more accounts available", { provider });
      const finalStatus = lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE;
      const finalMsg = restrictedLog ? formatSafeErrorForLog(lastError, finalStatus, true) : (lastError || "All accounts unavailable");
      return errorResponse(finalStatus, finalMsg, lastHeaders);
    }

    // Account selection shown in the unified "▶" line (acc:...)
    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

    // Ensure real project ID is available for providers that need it (P0 fix: cold miss)
    if ((provider === "antigravity" || provider === "gemini-cli") && !refreshedCredentials.projectId) {
      const pid = await getProjectIdForConnection(credentials.connectionId, refreshedCredentials.accessToken, provider);
      if (pid) {
        refreshedCredentials.projectId = pid;
        // Persist to DB in background so subsequent requests have it immediately
        updateProviderCredentials(credentials.connectionId, { projectId: pid }).catch(() => { });
      }
    }

    // Use shared chatCore
    const chatSettings = await getSettings();
    const providerThinking = isEnforceRestricted ? null : ((chatSettings.providerThinking || {})[provider] || null);
    const result = await handleChatCore({
      body: { ...body, model: `${provider}/${model}` },
      modelInfo: { provider, model },
      credentials: refreshedCredentials,
      log,
      clientRawRequest,
      connectionId: credentials.connectionId,
      userAgent,
      apiKey,
      isRestrictedIngress,
      isEnforceRestricted,
      skipRemoteImagePrefetch,
      clientSignal: effectiveSignal,
      usageCommitter: restrictedCtx?.usageCommitter || null,
      requestId: restrictedCtx?.requestId || null,
      onPersistError: restrictedCtx?.onPersistError || null,
      trackPersistPromise: restrictedCtx?.trackPersistPromise || null,
      ccFilterNaming: !!chatSettings.ccFilterNaming,
      rtkEnabled: !!chatSettings.rtkEnabled,
      headroomEnabled: !!chatSettings.headroomEnabled,
      headroomUrl: chatSettings.headroomUrl || DEFAULT_HEADROOM_URL,
      headroomCompressUserMessages: !!chatSettings.headroomCompressUserMessages,
      headroomTimeoutMs: chatSettings.headroomTimeoutMs,
      cavemanEnabled: !!chatSettings.cavemanEnabled,
      cavemanLevel: chatSettings.cavemanLevel || "full",
      ponytailEnabled: !!chatSettings.ponytailEnabled,
      ponytailLevel: chatSettings.ponytailLevel || "full",
      customPromptEnabled: !!chatSettings.customPromptEnabled,
      customPrompt: chatSettings.customPrompt || "",
      reaAllowEnabled: !!chatSettings.reaAllowEnabled,
      pxpipeEnabled: !!chatSettings.pxpipeEnabled,
      pxpipeMinChars: chatSettings.pxpipeMinChars,
      pxpipeTimeoutMs: chatSettings.pxpipeTimeoutMs,
      // Lazily warms the in-process module on first use; null when not installed (fail-open)
      pxpipeTransform: chatSettings.pxpipeEnabled ? await getPxpipeTransform() : null,
      onPxpipeEvent: appendPxpipeEvent,
      providerThinking,
      // Per-provider user overrides (custom headers / connect timeout) from settings
      providerOverrides: (chatSettings.providerOverrides || {})[provider] || null,
      // Force OpenAI source format on enforce restricted ingress
      sourceFormatOverride: isEnforceRestricted
        ? FORMATS.OPENAI
        : (request?.url ? detectFormatByEndpoint(new URL(request.url).pathname, body) : null),
      onCredentialsRefreshed: async (newCreds) => {
        await updateProviderCredentials(credentials.connectionId, {
          ...newCreds,
          existingProviderSpecificData: credentials.providerSpecificData,
          testStatus: "active"
        });
      },
      onRequestSuccess: async () => {
        await clearAccountError(credentials.connectionId, credentials, model);
        // "Consecutive" strikes: a success clears the breaker for this pair.
        clearAntigravityStrikes(credentials.connectionId, model);
      }
    });

    if (result.success) return result.response;

    // Never mark accounts unavailable or rotate accounts when client disconnected or fusion panel cancelled
    if (result.status === 499 || effectiveSignal?.aborted || effectiveSignal?.reason === FUSION_PANEL_CANCELLED) {
      return result.response || errorResponse(499, "Request aborted");
    }

    // A request-scoped Claude failure (model-level 429, entitlement refusal,
    // transport error) belongs to this request. Rotating accounts or cooling
    // the credential down would evict a healthy connection.
    const claudeError = provider === "claude"
      ? classifyClaudeError(result.status, result.error, result.response?.headers)
      : null;
    if (claudeError?.requestScoped) return result.response;

    // Antigravity 409/429: refresh live quota to get exact resetAt before locking
    let quotaResetMs = null;
    let resetsAtMs = result.resetsAtMs || claudeError?.resetsAtMs;
    if (provider === "antigravity" && (result.status === 409 || result.status === 429)) {
      quotaResetMs = await handleAntigravityQuotaError(
        credentials.connectionId, result.status, model,
        refreshedCredentials.accessToken, credentials.providerSpecificData
      );
      if (quotaResetMs) resetsAtMs = quotaResetMs;
    }

    // Account-wide quota locks every model, except Codex review models (separate review quota).
    const lockAll = result.lockAll === true
      && !(resolveProviderId(provider) === "codex" && isCodexReviewModel(model));

    // Exhausted Antigravity model is blocked only in RAM cache until upstream resetAt.
    // Do not persist a modelLock_* for this path.
    const shouldFallback = provider === "antigravity" && quotaResetMs
      ? true
      : (await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model, resetsAtMs, lockAll)).shouldFallback;

    if (shouldFallback) {
      const restrictedLog = isRestrictedIngress || isInRestrictedLogContext();
      log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} UNAVAILABLE (${result.status}) → NEXT ACCOUNT`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = restrictedLog ? formatSafeErrorForLog(result.error, result.status, true) : result.error;
      lastStatus = result.status;
      lastHeaders = upstreamResponseHeaders(result.response?.headers);
      continue;
    }

    return result.response;
  }
}
