// Per-account cache of chatgpt.com/backend-api/codex/models — the catalog of Responses
// models a ChatGPT account may use through Codex. Models outside it 400 with
// "model is not supported when using Codex with a ChatGPT account".
// Fail-open: any fetch/parse error yields null so callers fall back to their default.
import { PROVIDERS } from "../config/providers.js";
import { ensureCodexCliVersion } from "./codexCliVersion.js";

const CODEX_MODELS_URL = PROVIDERS.codex.baseUrl.replace(/\/responses$/, "/models");
const CODEX_ORIGINATOR = "codex_cli_rs";
const CACHE_TTL_MS = 30 * 60 * 1000;
const FAILURE_RETRY_MS = 2 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5000;
const DEFAULT_CACHE_KEY = "default";

// key -> { models: Array|null, expiresAt }
const cache = new Map();
const inflight = new Map();

function normalizeModels(data) {
  const list = Array.isArray(data?.models) ? data.models : [];
  return list
    .filter((m) => typeof m?.slug === "string" && m.slug)
    .map((m) => ({
      slug: m.slug,
      visibility: m.visibility || null,
      priority: Number.isFinite(m.priority) ? m.priority : Number.MAX_SAFE_INTEGER,
    }))
    .sort((a, b) => a.priority - b.priority);
}

async function fetchCatalog(accessToken, accountId) {
  try {
    const version = await ensureCodexCliVersion();
    const res = await fetch(`${CODEX_MODELS_URL}?client_version=${encodeURIComponent(version)}`, {
      method: "GET",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${accessToken}`,
        "chatgpt-account-id": accountId || "",
        originator: CODEX_ORIGINATOR,
        "user-agent": `${CODEX_ORIGINATOR}/${version}`,
        version,
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const models = normalizeModels(await res.json());
    return models.length ? models : null;
  } catch {
    return null;
  }
}

/**
 * Codex model catalog for one ChatGPT account, sorted by backend priority.
 * Returns [{ slug, visibility, priority }] or null when unavailable. Never throws.
 */
export async function getCodexModelCatalog({ accessToken, accountId } = {}) {
  if (!accessToken) return null;
  const key = accountId || DEFAULT_CACHE_KEY;
  const hit = cache.get(key);
  if (hit && Date.now() < hit.expiresAt) return hit.models;
  if (!inflight.has(key)) {
    inflight.set(key, fetchCatalog(accessToken, accountId)
      .then((models) => {
        cache.set(key, { models, expiresAt: Date.now() + (models ? CACHE_TTL_MS : FAILURE_RETRY_MS) });
        return models;
      })
      .finally(() => inflight.delete(key)));
  }
  return inflight.get(key);
}

// Test hook
export function _resetCodexModelCatalogCache() {
  cache.clear();
  inflight.clear();
}
