import coreMod from "../../../../restricted-ingress-core.cjs";

const core = coreMod.default || coreMod;

const FORBIDDEN_OWN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const ALLOWED_CHAT_KEYS = new Set([
  "model",
  "messages",
  "stream",
  "stream_options",
  "temperature",
  "top_p",
  "max_tokens",
  "max_completion_tokens",
  "stop",
  "presence_penalty",
  "frequency_penalty",
  "seed",
  "user",
  "response_format",
  "n",
]);

const ALLOWED_CHAT_ROLES = new Set(["system", "developer", "user", "assistant"]);

const ALLOWED_EMBED_KEYS = new Set([
  "model",
  "input",
  "encoding_format",
  "dimensions",
  "input_type",
  "user",
]);

const MEDIA_MIME_PREFIXES = [
  "image/",
  "audio/",
  "video/",
  "application/pdf",
  "application/octet-stream",
];

const LARGE_DATA_URI_MIN_LEN = 256;
const MAX_MIME_TYPE_LEN = 128;
const MAX_MODEL_LEN = 256;
const MAX_TOKEN_LIMIT = 1048576;
const MAX_EMBED_DIMENSIONS = 8192;

/**
 * Plain-object check rejecting null, arrays, non-standard prototypes, and
 * prototype-pollution own keys (__proto__, constructor, prototype).
 */
export function isPlainObject(v) {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const k of Object.getOwnPropertyNames(v)) {
    if (FORBIDDEN_OWN_KEYS.has(k)) return false;
  }
  return true;
}

function isMediaMime(mimeLower) {
  if (!mimeLower || /\s/.test(mimeLower)) return false;
  for (const prefix of MEDIA_MIME_PREFIXES) {
    if (prefix.endsWith("/")) {
      if (mimeLower.startsWith(prefix) && mimeLower.length > prefix.length) return true;
    } else if (mimeLower === prefix) {
      return true;
    }
  }
  return false;
}

/**
 * Strict linear O(n) scanner for embedded media data URIs (>= 256 payload chars).
 * - Matches data:(image/*|audio/*|video/*|application/pdf|application/octet-stream)
 *   with arbitrary-length MIME parameters followed by ;base64, (allowing optional
 *   whitespace before base64 or immediately after the comma).
 * - Rejects base64 payloads whose contiguous non-ASCII-space token (ignoring \r\n
 *   for 60-col line wrapping) has length >= 256.
 * - Also rejects non-base64 data:image/svg+xml,<payload> for both URL-encoded blobs
 *   and inline `<svg ...>...</svg>` / `<?xml ...>` markup with >= 256 non-whitespace chars.
 * - Uses monotonic comma / `</svg>` cursors and nested `data:` skipping to guarantee
 *   strict O(n) worst-case runtime (zero ReDoS/quadratic DoS) and zero false positives on prose.
 */
