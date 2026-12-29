import { LEVEL_TO_BUDGET } from "../../../open-sse/translator/concerns/thinking.js";

const levels = [...Object.keys(LEVEL_TO_BUDGET), "ultra"].join("|");
const legacy = new RegExp(`-(${levels})(-fast)?$`);
const effort = new RegExp(`\\((${levels})\\)$`);

export function normalizeCodexModelId(id, provider) {
  if (typeof id !== "string") return id;
  const bare = provider === "cx" || provider === "codex";
  if (!/^(cx|codex)\/gpt-\d/.test(id) && !(bare && /^gpt-\d/.test(id))) return id;
  // Codex Max is a model family, not an effort selection.
  if (/-codex-max(-fast)?$/.test(id)) return id;
  return id.replace(legacy, "$2($1)");
}

export function formatModelId(fullModel, thinkingSuffix, fast) {
  if (!fast && !/^(cx|codex)\//.test(fullModel)) {
    return thinkingSuffix ? `${fullModel}(${thinkingSuffix})` : fullModel;
  }
  const id = normalizeCodexModelId(fullModel);
  if (!fast && !thinkingSuffix) return id;
  const current = id.match(effort);
  const base = current ? id.slice(0, -current[0].length) : id;
  const level = thinkingSuffix || current?.[1];
  return base + (fast && !base.endsWith("-fast") ? "-fast" : "") + (level ? `(${level})` : "");
}
