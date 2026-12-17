import { getModelInfo } from "@/sse/services/model.js";
import { getCombos } from "@/lib/db/repos/combosRepo.js";
import { getCustomModels } from "@/lib/db/repos/aliasRepo.js";
import { getSettings } from "@/lib/localDb";
import { PROVIDER_MODELS, PROVIDER_ID_TO_ALIAS, getModelKind } from "@/shared/constants/models.js";
import { resolveProviderId } from "@/shared/constants/providers.js";
import { getEmbeddingAdapter } from "open-sse/handlers/embeddingProviders/index.js";
import { parseCodexFastModel, CODEX_REVIEW_SUFFIX } from "open-sse/providers/models/helpers.js";
import { normalizeModelId } from "open-sse/providers/models/schema.js";
import { createSyntheticKeyAccessContext, getAllowSets } from "@/sse/services/keyAccess.js";

const ALLOWED_CHAT_COMBO_KINDS = new Set([null, undefined, "", "llm", "chat"]);
// Legacy and dashboard-created combos default `kind` to null; allowing null/empty here
// still enforces strict recursive member verification (`verifyRecursive`) on every member,
// while explicitly non-embedding kinds (e.g. "llm", "chat", "image", "tts") are denied up front.
const ALLOWED_EMBEDDING_COMBO_KINDS = new Set([null, undefined, "", "embedding"]);
const CODEX_EFFORT_SUFFIXES = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const DOT_VERSION_PROVIDERS = new Set(["kr", "kiro"]);

function collectRegistryKindsForId(regKeys, targetIdLower) {
  const found = new Set();
  for (const regKey of regKeys) {
    const list = PROVIDER_MODELS[regKey];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (entry && String(entry.id || "").toLowerCase() === targetIdLower) {
        const k = getModelKind(entry, "llm");
        if (k) found.add(String(k).toLowerCase());
      }
    }
  }
  return found;
}

/**
 * Derive suffix-stripped candidate base model IDs matching open-sse runtime resolution:
 *   - Trailing thinking-level parenthetical suffix: e.g. `claude-opus-5-5(medium)` -> `claude-opus-5-5`
 *   - Codex fast / effort / review suffixes: `-fast`, `-<effort>-fast`, `-<effort>`, `-review`
 *   - Kiro dash/dot version normalization: `claude-sonnet-4-5` -> `claude-sonnet-4.5`
 * Callers MUST only inherit `"llm"` when the base model is strictly singleton `"llm"`.
 */
function deriveLlmSuffixBaseCandidates(modelIdLower, pCanonical, alias) {
  const candidates = new Set();
  const baseNoParen = modelIdLower.replace(/\([^()]+\)\s*$/, "").trim();
  if (baseNoParen && baseNoParen !== modelIdLower) {
    candidates.add(baseNoParen);
  }

  const isCodex = pCanonical === "codex" || alias === "cx";
  if (isCodex && baseNoParen) {
    let cur = baseNoParen;
    const fast = parseCodexFastModel(cur);
    if (fast?.model && fast.model !== cur) {
      candidates.add(fast.model);
      cur = fast.model;
    } else {
      for (const lvl of CODEX_EFFORT_SUFFIXES) {
        if (cur.endsWith(`-${lvl}`)) {
          const stripped = cur.slice(0, -(lvl.length + 1));
          if (stripped) {
            candidates.add(stripped);
            cur = stripped;
          }
          break;
        }
      }
    }
    if (cur.endsWith(CODEX_REVIEW_SUFFIX)) {
      const reviewBase = cur.slice(0, -CODEX_REVIEW_SUFFIX.length);
      if (reviewBase) candidates.add(reviewBase);
    }
  }

  if (DOT_VERSION_PROVIDERS.has(alias) || DOT_VERSION_PROVIDERS.has(pCanonical)) {
    const norm = normalizeModelId(baseNoParen);
    if (norm && norm !== baseNoParen) candidates.add(norm);
  }

  candidates.delete(modelIdLower);
  return [...candidates];
}

/**
 * Collects all service kinds declared for a resolved (provider, model) pair across
 * all 3 real sources in 0router:
 *   1. Provider node prefix / dedicated provider id
 *   2. Authoritative built-in registry (PROVIDER_MODELS), including suffix-aware LLM variants
 *   3. Custom models DB (aliasRepo.getCustomModels) — consulted when the model is not
 *      declared in the built-in registry so stale/colliding customModels rows cannot
 *      pollute authoritative built-in model kinds (e.g. nvidia/nemotron-3-embed-1b).
 */
