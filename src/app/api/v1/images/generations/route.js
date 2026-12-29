import { handleImageGeneration } from "@/sse/handlers/imageGeneration.js";
import { withRequestAudit } from "@/lib/requestAudit.js";

export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

/** POST /v1/images/generations - OpenAI-compatible image generation endpoint */
export async function POST(request) {
  return withRequestAudit(request, (requestId) => handleImageGeneration(request, requestId));
}
