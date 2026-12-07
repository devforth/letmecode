import { request } from "node:https";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { LimitWindowRow, ProviderStats, ServiceTierUsageRow } from "./providers/index.js";
import { resolveMeasuredUsedPercent } from "./providers/limits.js";

const REPORTING_ENDPOINT = "https://devforth.io/admin/api/report_ussage_anonymous";
const CREDIT_TO_DOLLARS = 0.01;
// Limit windows at or below this used-percent carry too little signal to be
// worth reporting, so they are dropped from the anonymous usage payload.
const SKIP_REPORT_USED_PERCENTS = 3;
// Name of the catch-all limit class: the window meters every model the plan
// offers, rather than one carved-out family.
const ALL_LIMIT_CLASS = "All";
// Mirrors the reporting endpoint's schema, which caps `limit_class` at 64.
const LIMIT_CLASS_MAX_LENGTH = 64;

let versionCache: Promise<string> | null = null;

export type UsageRaw = {
  output: number;
  input_non_cache: number;
  input_cache_w5m: number;
  input_cache_w1h: number;
  input_cache_read: number;
};

export type UsageRawServiceTier = UsageRaw & {
  price_multiplier: number;
};

export type UsageRawByModel = {
  [modelId: string]: {
    [serviceTier: string]: UsageRawServiceTier;
  };
};

type PricedLimitWindowRow = LimitWindowRow & {
  modelUsage: Array<ServiceTierUsageRow & { priceMultiplier: number }>;
};

export type AnonymousUsageReport = {
  agent: string;
  model_type: string;
  /**
   * Display-ready name of the limit class this window belongs to, e.g. "All",
   * "Fable", "Main" or "Other". letmecode owns this vocabulary: consumers key
   * off it directly instead of re-deriving classes from provider-specific
   * `model_type` strings.
   */
  limit_class: string;
  userid_hash: string;
  plan_id: string;
  window_duration_seconds: number;
  window_start_utc_iso: string;
  window_end_utc_iso: string;
  paired_from_utc_iso?: string;
  used_percents: number;
  used_exhausted: boolean;
  value_dollars: number;
  usage_raw: UsageRawByModel;
  metadata?: Record<string, unknown>;
  letmecode_version: string;
};

export type AnonymousUsagePayload = {
  data: AnonymousUsageReport[];
};

export async function reportAnonymousUsage(statsList: ProviderStats[]): Promise<LimitWindowRow[]> {
  const payload = await buildAnonymousUsagePayload(statsList);
  if (payload.data.length > 0) {
    await postJson(REPORTING_ENDPOINT, payload);
  }

  return statsList.flatMap(selectReportedWindows);
}

export function selectReportedWindows(stats: ProviderStats): PricedLimitWindowRow[] {
  return [...stats.primaryLimitWindows, ...stats.secondaryLimitWindows].filter(
    (window): window is PricedLimitWindowRow => Boolean(windowUserIdHash(stats, window)) && shouldReportUsageWindow(window)
  );
}

export function reportedUserIdHashes(stats: ProviderStats): string[] {
  return [...new Set(selectReportedWindows(stats).flatMap((window) => windowUserIdHash(stats, window) ?? []))];
}

function windowUserIdHash(stats: ProviderStats, window: LimitWindowRow): string | null | undefined {
  return window.userIdHash ?? stats.analytics?.userIdHash;
}

export async function buildAnonymousUsageReports(statsList: ProviderStats[]): Promise<AnonymousUsageReport[]> {
  const letmecodeVersion = await readLetmecodeVersion();

  return statsList.flatMap((stats) =>
    selectReportedWindows(stats).map((window) => buildAnonymousUsageReport(stats, window, letmecodeVersion))
  );
}

export async function buildAnonymousUsagePayload(statsList: ProviderStats[]): Promise<AnonymousUsagePayload> {
  return {
    data: await buildAnonymousUsageReports(statsList)
  };
}

function buildAnonymousUsageReport(
  stats: ProviderStats,
  window: PricedLimitWindowRow,
  letmecodeVersion: string
): AnonymousUsageReport {
  return {
    agent: stats.analytics?.agentName ?? stats.providerLabel.replace(/\s+/g, ""),
    model_type: resolveReportModelType(stats, window),
    limit_class: resolveReportLimitClass(stats, window),
    userid_hash: windowUserIdHash(stats, window) ?? "",
    plan_id: window.planType,
    window_duration_seconds: window.windowMinutes * 60,
    window_start_utc_iso: window.startTimeUtcIso,
    window_end_utc_iso: window.endTimeUtcIso,
    paired_from_utc_iso: window.pairedUsageStartUtcIso,
    used_percents: resolveReportedUsedPercents(window),
    used_exhausted: window.usedExhausted || window.maxUsedPercent >= 100,
    value_dollars: roundDollars(window.totals.estimatedCredits * CREDIT_TO_DOLLARS),
    usage_raw: buildUsageRaw(window.modelUsage),
    metadata: stats.analytics?.reportMetadata,
    letmecode_version: letmecodeVersion
  };
}

/**
 * Canonical, display-ready name of the limit class a window belongs to.
 * Every provider words the same idea differently - Antigravity separates Gemini
 * from third-party models, Claude carves a model family out of the weekly
 * window - so letmecode folds them onto one vocabulary and consumers never have
 * to learn the provider-specific spellings in `model_type`.
 *
 * The vocabulary is open: a class nobody has seen before is reported under its
 * own name rather than forced into an existing bucket.
 */
