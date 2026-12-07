import {
  ANTIGRAVITY_RPC_PATHS,
  rpc,
  type AntigravityLocalServer,
  type AntigravityRpcMetadata
} from "./client.js";
import { asRecord } from "../../limits.js";
import type { AntigravityQuotaGroup } from "../types.js";

const METADATA: AntigravityRpcMetadata = {
  ideName: "antigravity",
  extensionName: "antigravity",
  ideVersion: "unknown",
  locale: "en"
};

export type AntigravityUserStatus = {
  email: string | null;
  planName: string | null;
  modelCatalog: ReadonlyMap<string, string>;
};

/**
 * Pulls the raw quota groups out of a RetrieveUserQuotaSummary payload.
 * Validation and normalization are the parser's responsibility, so this only
 * unwraps the envelope.
 */
export function extractQuotaGroups(payload: unknown): AntigravityQuotaGroup[] {
  const response = asRecord(asRecord(payload)?.response);
  const groups = response?.groups;

  return Array.isArray(groups) ? (groups as AntigravityQuotaGroup[]) : [];
}

function normalizeDisplayName(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * Builds the live model catalog from a GetUserStatus payload: a map from each
 * opaque RPC model id (e.g. MODEL_PLACEHOLDER_M532) to its canonical model slug
 * (e.g. gemini-4-neon). The slugs come from `groupedModels` keys; each
 * `clientModelConfigs` entry is matched to its group by its label with the
 * trailing reasoning-level suffix (e.g. " (High)") stripped.
 */
export function parseAntigravityModelCatalog(payload: unknown): Map<string, string> {
  const config = asRecord(
    asRecord(asRecord(payload)?.userStatus)?.cascadeModelConfigData
  );
  const catalog = new Map<string, string>();
  if (!config) {
    return catalog;
  }

  const slugByDisplayName = new Map<string, string>();
  const grouped = asRecord(config.groupedModels);
  if (grouped) {
    for (const [slug, group] of Object.entries(grouped)) {
      const displayName = asRecord(group)?.displayName;
      if (typeof displayName === "string") {
        slugByDisplayName.set(normalizeDisplayName(displayName), slug);
      }
    }
  }

  const configs = config.clientModelConfigs;
  if (Array.isArray(configs)) {
    for (const entry of configs) {
      const record = asRecord(entry);
      const label = record?.label;
      const model = asRecord(record?.modelOrAlias)?.model;
      if (typeof label !== "string" || typeof model !== "string") {
        continue;
      }

      const baseName = normalizeDisplayName(label.replace(/\s*\([^)]*\)\s*$/, ""));
      const slug = slugByDisplayName.get(baseName);
      if (slug) {
        catalog.set(model, slug);
      }
    }
  }

  return catalog;
}

export async function fetchAntigravityUserStatus(
  server: AntigravityLocalServer
): Promise<AntigravityUserStatus> {
  const payload = await rpc<
    unknown,
    { metadata: AntigravityRpcMetadata }
  >(
    server,
    ANTIGRAVITY_RPC_PATHS.userStatus,
    { metadata: METADATA }
  ).catch(() => null);

  const status = asRecord(asRecord(payload)?.userStatus);
  const planInfo = asRecord(asRecord(status?.planStatus)?.planInfo);

  return {
    email: typeof status?.email === "string" ? status.email : null,
    planName: typeof planInfo?.planName === "string" ? planInfo.planName : null,
    modelCatalog: parseAntigravityModelCatalog(payload)
  };
}
