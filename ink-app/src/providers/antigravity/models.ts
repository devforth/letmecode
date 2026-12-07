import type { AntigravityModelScope } from "./types.js";

/**
 * Single source of truth for mapping Antigravity model identifiers to canonical
 * model ids. Covers both the opaque RPC placeholders (MODEL_PLACEHOLDER_*) and
 * the dated/suffixed aliases that show up in usage records.
 */
const MODEL_IDS: Record<string, string> = {
  MODEL_PLACEHOLDER_M20: "gemini-3.5-flash",
  MODEL_PLACEHOLDER_M132: "gemini-3.5-flash",
  MODEL_PLACEHOLDER_M187: "gemini-3.5-flash",

  MODEL_PLACEHOLDER_M36: "gemini-3.1-pro",
  MODEL_PLACEHOLDER_M16: "gemini-3.1-pro",

  MODEL_PLACEHOLDER_M35: "claude-sonnet-4-6",
  MODEL_PLACEHOLDER_M26: "claude-opus-4-6",

  MODEL_PLACEHOLDER_M525: "gemini-4-hydrogen",
  MODEL_PLACEHOLDER_M526: "gemini-4-hydrogen",
  MODEL_PLACEHOLDER_M527: "gemini-4-hydrogen",
  MODEL_PLACEHOLDER_M528: "gemini-4-hydrogen",
  MODEL_PLACEHOLDER_M670: "gemini-4-carbon",
  MODEL_PLACEHOLDER_M536: "gemini-4-neon",
  MODEL_PLACEHOLDER_M538: "claude-opus-5-5",
  MODEL_PLACEHOLDER_M539: "claude-sonnet-5-5",

  MODEL_OPENAI_GPT_OSS_120B_MEDIUM: "gpt-oss-120b",

  "gemini-3-flash-a": "gemini-3-flash",
  "gemini-3-flash-preview": "gemini-3-flash",
  "gemini-3.1-pro-preview": "gemini-3.1-pro",
  "gemini-3.5-flash-preview": "gemini-3.5-flash",
  "claude-sonnet-4-6-20251201": "claude-sonnet-4-6",
  "claude-opus-4-6-20251201": "claude-opus-4-6"
};

export function normalizeAntigravityModelId(modelId: string): string {
  const exactModelId = MODEL_IDS[modelId];
  if (exactModelId) {
    return exactModelId;
  }

  const currentGeminiModel = [
    "gemini-3.8-flash",
    "gemini-3.7-flash",
    "gemini-3.6-flash",
    "gemini-3.1-pro"
  ].find((candidate) =>
    modelId === candidate ||
    modelId === `${candidate}-preview` ||
    ["low", "medium", "high"].some((level) => modelId === `${candidate}-${level}`)
  );

  return currentGeminiModel ?? (modelId || "unknown");
}

/**
 * Resolves an Antigravity model id to a canonical model id, preferring the live
 * model catalog from GetUserStatus (which maps the per-release opaque
 * MODEL_PLACEHOLDER_* ids to real models) and falling back to the static map.
 */
export function resolveAntigravityModelId(
  rawModelId: string,
  catalog?: ReadonlyMap<string, string>
): string {
  return catalog?.get(rawModelId) ?? normalizeAntigravityModelId(rawModelId);
}

export function antigravityModelScope(rawModelId: string): AntigravityModelScope {
  const modelId = normalizeAntigravityModelId(rawModelId);

  if (modelId.startsWith("gemini")) {
    return "gemini";
  }
  if (modelId.startsWith("claude") || modelId.startsWith("gpt")) {
    return "third-party";
  }

  return "unknown";
}

export function modelScopeMatches(scope: AntigravityModelScope, modelId: string): boolean {
  return antigravityModelScope(modelId) === scope;
}

export function modelScopeLabel(scope: AntigravityModelScope): string {
  if (scope === "gemini") {
    return "Gemini";
  }
  if (scope === "third-party") {
    return "Claude/GPT";
  }

  return "Unknown";
}