export function containsLargeMediaDataUri(text) {
  if (typeof text !== "string" || text.length < LARGE_DATA_URI_MIN_LEN) return false;
  // ASCII-only lowercase keeps lower.length === text.length (full toLowerCase maps İ -> "i̇",
  // shifting every index used on `text` below); all matched tokens are ASCII anyway.
  const lower = text.replace(/[A-Z]+/g, (s) => s.toLowerCase());
  const len = text.length;
  let pos = 0;
  let nextComma = -1;
  let nextSvgClose = -2;

  while (pos < len) {
    const idx = lower.indexOf("data:", pos);
    if (idx === -1) return false;

    const headerStart = idx + 5;
    if (nextComma < headerStart) {
      nextComma = lower.indexOf(",", headerStart);
      if (nextComma === -1) return false;
    }
    const commaIdx = nextComma;

    // Jump straight to any nested "data:" before the comma (closes prefix smuggling
    // like "data: see data:image/png;base64,..." while keeping linear scan complexity).
    const nestedData = lower.indexOf("data:", headerStart);
    if (nestedData !== -1 && nestedData < commaIdx) {
      pos = nestedData;
      continue;
    }

    // Extract MIME type up to first ';' or ',' (bounded to MAX_MIME_TYPE_LEN chars)
    const mimeScanEnd = Math.min(commaIdx, headerStart + MAX_MIME_TYPE_LEN);
    let mimeEnd = mimeScanEnd;
    for (let i = headerStart; i < mimeScanEnd; i++) {
      if (lower.charCodeAt(i) === 59) { // ';'
        mimeEnd = i;
        break;
      }
    }
    const mime = lower.slice(headerStart, mimeEnd).trim();
    if (!isMediaMime(mime)) {
      pos = headerStart;
      continue;
    }

    // Check final ';' parameter before ',' for "base64" by scanning backwards (handles
    // arbitrarily long MIME parameters without allocating or splitting the whole header).
    let isBase64 = false;
    if (mimeEnd < commaIdx) {
      let end = commaIdx - 1;
      while (end >= mimeEnd && lower.charCodeAt(end) <= 32) end--;
      let start = end;
      while (start >= mimeEnd && lower.charCodeAt(start) !== 59) start--;
      if (start >= mimeEnd && lower.charCodeAt(start) === 59) {
        isBase64 = lower.slice(start + 1, end + 1).trim() === "base64";
      }
    }

    const isRawSvg = !isBase64 && mime === "image/svg+xml";
    if (!isBase64 && !isRawSvg) {
      pos = headerStart;
      continue;
    }

    // Skip optional leading ASCII whitespace after comma (data-URL decoders ignore it;
    // prose words still break on the first space after the word).
    let cursor = commaIdx + 1;
    while (cursor < len) {
      const c = text.charCodeAt(cursor);
      if (c === 32 || c === 9 || c === 10 || c === 13) {
        cursor++;
      } else {
        break;
      }
    }

    let payloadLen = 0;
    const isXmlSvgMarkup =
      isRawSvg &&
      (lower.startsWith("<svg", cursor) || lower.startsWith("<?xml", cursor));

    if (isXmlSvgMarkup) {
      if (nextSvgClose === -2 || (nextSvgClose !== -1 && nextSvgClose < cursor)) {
        nextSvgClose = lower.indexOf("</svg>", cursor);
      }
      const endLimit = nextSvgClose !== -1 ? nextSvgClose + 6 : len;
      while (cursor < endLimit) {
        const code = text.charCodeAt(cursor);
        if (code === 10 && cursor + 1 < endLimit && text.charCodeAt(cursor + 1) === 10) {
          break;
        }
        if (code > 32) {
          payloadLen++;
          if (payloadLen >= LARGE_DATA_URI_MIN_LEN) return true;
        }
        cursor++;
      }
    } else {
      while (cursor < len) {
        const code = text.charCodeAt(cursor);
        // Allow \r (13) and \n (10) inside base64 (e.g. 60-col wrapped), don't count toward length
        if (isBase64 && (code === 10 || code === 13)) {
          cursor++;
          continue;
        }
        // Stop on ASCII space/tab/control whitespace or common URI delimiters
        if (
          code <= 32 ||
          code === 34 || // "
          code === 39 || // '
          code === 41 || // )
          code === 62    // >
        ) {
          break;
        }
        payloadLen++;
        if (payloadLen >= LARGE_DATA_URI_MIN_LEN) {
          return true;
        }
        cursor++;
      }
    }
    pos = Math.max(cursor, commaIdx + 1);
  }

  return false;
}

/**
 * Stream-reads and parses a JSON request body with byte cap, Content-Encoding/Length
 * validation, UTF-8 decoding, plain-object & body.model safety checks, and near-limit telemetry.
 */
