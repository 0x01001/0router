import { handleChat } from "@/sse/handlers/chat.js";
import { initTranslators } from "open-sse/translator/index.js";
import {
  handleRestrictedOptions,
  withRestrictedIngressRoute,
} from "@/lib/security/restrictedIngress/routeGuard.js";
import { validateRestrictedChatPayload } from "@/lib/security/restrictedIngress/payloadValidator.js";

let initialized = false;

/**
 * Initialize translators once
 */
async function ensureInitialized() {
  if (!initialized) {
    await initTranslators();
    initialized = true;
  }
}

/**
 * Handle CORS preflight
 */
export async function OPTIONS(request) {
  return handleRestrictedOptions(request, "GET, POST, OPTIONS");
}

export async function POST(request) {
  await ensureInitialized();

  return withRestrictedIngressRoute({
    request,
    defaultPathname: "/v1/chat/completions",
    validatePayload: (body) => validateRestrictedChatPayload(body),
    runBaseline: () => handleChat(request),
    runRestricted: (restrictedOptions) => handleChat(request, null, restrictedOptions),
  });
}
