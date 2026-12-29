import { handleVideoCreate } from "@/sse/handlers/videoGeneration.js";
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

/** POST /v1/videos/generations - async video generation (xAI Grok Imagine) */
export async function POST(request) {
  return withRequestAudit(request, () => handleVideoCreate(request, "generations"));
}
