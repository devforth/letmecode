import { createHash } from "node:crypto";

export function buildUserIdHash(parts: Array<string | undefined>): string | null {
  if (parts.some((part) => !part)) {
    return null;
  }

  return createHash("md5").update(parts.join("-")).digest("hex");
}

export function normalizeAnalyticsAgentName(label: string): string {
  return label.replace(/\s+/g, "");
}