export async function readJsonBodyWithLimit(request, config, { pathname = "", host = "" } = {}) {
  const mode = config?.mode || "log";
  const maxBodyBytes = config?.maxBodyBytes || 786432;
  const logMaxBodyBytes = config?.logMaxBodyBytes || 4194304;
  const effectiveCap = mode === "enforce" ? maxBodyBytes : logMaxBodyBytes;

  // Group 1: Content-Encoding !== identity -> 415
  const contentEncoding = String(request.headers?.get?.("content-encoding") || "").trim().toLowerCase();
  if (contentEncoding && contentEncoding !== "identity") {
    return {
      ok: false,
      group: 1,
      status: 415,
      reason: "unsupported_content_encoding",
      message: "Compressed request bodies are not supported on restricted ingress",
    };
  }

  // Group 1: Invalid Content-Length or exceeding effective cap
  const rawCl = request.headers?.get?.("content-length");
  if (rawCl !== null && rawCl !== undefined && String(rawCl).trim() !== "") {
    const trimmedCl = String(rawCl).trim();
    if (!/^\d+$/.test(trimmedCl)) {
      return {
        ok: false,
        group: 1,
        status: 400,
        reason: "invalid_content_length",
        message: "Invalid Content-Length header",
      };
    }
    const declared = Number(trimmedCl);
    if (!Number.isSafeInteger(declared) || declared < 0) {
      return {
        ok: false,
        group: 1,
        status: 400,
        reason: "invalid_content_length",
        message: "Invalid Content-Length header",
      };
    }
    if (declared > effectiveCap) {
      return {
        ok: false,
        group: 1,
        status: 413,
        bytes: declared,
        reason: mode === "enforce" ? "body_too_large" : "shadow_ram_cap_exceeded",
        message: `Request body exceeds maximum allowed size of ${effectiveCap} bytes`,
      };
    }
  }

  // Group 1: Null request body -> 400
  if (!request.body) {
    return {
      ok: false,
      group: 1,
      status: 400,
      reason: "empty_body",
      message: "Request body is required",
    };
  }

  // Stream-read up to effectiveCap
  const chunks = [];
  let totalBytes = 0;
  let reader;
  try {
    reader = request.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > effectiveCap) {
        await reader.cancel().catch(() => {});
        return {
          ok: false,
          group: 1,
          status: 413,
          bytes: totalBytes,
          reason: mode === "enforce" ? "body_too_large" : "shadow_ram_cap_exceeded",
          message: `Request body exceeds maximum allowed size of ${effectiveCap} bytes`,
        };
      }
      chunks.push(value);
    }
  } catch {
    return {
      ok: false,
      group: 1,
      status: 400,
      bytes: totalBytes,
      reason: "body_read_error",
      message: "Failed to read request body",
    };
  } finally {
    try { reader?.releaseLock?.(); } catch {}
  }

  // Decode complete byte buffer once as strict UTF-8
  let text;
  try {
    const merged = totalBytes > 0 ? Buffer.concat(chunks, totalBytes) : Buffer.alloc(0);
    text = new TextDecoder("utf-8", { fatal: true }).decode(merged);
  } catch {
    return {
      ok: false,
      group: 2,
      status: 400,
      bytes: totalBytes,
      reason: "invalid_utf8",
      message: "Invalid UTF-8 request body",
    };
  }

  // Group 2: JSON.parse + plain object + string model guard (prevents 500 crash at model.js:40)
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return {
      ok: false,
      group: 2,
      status: 400,
      bytes: totalBytes,
      reason: "invalid_json",
      message: "Invalid JSON body",
    };
  }

  if (!isPlainObject(body)) {
    return {
      ok: false,
      group: 2,
      status: 400,
      bytes: totalBytes,
      reason: "non_object_body",
      message: "Request body must be a plain JSON object",
    };
  }

  if (typeof body.model !== "string" || body.model.trim().length === 0) {
    return {
      ok: false,
      group: 2,
      status: 400,
      bytes: totalBytes,
      reason: "invalid_model_field",
      message: "Invalid or missing model",
    };
  }

  // Telemetry: [INGRESS][NEAR_LIMIT] at >= 75% of maxBodyBytes
  if (totalBytes >= Math.floor(maxBodyBytes * 0.75)) {
    core.writeIngressAuditEvent({
      mode,
      action: "near_limit",
      reason: "body_near_limit",
      method: request.method || "POST",
      pathname,
      host,
      bytes: totalBytes,
      model: body.model,
    });
  }

  return {
    ok: true,
    body,
    bytes: totalBytes,
    exceededLimit: totalBytes > maxBodyBytes,
  };
}

function validateModelString(model) {
  if (typeof model !== "string" || model.length === 0 || model.length > MAX_MODEL_LEN) {
    return { valid: false, reason: "invalid_model", message: "Invalid model string" };
  }
  if (model.trim() !== model) {
    return { valid: false, reason: "invalid_model", message: "Model must not have leading or trailing whitespace" };
  }
  if (/\[1m\]$/i.test(model)) {
    return { valid: false, reason: "context_marker_disallowed", message: "Context marker [1m] is not allowed on restricted ingress" };
  }
  return { valid: true };
}

/**
 * Strict 15-key allowlist & type/bounds validator for POST /v1/chat/completions.
 */