export async function resolveModelServiceKinds(provider, model, customModelsCache = null) {
  const kinds = new Set();
  if (!provider || !model) return kinds;

  const p = String(provider);
  const mIdLower = String(model).toLowerCase();
  const pCanonical = resolveProviderId(p);
  const alias = PROVIDER_ID_TO_ALIAS[pCanonical] || PROVIDER_ID_TO_ALIAS[p] || p;

  // 1. Provider node prefix / dedicated provider
  if (p.startsWith("custom-embedding-") || p === "selfhosted-embedding") {
    kinds.add("embedding");
  }
  if (p.startsWith("anthropic-compatible-")) {
    kinds.add("llm");
  }

  // 2. Authoritative built-in registry (exact match first, then LLM-only suffix fallback)
  const regKeys = new Set([alias, p, pCanonical]);
  const exactRegistryKinds = collectRegistryKindsForId(regKeys, mIdLower);
  if (exactRegistryKinds.size > 0) {
    for (const k of exactRegistryKinds) kinds.add(k);
    return kinds;
  }

  const suffixCandidates = deriveLlmSuffixBaseCandidates(mIdLower, pCanonical, alias);
  for (const cand of suffixCandidates) {
    const candKinds = collectRegistryKindsForId(regKeys, cand);
    if (candKinds.size === 1 && candKinds.has("llm")) {
      kinds.add("llm");
      return kinds;
    }
  }

  // 3. Custom models DB (keyed by `${providerAlias}|${id}|${type}`)
  const customModels = Array.isArray(customModelsCache) ? customModelsCache : await getCustomModels();
  const matchingCustomForId = (targetIdLower) => {
    const found = new Set();
    for (const cm of customModels || []) {
      if (!cm || String(cm.id || "").toLowerCase() !== targetIdLower) continue;
      const cmAlias = cm.providerAlias || "";
      const cmCanonical = resolveProviderId(cmAlias);
      const cmNormalized = PROVIDER_ID_TO_ALIAS[cmCanonical] || PROVIDER_ID_TO_ALIAS[cmAlias] || cmAlias;
      if (
        cmAlias === p ||
        cmAlias === pCanonical ||
        cmAlias === alias ||
        cmCanonical === pCanonical ||
        cmNormalized === alias
      ) {
        const k = cm.type || cm.kind || "llm";
        if (k) found.add(String(k).toLowerCase());
      }
    }
    return found;
  };

  const exactCustomKinds = matchingCustomForId(mIdLower);
  if (exactCustomKinds.size > 0) {
    for (const k of exactCustomKinds) kinds.add(k);
    return kinds;
  }

  // Parenthetical thinking-level suffix on custom singleton-LLM models (e.g. `custom-model(high)`)
  const baseNoParen = mIdLower.replace(/\([^()]+\)\s*$/, "").trim();
  if (baseNoParen && baseNoParen !== mIdLower) {
    const baseCustomKinds = matchingCustomForId(baseNoParen);
    if (baseCustomKinds.size === 1 && baseCustomKinds.has("llm")) {
      kinds.add("llm");
    }
  }

  return kinds;
}

async function getExplicitEndpointModelSet(endpoint, config, combosList) {
  const list = endpoint === "embeddings"
    ? (config?.allowedEmbeddingModels || [])
    : (config?.allowedChatModels || []);
  if (!Array.isArray(list) || list.length === 0) return new Set();
  const ctx = createSyntheticKeyAccessContext(list, `restricted-ingress-${endpoint}-explicit`);
  const sets = await getAllowSets(ctx, combosList);
  // IMPORTANT: ONLY sets.models (explicit provider/model entries), NEVER sets.combos!
  // Naming an outer combo does NOT grant Step A exception to mis-typed/multi-kind members.
  return sets.models;
}

export async function verifyResolvedLeafTarget(
  endpoint,
  provider,
  model,
  config,
  { combos = null, customModels = null, explicitModelSet = null, targetLabel = "" } = {}
) {
  if (!provider || !model) {
    return {
      allowed: false,
      reason: "endpoint_model_kind_mismatch",
      detail: `Unresolved target "${targetLabel || `${provider}/${model}`}"`,
    };
  }

  const label = targetLabel || `${provider}/${model}`;
  const canonical = `${provider}/${model}`.toLowerCase();
  const kinds = await resolveModelServiceKinds(provider, model, customModels);
  const explicitSet = explicitModelSet || await getExplicitEndpointModelSet(endpoint, config, combos);

  // Step A: Explicit target provider/model exception
  if (explicitSet.has(canonical)) {
    if (endpoint === "embeddings") {
      if (getEmbeddingAdapter(provider)) {
        return { allowed: true };
      }
    } else if (endpoint === "chat") {
      // Permit Step A override only for unknown/passthrough models (kinds.size === 0)
      // or multi-kind models that explicitly support llm/chat; reject any known non-chat-only
      // kind (embedding, tts, image, stt, video, search, fetch, systemone, etc.).
      const isKnownNonChatOnly = kinds.size > 0 && !kinds.has("llm") && !kinds.has("chat");
      if (!isKnownNonChatOnly) {
        return { allowed: true };
      }
    }
  }

  // Step B: Automatic fail-closed singleton kind verification
  if (endpoint === "embeddings") {
    if (getEmbeddingAdapter(provider) && kinds.size === 1 && kinds.has("embedding")) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: "endpoint_model_kind_mismatch",
      detail: `Target "${label}" (${provider}/${model}, kinds=[${[...kinds].join(",")}]) is not allowed for embeddings`,
    };
  }

  if (endpoint === "chat") {
    if (kinds.size === 1 && kinds.has("llm")) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: "endpoint_model_kind_mismatch",
      detail: `Target "${label}" (${provider}/${model}, kinds=[${[...kinds].join(",")}]) is not allowed for chat`,
    };
  }

  return {
    allowed: false,
    reason: "endpoint_model_kind_mismatch",
    detail: `Unsupported endpoint "${endpoint}"`,
  };
}

