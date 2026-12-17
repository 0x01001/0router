import { handleEmbeddings } from "@/sse/handlers/embeddings.js";
import {
  handleRestrictedOptions,
  withRestrictedIngressRoute,
} from "@/lib/security/restrictedIngress/routeGuard.js";
import { validateRestrictedEmbeddingsPayload } from "@/lib/security/restrictedIngress/payloadValidator.js";

/**
 * Handle CORS preflight
 */
export async function OPTIONS(request) {
  return handleRestrictedOptions(request, "POST, OPTIONS");
}

/**
 * POST /v1/embeddings - OpenAI-compatible embeddings endpoint
 */
export async function POST(request) {
  return withRestrictedIngressRoute({
    request,
    defaultPathname: "/v1/embeddings",
    validatePayload: (body, config, ctx) => validateRestrictedEmbeddingsPayload(body, config, ctx),
    runBaseline: () => handleEmbeddings(request),
    runRestricted: (restrictedOptions) => handleEmbeddings(request, restrictedOptions),
  });
}