function resolveReportLimitClass(stats: ProviderStats, window: LimitWindowRow): string {
  if (stats.providerId === "claude") {
    const modelFamily = window.modelType?.toLowerCase().replace(/\s+only$/, "").trim();
    return modelFamily ? toLimitClassName(modelFamily) : ALL_LIMIT_CLASS;
  }

  if (stats.providerId === "antigravity") {
    const limitId = window.limitId.toLowerCase();
    if (limitId.includes("gemini")) {
      return "Main";
    }
    if (limitId.startsWith("3p") || limitId.includes("third-party")) {
      return "Other";
    }
    return toLimitClassName(window.limitId);
  }

  if (stats.providerId === "copilot") {
    // Copilot quota labels ("AI Credits", "Premium requests") are already the
    // name of the bucket they meter.
    return window.modelType ? toLimitClassName(window.modelType) : ALL_LIMIT_CLASS;
  }

  // Codex, and anything else, meters every model against one shared allowance.
  return ALL_LIMIT_CLASS;
}

/**
 * Title-case a provider string into a class name, leaving words that already
 * carry capitals alone so acronyms such as "AI Credits" survive intact.
 */
function toLimitClassName(value: string): string {
  const name = value
    .trim()
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((word) => (/[A-Z]/.test(word) ? word : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(" ");

  return name ? truncateSchemaString(name, LIMIT_CLASS_MAX_LENGTH) : ALL_LIMIT_CLASS;
}

function resolveReportModelType(stats: ProviderStats, window: LimitWindowRow): string {
  if (stats.providerId === "antigravity") {
    return resolveAntigravityReportModelType(stats, window);
  }

  if (stats.providerId === "claude") {
    return resolveClaudeReportModelType(window);
  }

  if (window.modelType) {
    return truncateSchemaString(window.modelType, 128);
  }

  if (window.limitId && window.limitId !== "unknown") {
    return truncateSchemaString(window.limitId, 128);
  }

  if (window.modelUsage.length === 1) {
    return truncateSchemaString(window.modelUsage[0]?.modelId ?? stats.providerId, 128);
  }

  return truncateSchemaString(stats.providerId, 128);
}

function resolveClaudeReportModelType(window: LimitWindowRow): string {
  const modelFamily = window.modelType?.toLowerCase().replace(/\s+only$/, "").trim();
  if (!modelFamily) {
    return "all";
  }

  return truncateSchemaString(`${modelFamily.replace(/\s+/g, "-")}-only`, 128);
}

function resolveAntigravityReportModelType(
  stats: ProviderStats,
  window: LimitWindowRow
): string {
  const limitId = window.limitId.toLowerCase();
  if (limitId.includes("gemini")) {
    return "gemini";
  }
  if (limitId.startsWith("3p") || limitId.includes("third-party")) {
    return "third-party";
  }

  return truncateSchemaString(window.limitId || stats.providerId, 128);
}

function truncateSchemaString(value: string, maxLength: number): string {
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

function buildUsageRaw(modelUsage: PricedLimitWindowRow["modelUsage"]): UsageRawByModel {
  const usageRaw: UsageRawByModel = {};

  for (const row of modelUsage) {
    usageRaw[row.modelId] = {
      ...usageRaw[row.modelId],
      [row.serviceTier]: {
        price_multiplier: row.priceMultiplier,
        output: row.totals.outputTokens,
        input_non_cache: row.totals.inputTokens,
        input_cache_w5m: row.totals.cacheWrite5mInputTokens,
        input_cache_w1h: row.totals.cacheWrite1hInputTokens,
        input_cache_read: row.totals.cacheReadInputTokens
      }
    };
  }

  return usageRaw;
}

function resolveReportedUsedPercents(window: LimitWindowRow): number {
  return clampPercent(resolveMeasuredUsedPercent(window) ?? 0);
}

function shouldReportUsageWindow(window: LimitWindowRow): window is PricedLimitWindowRow {
  return (
    window.totals.estimatedCreditsStatus !== "unavailable" &&
    window.modelUsage.every((row) => row.priceMultiplier !== null) &&
    resolveReportedUsedPercents(window) > (window.pairedUsageStartUtcIso ? 0 : SKIP_REPORT_USED_PERCENTS)
  );
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }

  return Math.max(0, Math.min(100, value));
}

function roundDollars(value: number): number {
  return Number(value.toFixed(6));
}

async function readLetmecodeVersion(): Promise<string> {
  if (versionCache) {
    return versionCache;
  }

  versionCache = (async () => {
    const currentFilePath = fileURLToPath(import.meta.url);
    const packageJsonPath = path.resolve(path.dirname(currentFilePath), "..", "..", "package.json");
    const fileText = await fs.readFile(packageJsonPath, "utf8");
    const payload = JSON.parse(fileText) as { version?: unknown };
    return typeof payload.version === "string" && payload.version ? payload.version : "unknown";
  })();

  return versionCache;
}

async function postJson(url: string, body: AnonymousUsagePayload): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const encodedBody = Buffer.from(JSON.stringify(body), "utf8");
    const target = new URL(url);
    const req = request(
      {
        method: "POST",
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        headers: {
          "content-type": "application/json",
          "content-length": encodedBody.byteLength
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve();
            return;
          }

          reject(new Error(`Unexpected response status: ${res.statusCode ?? "unknown"} ${Buffer.concat(chunks).toString("utf8")}`));
        });
      }
    );

    req.on("error", reject);
    req.setTimeout(5_000, () => {
      req.destroy(new Error("Anonymous usage reporting timed out"));
    });
    req.write(encodedBody);
    req.end();
  });
}