/**
 * Recursively verifies that `requestedModel` (single model, alias, combo, nested combo,
 * fusion panel + judgeModel) resolves strictly to targets matching `endpoint` ("chat" | "embeddings").
 */
export async function assertEndpointTargetsAllowed(
  endpoint,
  requestedModel,
  config,
  { combos = null, customModels = null, settings = null } = {}
) {
  if (typeof requestedModel !== "string" || !requestedModel.trim()) {
    return { allowed: false, reason: "endpoint_model_kind_mismatch", detail: "Missing model" };
  }

  const combosList = Array.isArray(combos) ? combos : await getCombos();
  const customModelsList = Array.isArray(customModels) ? customModels : await getCustomModels();
  const appSettings = settings || await getSettings();

  const comboByName = new Map();
  for (const c of combosList || []) {
    if (c?.name) comboByName.set(c.name, c);
  }

  const explicitModelSet = await getExplicitEndpointModelSet(endpoint, config, combosList);
  const visitedCombos = new Set();

  async function verifyRecursive(targetStr) {
    if (typeof targetStr !== "string" || !targetStr.trim()) {
      return { allowed: false, reason: "endpoint_model_kind_mismatch", detail: "Empty combo member" };
    }

    // Exact match combo lookup (matches combosRepo.getComboByName / getModelInfo)
    if (!targetStr.includes("/") && comboByName.has(targetStr)) {
      const combo = comboByName.get(targetStr);
      const visitKey = combo.name.toLowerCase();
      if (visitedCombos.has(visitKey)) {
        return { allowed: true };
      }
      visitedCombos.add(visitKey);

      // Verify combo.kind compatibility
      const comboKind = combo.kind ? String(combo.kind).toLowerCase() : null;
      if (endpoint === "embeddings") {
        if (!ALLOWED_EMBEDDING_COMBO_KINDS.has(comboKind)) {
          return {
            allowed: false,
            reason: "endpoint_model_kind_mismatch",
            detail: `Combo "${combo.name}" has kind "${combo.kind}" (not allowed for embeddings)`,
          };
        }
      } else if (endpoint === "chat") {
        if (!ALLOWED_CHAT_COMBO_KINDS.has(comboKind)) {
          return {
            allowed: false,
            reason: "endpoint_model_kind_mismatch",
            detail: `Combo "${combo.name}" has kind "${combo.kind}" (not allowed for chat)`,
          };
        }
      }

      if (!Array.isArray(combo.models) || combo.models.length === 0) {
        return {
          allowed: false,
          reason: "endpoint_model_kind_mismatch",
          detail: `Combo "${combo.name}" has no models`,
        };
      }

      // Recursively inspect every combo member (covers nested combos & fusion panel)
      for (const member of combo.models) {
        const res = await verifyRecursive(member);
        if (!res.allowed) return res;
      }

      // For chat fusion combos, also verify judgeModel if configured
      if (endpoint === "chat") {
        const comboStrategies = appSettings?.comboStrategies || {};
        const comboCfg = comboStrategies[combo.name];
        const strategy = comboCfg?.fallbackStrategy || appSettings?.comboStrategy || "fallback";
        if (strategy === "fusion" && typeof comboCfg?.judgeModel === "string" && comboCfg.judgeModel.trim()) {
          const judgeRes = await verifyRecursive(comboCfg.judgeModel.trim());
          if (!judgeRes.allowed) return judgeRes;
        }
      }

      return { allowed: true };
    }

    // Leaf model or alias resolved via getModelInfo (exact same resolver as routing)
    const info = await getModelInfo(targetStr);
    if (!info || !info.provider || !info.model) {
      return {
        allowed: false,
        reason: "endpoint_model_kind_mismatch",
        detail: `Target "${targetStr}" could not be resolved to a valid provider/model`,
      };
    }

    return await verifyResolvedLeafTarget(endpoint, info.provider, info.model, config, {
      combos: combosList,
      customModels: customModelsList,
      explicitModelSet,
      targetLabel: targetStr,
    });
  }

  return await verifyRecursive(requestedModel);
}
