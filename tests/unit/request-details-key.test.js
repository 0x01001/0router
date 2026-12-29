// Every request detail the chat core saves must carry the caller's key, or the filter cannot mask it.
import { beforeEach, describe, expect, it, vi } from "vitest";
import "../translator/registerAll.js";

const executeMock = vi.hoisted(() => vi.fn());
vi.mock("../../open-sse/executors/index.js", () => ({ getExecutor: () => ({ noAuth: true, execute: executeMock }) }));
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
const { buildOnStreamComplete } = await import("../../open-sse/handlers/chatCore/streamingHandler.js");
const { saveRequestDetail } = await import("@/lib/usageDb.js");

const KEY = "gateway-key";
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const sse = (...events) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n",
  { headers: { "content-type": "text/event-stream" } });
const chat = (choice) => ({ id: "c", object: "chat.completion", choices: [{ index: 0, finish_reason: "stop", ...choice }] });

async function run(provider, stream, response) {
  executeMock.mockImplementation(async () => {
    if (response instanceof Error) throw response;
    return { response, url: "https://upstream.test/v1", headers: {}, transformedBody: null };
  });
  const body = { model: "m", stream, messages: [{ role: "user", content: "hi" }] };
  const result = await handleChatCore({
    body, modelInfo: { provider, model: "m" }, credentials: { apiKey: "provider-key", providerSpecificData: {} },
    connectionId: "conn", apiKey: KEY, log: { debug() {}, info() {}, warn() {} },
    clientRawRequest: { endpoint: "/v1/chat/completions", body, headers: { accept: stream ? "text/event-stream" : "application/json" } },
  });
  await result.response?.text();
}

describe("request details carry the caller's key", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ["the upstream call throws", "deepseek", false, () => new Error("boom")],
    ["the upstream answers with an error", "deepseek", false, () => json({ error: { message: "bad" } }, 400)],
    ["the answer is JSON", "deepseek", false, () => json(chat({ message: { role: "assistant", content: "ok" } }))],
    ["the answer is a stream", "deepseek", true, () => sse(chat({ delta: { content: "ok" } }))],
    ["chat SSE is turned into JSON", "openai", false, () => sse(chat({ delta: { content: "ok" } }))],
    ["Responses SSE is turned into JSON", "codex", false, () => sse({ type: "response.completed", response: { id: "r", output: [], usage: { input_tokens: 1, output_tokens: 1 } } })],
  ])("when %s", async (_, provider, stream, response) => {
    await run(provider, stream, response());
    expect(saveRequestDetail).toHaveBeenCalled();
    for (const [detail, key] of saveRequestDetail.mock.calls) {
      expect(key).toBe(KEY);
      expect(JSON.stringify(detail)).not.toContain(KEY);
    }
  });

  it("when a stream completes", () => {
    const { onStreamComplete } = buildOnStreamComplete({ provider: "openai", model: "m", apiKey: KEY, requestStartTime: Date.now(), body: { messages: [] }, stream: true });
    onStreamComplete({ content: "ok" }, { prompt_tokens: 1, completion_tokens: 1 }, Date.now());
    expect(saveRequestDetail).toHaveBeenCalledExactlyOnceWith(expect.any(Object), KEY);
  });
});
