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

const USER_TIER_PLAN_NAMES: Readonly<Record<string, string>> = {
  // Individual / Google One AI tiers
  "free-tier": "Free",
  "g1-plus-tier": "Plus",
  "g1-pro-tier": "Pro",
  "g1-ultra-tier": "Ultra",
  "g1-ultra-5x-tier": "Ultra 5x",
  "g1-ultra-20x-tier": "Ultra 20x",
  "gdp-premium-tier": "GDP Premium",

  // Team / Business / Workspace / GCP / Gemini Enterprise tiers
  "standard-tier": "Standard",
  "legacy-tier": "Legacy",
  "enterprise-tier": "Enterprise",
  "gcp-standard-tier": "GCP Standard",
  "gcp-enterprise-tier": "GCP Enterprise",
  "gcp-ge-standard-tier": "Enterprise Standard",
  "gcp-ge-plus-tier": "Enterprise Plus",
  "gcp-ge-ultra-tier": "Enterprise Ultra",
  "ge-workspace-business-standard-tier": "Workspace Standard",
  "agy-business-paygo-tier": "Pay As You Go"
};

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Resolves the Antigravity plan label from `userStatus.userTier`.
 * `planStatus.planInfo.planName` is the inherited Windsurf/Codeium stub and
 * reports "Pro" even for free-tier accounts, so it must not be used.
 */
function resolveAntigravityPlanName(
  userStatus: Record<string, unknown> | null
): string | null {
  const userTier = asRecord(userStatus?.userTier);
  if (!userTier) {
    return null;
  }

  const tierId = nonEmptyString(userTier.id);
  const normalizedTierId = tierId?.toLowerCase();
  if (normalizedTierId && normalizedTierId in USER_TIER_PLAN_NAMES) {
    return USER_TIER_PLAN_NAMES[normalizedTierId];
  }

  return (
    nonEmptyString(userTier.name) ??
    nonEmptyString(userTier.description) ??
    tierId
  );
}

export function parseAntigravityUserStatus(
  payload: unknown
): AntigravityUserStatus {
  const status = asRecord(asRecord(payload)?.userStatus);

  return {
    email: typeof status?.email === "string" ? status.email : null,
    planName: resolveAntigravityPlanName(status),
    modelCatalog: parseAntigravityModelCatalog(payload)
  };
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

  return parseAntigravityUserStatus(payload);
}