export function validateRestrictedChatPayload(body) {
  if (!isPlainObject(body)) {
    return { valid: false, reason: "non_object_body", message: "Request body must be a plain JSON object" };
  }

  for (const key of Object.keys(body)) {
    if (!ALLOWED_CHAT_KEYS.has(key)) {
      return { valid: false, reason: "disallowed_field", message: `Field "${key}" is not allowed on restricted ingress` };
    }
  }

  const modelCheck = validateModelString(body.model);
  if (!modelCheck.valid) return modelCheck;

  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return { valid: false, reason: "invalid_messages", message: "messages must be a non-empty array" };
  }
  for (let i = 0; i < body.messages.length; i++) {
    const msg = body.messages[i];
    if (!isPlainObject(msg)) {
      return { valid: false, reason: "invalid_message", message: `messages[${i}] must be a plain object` };
    }
    const msgKeys = Object.keys(msg);
    if (msgKeys.length !== 2 || !Object.prototype.hasOwnProperty.call(msg, "role") || !Object.prototype.hasOwnProperty.call(msg, "content")) {
      return { valid: false, reason: "disallowed_message_field", message: `messages[${i}] must contain only role and content` };
    }
    if (!ALLOWED_CHAT_ROLES.has(msg.role)) {
      return { valid: false, reason: "invalid_message_role", message: `messages[${i}].role is not allowed` };
    }
    if (typeof msg.content !== "string") {
      return { valid: false, reason: "invalid_message_content", message: `messages[${i}].content must be a string` };
    }
    if (containsLargeMediaDataUri(msg.content)) {
      return { valid: false, reason: "large_media_data_uri", message: "Embedded media data URI is not allowed on restricted ingress" };
    }
  }

  if (body.stream !== undefined && typeof body.stream !== "boolean") {
    return { valid: false, reason: "invalid_stream", message: "stream must be a boolean" };
  }

  if (body.stream_options !== undefined) {
    if (!isPlainObject(body.stream_options)) {
      return { valid: false, reason: "invalid_stream_options", message: "stream_options must be a plain object" };
    }
    for (const k of Object.keys(body.stream_options)) {
      if (k !== "include_usage") {
        return { valid: false, reason: "invalid_stream_options", message: `stream_options.${k} is not allowed` };
      }
    }
    if (body.stream_options.include_usage !== undefined && typeof body.stream_options.include_usage !== "boolean") {
      return { valid: false, reason: "invalid_stream_options", message: "stream_options.include_usage must be a boolean" };
    }
  }

  if (body.temperature !== undefined) {
    if (typeof body.temperature !== "number" || !Number.isFinite(body.temperature) || body.temperature < 0 || body.temperature > 2) {
      return { valid: false, reason: "invalid_temperature", message: "temperature must be a finite number in [0, 2]" };
    }
  }

  if (body.top_p !== undefined) {
    if (typeof body.top_p !== "number" || !Number.isFinite(body.top_p) || body.top_p < 0 || body.top_p > 1) {
      return { valid: false, reason: "invalid_top_p", message: "top_p must be a finite number in [0, 1]" };
    }
  }

  for (const field of ["max_tokens", "max_completion_tokens"]) {
    if (body[field] !== undefined) {
      const val = body[field];
      if (typeof val !== "number" || !Number.isInteger(val) || val < 1 || val > MAX_TOKEN_LIMIT) {
        return { valid: false, reason: `invalid_${field}`, message: `${field} must be an integer in [1, ${MAX_TOKEN_LIMIT}]` };
      }
    }
  }

  if (body.stop !== undefined) {
    if (typeof body.stop === "string") {
      if (body.stop.length > 256) {
        return { valid: false, reason: "invalid_stop", message: "stop string exceeds 256 chars" };
      }
    } else if (Array.isArray(body.stop)) {
      if (body.stop.length < 1 || body.stop.length > 4 || !body.stop.every((s) => typeof s === "string" && s.length <= 256)) {
        return { valid: false, reason: "invalid_stop", message: "stop array must contain 1..4 strings <= 256 chars" };
      }
    } else {
      return { valid: false, reason: "invalid_stop", message: "stop must be a string or array of 1..4 strings" };
    }
  }

  for (const field of ["presence_penalty", "frequency_penalty"]) {
    if (body[field] !== undefined) {
      const val = body[field];
      if (typeof val !== "number" || !Number.isFinite(val) || val < -2 || val > 2) {
        return { valid: false, reason: `invalid_${field}`, message: `${field} must be a finite number in [-2, 2]` };
      }
    }
  }

  if (body.seed !== undefined) {
    if (typeof body.seed !== "number" || !Number.isSafeInteger(body.seed)) {
      return { valid: false, reason: "invalid_seed", message: "seed must be a safe integer" };
    }
  }

  if (body.user !== undefined) {
    if (typeof body.user !== "string" || body.user.length > 256) {
      return { valid: false, reason: "invalid_user", message: "user must be a string <= 256 chars" };
    }
  }

  if (body.response_format !== undefined) {
    if (!isPlainObject(body.response_format)) {
      return { valid: false, reason: "invalid_response_format", message: "response_format must be a plain object" };
    }
    const rfKeys = Object.keys(body.response_format);
    if (rfKeys.length !== 1 || rfKeys[0] !== "type" || (body.response_format.type !== "text" && body.response_format.type !== "json_object")) {
      return { valid: false, reason: "invalid_response_format", message: 'response_format must be { type: "text" } or { type: "json_object" }' };
    }
  }

  if (body.n !== undefined && body.n !== 1) {
    return { valid: false, reason: "invalid_n", message: "n must equal 1" };
  }

  return { valid: true };
}

