// What the request history keeps: the text the user typed, and whether the call worked or why it failed.

// Blocks coding clients add to a user message by themselves.
const CLIENT_TAGS = ["system-reminder", "local-command-caveat", "local-command-stdout", "environment_context", "environment_details", "user_instructions"];
// Errors end a stream, so the end of a response is enough to find one.
const TAIL_BYTES = 64 * 1024;

// indexOf, not a lazy regex: that is quadratic on many unclosed tags.
function withoutTag(text, tag) {
  const close = `</${tag}>`;
  let out = "";
  let from = 0;
  for (let start; (start = text.indexOf(`<${tag}>`, from)) >= 0;) {
    const end = text.indexOf(close, start);
    if (end < 0) break;
    out += text.slice(from, start);
    from = end + close.length;
  }
  return out + text.slice(from);
}

const typed = (text) => CLIENT_TAGS.reduce(withoutTag, text).trim();

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((p) => typeof p?.text === "string" && (!p.type || p.type === "text" || p.type === "input_text")).map((p) => p.text).join("\n");
}

/**
 * The newest text the user typed in a request body of any supported format, or null. System prompts, tools,
 * tool results, media and earlier turns (already in the records of their own requests) are left out.
 */
export function userText(body) {
  // Only for the log: whatever a body looks like, reading it must not fail the request.
  try { return newestText(body); } catch { return null; }
}

function newestText(body) {
  const input = [body?.messages, body?.input, body?.contents, body?.prompt, body?.query, body?.state, body?.url].find((v) => v?.length);
  if (typeof input === "string") return typed(input) || null;
  if (!Array.isArray(input)) return null;
  if (input.every((v) => typeof v === "string")) return typed(input.join("\n")) || null;
  for (let i = input.length - 1; i >= 0; i--) {
    if ((input[i]?.role ?? "user") !== "user") continue;
    const text = typed(contentText(input[i]?.content ?? input[i]?.parts));
    if (text) return text;
  }
  return null;
}

const texts = new WeakMap();

/** Handlers call this with the body they parsed, before they change it. */
export const recordUserText = (request, body) => { texts.set(request, userText(body)); };
export const recordedUserText = (request) => texts.get(request) ?? null;

export const callResult = (status, error) => (status === "success" ? { result: "success" } : { result: "fail", error });

const parse = (json) => { try { return JSON.parse(json); } catch { return null; } };

function errorMessage(event) {
  const error = event?.error || event?.response?.error || (event?.type === "error" && event);
  if (!error) return null;
  return typeof error === "string" ? error : String(error.message || JSON.stringify(error));
}

// This event repeats the whole request setup after the error, so it can be longer than the end that is kept.
// Text inside a reply never matches: its quotes are escaped.
const FAILED_EVENT = '"type":"response.failed"';

/** Watches a response body go by and holds only its end. */
export function createErrorReader() {
  const chunks = [];
  let size = 0;
  let cut = false;
  let failedEvent = null;
  return {
    push(chunk) {
      if (!ArrayBuffer.isView(chunk)) return;
      const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      const at = bytes.indexOf(FAILED_EVENT);
      if (at >= 0) failedEvent = bytes.toString("utf8", at, at + 8192);
      // A copy: a view would keep the whole network buffer behind it alive.
      chunks.push(Buffer.from(bytes.subarray(-TAIL_BYTES)));
      size += chunks.at(-1).length;
      cut ||= bytes.length > TAIL_BYTES;
      while (size - chunks[0].length >= TAIL_BYTES) {
        size -= chunks.shift().length;
        cut = true;
      }
    },
    /** The error the body reports, also inside a stream that began with HTTP 200, or null. */
    error(failed) {
      let text = Buffer.concat(chunks).toString("utf8");
      // The first line lost its beginning: it no longer parses and could show the end of a credential.
      if (cut) text = text.slice(text.indexOf("\n") + 1 || text.length);
      if (text.includes('"error"')) {
        for (const json of [text, ...text.split("\n")]) {
          const message = errorMessage(parse(json.replace(/^data: ?/, "")));
          if (message) return message;
        }
      }
      const named = /^event: ?error\r?\ndata: ?(.*)$/m.exec(text);
      if (named) return String(parse(named[1])?.message || named[1]);
      if (failedEvent) return parse(/"message"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(failedEvent)?.[1]) || "response.failed";
      return failed ? text.trim() || null : null;
    },
  };
}
