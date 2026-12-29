import { createWorkerQueue } from "./workerQueue.js";

// Credential masking, media reduced to {filename}. The worker below receives this function as
// source text, so it must stay self-contained: use nothing declared outside its own body.
export function createAuditFilter() {
  const MAX_DEPTH = 128;
  const R = "[REDACTED]";

  // Matched as a suffix, so prefixed names (mcp authorization_token, aws_secret_access_key) are covered too.
  const SECRET_NAME = "(?:authorization|cookies?|passw(?:or)?d|passphrase|credentials?|secret|token|(?:api|access|private|secret)[-_]?keys?)";
  const SECRET = new RegExp(`${SECRET_NAME}$`, "i");
  // In the patterns below groups 1 and 2 stay; the rest of the match is the secret.
  const BEARER = /\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/-]{8,}=*/gi;
  const JSON_SECRET = new RegExp(`("[\\w.-]*${SECRET_NAME}"\\s*:\\s*")(?:[^"\\\\]|\\\\.)*(?=")`, "gi");
  // Credentials in plain text. `name=value` always counts; `name: value` and `name = value` only when the
  // value is quoted, holds a digit or is a cookie pair, so code and prose about credentials stay readable.
  const BARE = "[^\\s&#\"'`]";
  // Not an opening quote, or code: a closing one, a `${variable}`, or a Bearer/Basic value (masked on its own).
  const QUOTE = "\\\\{0,3}[\"'`](?![\\s,:;)\\]}]|\\$\\{|(?:Bearer|Basic) )";
  const TEXT_SECRET = new RegExp(`((?:[?&]key|${SECRET_NAME})`
    + `(?:=(?![=>])|[\\\\"'\`*]{0,4}[ \\t]*(?::=?|=)(?![=>:])[ \\t*]*(?=${QUOTE}|${BARE}{0,64}[\\d=])))`
    + `(?:(${QUOTE})(?:[^\\\\\\n]|\\\\.?)*?(?=\\2|$)|${BARE}+(?:(?<=;)[ \\t]+[^\\s=;"'\`]+=${BARE}*)*)`, "gim");
  // Well-known token shapes (OpenAI style, GitHub, GitLab, Slack, Hugging Face, Google, JWT) need no name beside them.
  const TOKEN = /(?<![\w-])(?:sk-(?=[\w-]*\d)[\w-]{16,}|gh[opsur]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|xox[a-z]-[\w-]{10,}|hf_\w{20,}|AIza[\w-]{30,}|ya29\.[\w-]{20,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]*)/g;
  const JSON_START = /^\s*[[{]/;
  const DATA_URI = /data:(?:image|audio|video)\/[\w.+-]+(?:;[\w.+=-]+)*;base64,[A-Za-z0-9+/=_-]*/gi;
  const DATA_URI_FULL = /^\s*data:(?:image|audio|video)\//i;
  const MEDIA_MIME = /^(?:image|audio|video)\//i;
  const MEDIA_TYPE = /^(?:(?:input_|output_)?(?:image|audio|video)(?:_url|_file)?|image_generation_call)$/;
  const MEDIA_FIELD = /^(?:b64_json|partial_image_b64|inline_?data|input_audio|(?:image|audio|video)_url)$/i;
  const MEDIA_NAMED = /^(?:image|audio|video)s?$/i;
  const MEDIA_EXT = /\.(?:png|jpe?g|gif|webp|bmp|tiff?|heic|heif|avif|svg|ico|mp3|wav|ogg|oga|opus|flac|aac|m4a|weba|pcm|mp4|m4v|webm|mov|avi|mkv|mpe?g|3gp)$/i;
  const PAYLOAD_KEYS = ["data", "b64_json", "bytesBase64Encoded", "source", "url", "uri", "image_url", "file_id", "fileUri", "file_uri"];
  const NAME_KEYS = ["filename", "file_name", "fileName", "name", "displayName", "display_name"];
  const URL_KEYS = ["url", "uri", "fileUri", "file_uri", "image_url", "video_url", "audio_url", "source", "inlineData", "inline_data", "fileData", "file_data", "file"];

  function maskText(text, key) {
    // [start, end, replacement]
    const found = [];
    for (let i = key ? text.indexOf(key) : -1; i >= 0; i = text.indexOf(key, i + key.length)) found.push([i, i + key.length, R]);
    for (const pattern of [DATA_URI, BEARER, JSON_SECRET, TEXT_SECRET, TOKEN]) {
      pattern.lastIndex = 0;
      for (let m; (m = pattern.exec(text));) {
        const start = m.index + (m[1]?.length ?? 0) + (m[2]?.length ?? 0);
        const end = m.index + m[0].length;
        if (end > start) found.push([start, end, pattern === DATA_URI ? "[media omitted]" : R]);
      }
    }
    if (!found.length) return text;
    let out = "";
    let kept = 0;
    for (const [start, end, replacement] of found.sort((a, b) => a[0] - b[0])) {
      if (start > kept || !kept) out += text.slice(kept, start) + replacement;
      kept = Math.max(kept, end);
    }
    return out + text.slice(kept);
  }

  function cleanName(name, key) {
    const n = maskText(name.split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f-\u009f]/g, ""), key).trim();
    if (!n || n === "." || n === "..") return null;
    // Keeps the whole characters that fit in 255 bytes, however long the name is.
    let end = 0;
    let room = 255;
    for (const c of n) {
      room -= Buffer.byteLength(c);
      if (room < 0) break;
      end += c.length;
    }
    return n.slice(0, end);
  }

  function urlName(s, key) {
    if (DATA_URI_FULL.test(s) || /^\s*data:/i.test(s)) return null;
    const seg = s.split(/[?#]/)[0].split(/[\\/]/).pop();
    if (!/\.[A-Za-z0-9]{1,10}$/.test(seg)) return null;
    let decoded = seg;
    try { decoded = decodeURIComponent(seg); } catch {}
    return cleanName(decoded, key);
  }

  function mediaName(v, key, depth = 0) {
    if (typeof v === "string") return urlName(v, key);
    if (!v || typeof v !== "object" || depth > 4) return null;
    for (const f of NAME_KEYS) if (typeof v[f] === "string") return cleanName(v[f], key);
    for (const f of URL_KEYS) {
      const name = v[f] && mediaName(v[f], key, depth + 1);
      if (name) return name;
    }
    return null;
  }

  function media(v, key) {
    const out = { filename: mediaName(v, key) };
    // Text that travels with media (TTS transcript, image prompt) is history, not media.
    for (const f of ["transcript", "revised_prompt"]) if (typeof v?.[f] === "string") out[f] = maskText(v[f], key);
    return out;
  }

  const isPayload = v => typeof v === "string" || (!!v && typeof v === "object" && !Array.isArray(v) && PAYLOAD_KEYS.some(k => k in v));

  function isMediaObject(o) {
    if (typeof o.type === "string" && MEDIA_TYPE.test(o.type)) return true;
    const mime = o.mimeType ?? o.mime_type ?? o.media_type;
    return typeof mime === "string" && MEDIA_MIME.test(mime) && ["data", "fileUri", "file_uri", "url"].some(k => k in o);
  }

  function isMediaField(field, v, parent) {
    if (v == null) return false;
    if (MEDIA_FIELD.test(field)) return true;
    if (MEDIA_NAMED.test(field)) return Array.isArray(v) ? v.length > 0 && v.every(isPayload) : isPayload(v);
    if (field === "delta") return typeof parent.type === "string" && /audio\.delta$/.test(parent.type);
    if (field === "url" || field === "uri") return typeof v === "string" && MEDIA_EXT.test(v.split(/[?#]/)[0]);
    return false;
  }

  // Tool results and tool-call arguments are often JSON text: filter it like the body around it.
  // Null when `value` is not JSON or nothing in it had to change.
  function cleanJson(value, key, depth) {
    if (!JSON_START.test(value)) return null;
    try {
      const parsed = JSON.parse(value);
      const clean = sanitizeAuditValue(parsed, key, depth + 1);
      return clean === parsed ? null : JSON.stringify(clean);
    } catch { return null; }
  }

  function sanitizeString(value, key, depth) {
    if (DATA_URI_FULL.test(value)) return { filename: null };
    return cleanJson(value, key, depth) ?? maskText(value, key);
  }

  // Returns the same reference when nothing had to change.
  function sanitizeAuditValue(value, key = "", depth = 0) {
    if (typeof value === "string") return sanitizeString(value, key, depth);
    if (!value || typeof value !== "object") return value;
    if (depth > MAX_DEPTH) return "[omitted:too_deep]";
    if (Array.isArray(value)) {
      const items = value.map(v => sanitizeAuditValue(v, key, depth + 1));
      return items.every((v, i) => v === value[i]) ? value : items;
    }
    if (isMediaObject(value)) return media(value, key);
    const out = {};
    let changed = false;
    for (const [field, v] of Object.entries(value)) {
      const name = key && field.includes(key) ? field.replaceAll(key, R) : field;
      out[name] = SECRET.test(field) ? R
        : isMediaField(field, v, value) ? (Array.isArray(v) ? v.map(x => media(x, key)) : media(v, key))
        : sanitizeAuditValue(v, key, depth + 1);
      changed ||= name !== field || out[name] !== v;
    }
    return changed ? out : value;
  }

  function limitSize(value, maxSize) {
    const str = JSON.stringify(value || {});
    return str.length > maxSize ? { _truncated: true, _originalSize: str.length, _preview: str.substring(0, 200) } : value || {};
  }

  function detail(record, maxSize, key) {
    for (const field of ["request", "response"]) record[field] = limitSize(sanitizeAuditValue(record[field], key), maxSize);
    if (record.pxpipe) record.pxpipe = sanitizeAuditValue(record.pxpipe, key);
    return JSON.stringify(record);
  }

  const fields = (values, key) => values.map(value => JSON.stringify(sanitizeAuditValue(value, key)));

  return { sanitizeAuditValue, detail, fields };
}

const run = createWorkerQueue(`
  const { parentPort } = require('node:worker_threads');
  const { deserialize } = require('node:v8');
  const filter = (${createAuditFilter})();
  parentPort.on('message', ({ op, input, args, packed }) => {
    let result;
    try { result = filter[op](packed ? deserialize(input) : input, ...args); } catch { /* Reported below, without its content. */ }
    parentPort.postMessage(result === undefined ? { error: true } : { result });
  });
`);

/** Runs `op` of the filter off the request thread; rejects, without raw content, when it fails. */
export const filterInWorker = (op, input, args, { packed = false } = {}) => run({ op, input, args, packed });