/**
 * Strict allowlist & type/bounds validator for POST /v1/embeddings.
 */
export function validateRestrictedEmbeddingsPayload(body, config = {}, { pathname = "", host = "" } = {}) {
  if (!isPlainObject(body)) {
    return { valid: false, reason: "non_object_body", message: "Request body must be a plain JSON object" };
  }

  for (const key of Object.keys(body)) {
    if (!ALLOWED_EMBED_KEYS.has(key)) {
      return { valid: false, reason: "disallowed_field", message: `Field "${key}" is not allowed on restricted ingress` };
    }
  }

  const modelCheck = validateModelString(body.model);
  if (!modelCheck.valid) return modelCheck;

  const maxInputs = config?.maxEmbedInputs || 64;
  const input = body.input;
  if (typeof input === "string") {
    if (input.length === 0) {
      return { valid: false, reason: "invalid_input", message: "input string must be non-empty" };
    }
    if (containsLargeMediaDataUri(input)) {
      return { valid: false, reason: "large_media_data_uri", message: "Embedded media data URI is not allowed on restricted ingress" };
    }
  } else if (Array.isArray(input)) {
    if (input.length === 0 || input.length > maxInputs) {
      return { valid: false, reason: "embed_inputs_limit", message: `input array must contain between 1 and ${maxInputs} non-empty strings` };
    }
    for (let i = 0; i < input.length; i++) {
      if (typeof input[i] !== "string" || input[i].length === 0) {
        return { valid: false, reason: "invalid_input", message: `input[${i}] must be a non-empty string` };
      }
      if (containsLargeMediaDataUri(input[i])) {
        return { valid: false, reason: "large_media_data_uri", message: "Embedded media data URI is not allowed on restricted ingress" };
      }
    }
  } else {
    return { valid: false, reason: "invalid_input", message: "input must be a non-empty string or array of non-empty strings" };
  }

  if (body.encoding_format !== undefined && body.encoding_format !== "float" && body.encoding_format !== "base64") {
    return { valid: false, reason: "invalid_encoding_format", message: 'encoding_format must be "float" or "base64"' };
  }

  if (body.dimensions !== undefined) {
    if (typeof body.dimensions !== "number" || !Number.isInteger(body.dimensions) || body.dimensions < 1 || body.dimensions > MAX_EMBED_DIMENSIONS) {
      return { valid: false, reason: "invalid_dimensions", message: `dimensions must be an integer in [1, ${MAX_EMBED_DIMENSIONS}]` };
    }
  }

  if (body.input_type !== undefined && body.input_type !== "query" && body.input_type !== "passage") {
    return { valid: false, reason: "invalid_input_type", message: 'input_type must be "query" or "passage"' };
  }

  if (body.user !== undefined && (typeof body.user !== "string" || body.user.length > 256)) {
    return { valid: false, reason: "invalid_user", message: "user must be a string <= 256 chars" };
  }

  if (Array.isArray(input) && input.length >= Math.floor(maxInputs * 0.75)) {
    core.writeIngressAuditEvent({
      mode: config?.mode || "log",
      action: "near_limit",
      reason: "embed_inputs_near_limit",
      method: "POST",
      pathname,
      host,
      bytes: input.length,
      model: body.model,
    });
  }

  return { valid: true };
}
