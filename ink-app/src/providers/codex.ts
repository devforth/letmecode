import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  UsageProviderBase,
  addUsageTotals,
  createEmptyUsageTotals,
  unpricedServiceTierWarning,
  type ModelUsageRow,
  type ProviderStatsOptions,
  type ProviderStats,
  sumUsageTotals,
  type UsageTotals
} from "./contract.js";
import {
  applyRateLimits,
  asRecord,
  buildWindowLists,
  createLimitWindowAggregates,
  numberOrZero
} from "./limits.js";
import { readJsonlLines } from "./jsonl-lines.js";
import { readLocalHomes, type ReadWindowsHome } from "./local-homes.js";
import {
  addDailyUsage,
  buildDailyUsageRows,
  createDailyUsageAggregates
} from "./daily.js";
import {
  fetchModelPricing,
  longContextPricing,
  modelCostCredits,
  modelPricingSlug,
  type ModelPricing
} from "./pricing.js";

/*
Previous local prices in USD per 1M tokens, kept temporarily as requested:
gpt-6-astra 10 / 1 / 12.5 / 50; >272k 20 / 2 / 25 / 75
gpt-5.6-sol 4 / 0.4 / 5 / 20; >272k 8 / 0.8 / 10 / 30
gpt-5.6-terra 2 / 0.2 / 2.5 / 12; >272k 4 / 0.4 / 5 / 18
gpt-5.6-luna 0.2 / 0.02 / 0.25 / 1.2; >272k 0.4 / 0.04 / 0.5 / 1.8
gpt-5.5 5 / 0.5 / 0 / 30; >272k 10 / 1 / 0 / 45
gpt-5.4 2.5 / 0.25 / 0 / 15; >272k 5 / 0.5 / 0 / 22.5
gpt-5.4-mini 0.75 / 0.075 / 0 / 4.5
gpt-5.3-codex 1.75 / 0.175 / 0 / 14
gpt-5.2 1.75 / 0.175 / 0 / 14
Columns: input / cache read / cache write / output.
*/

const ROLLOUT_SUFFIX = ".jsonl";
const COMPRESSED_ROLLOUT_SUFFIX = ".zst";
const DEFAULT_SERVICE_TIER = "default";
const ULTRAFAST_SERVICE_TIER = "ultrafast";
const FAST_PRICE_MULTIPLIERS: Record<string, number> = {
  "gpt-6-2-astra": 2,
  "gpt-6-2-sol": 2,
  "gpt-6-astra": 2.5,
  "gpt-6-1-sol": 2.5,
  "gpt-6-1-terra": 2.5,
  "gpt-6-luna": 2.5,
  "gpt-6-sol": 2.5,
  "gpt-5-6-sol": 2,
  "gpt-5-6-terra": 2,
  "gpt-5-6-luna": 2,
  "gpt-5-5": 2.5,
  "gpt-5-4": 2,
  "gpt-5-4-mini": 2,
  "gpt-5-3-codex": 2,
  "gpt-5-2": 2,
  "gpt-5-1": 2,
  "gpt-5": 2,
  "gpt-5-mini": 1.8,
  "gpt-4-1": 1.75,
  "gpt-4-1-mini": 1.75,
  "gpt-4o": 1.7,
  "gpt-4o-mini": 5 / 3,
  "o3": 1.75
};
const FLEX_MODELS = [
  "gpt-6-astra",
  "gpt-6-1-sol",
  "gpt-6-1-terra",
  "gpt-6-luna",
  "gpt-6-sol",
  "gpt-5-6-sol",
  "gpt-5-6-terra",
  "gpt-5-6-luna",
  "gpt-5-5",
  "gpt-5-4",
  "gpt-5-4-mini",
  "gpt-5-4-nano",
  "gpt-5-2",
  "gpt-5-1",
  "gpt-5",
  "gpt-5-mini",
  "gpt-5-nano",
  "o3"
];
const SERVICE_TIER_PRICE_MULTIPLIERS: Record<string, Record<string, number>> = {
  priority: FAST_PRICE_MULTIPLIERS,
  fast: FAST_PRICE_MULTIPLIERS,
  flex: Object.fromEntries(FLEX_MODELS.map((model) => [model, 0.5])),
  [ULTRAFAST_SERVICE_TIER]: { "gpt-6-astra": 6, "gpt-6-1-sol": 6, "gpt-6-2-astra": 6, "gpt-6-2-sol": 6 }
};
const SHORT_CONTEXT_ONLY_FAST_MODELS = ["gpt-5-5", "gpt-5-4"];
const ULTRAFAST_PROMO_MODELS = ["gpt-6-2-astra", "gpt-6-2-sol"];
const ULTRAFAST_PROMO_PRICE_MULTIPLIER = 3;
const ULTRAFAST_PROMO_END_MS = Date.parse("2027-03-01T00:00:00-08:00");
const BUSINESS_FAST_PROMO_PLAN_TYPE = "team";
const BUSINESS_FAST_PROMO_END_MS = Date.parse("2027-01-01T00:00:00Z");

type RawUsage = {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
};

type ParseTotals = {
  filesScanned: number;
  linesRead: number;
  tokenEvents: number;
  malformedLines: number;
};

type CodexUsageEvent = {
  accountId: string | undefined;
  modelId: string;
  usage: RawUsage;
  eventTimeMs: number;
  rateLimits: Record<string, unknown> | null;
  serviceTier: string;
  webSearchCalls: number;
};

type CodexUsageProviderOptions = {
  root?: string;
  readWindowsHome?: ReadWindowsHome;
};

type CodexModelMetadata = {
  visibility: string;
};

export class CodexUsageProvider extends UsageProviderBase {
  private readonly root: string;
  private readonly readWindowsHome: ReadWindowsHome;

  constructor(options: CodexUsageProviderOptions = {}) {
    super("codex", "Codex");
    this.root = path.resolve(options.root ?? os.homedir());
    this.readWindowsHome = options.readWindowsHome ?? (async () => undefined);
  }

  async getStats(_options: ProviderStatsOptions = {}): Promise<ProviderStats> {
    const warnings: string[] = [];
    const codexRoots = (await readLocalHomes(this.root, this.readWindowsHome, warnings, "Codex sessions")).map((home) =>
      path.join(home, ".codex")
    );
    const sessionRoots = codexRoots.flatMap((codexRoot) => [
      path.join(codexRoot, "sessions"),
      path.join(codexRoot, "archived_sessions")
    ]);
    const knownModels = await readCodexModelMetadata(this.root);
    const userIdHashes = new Map(
      (await Promise.all(codexRoots.map((codexRoot) => readCodexAccount(codexRoot, this.label)))).filter(
        (account): account is [string, string] => account !== null
      )
    );
    const byModel = new Map<string, UsageTotals>();
    const byDay = createDailyUsageAggregates();
    const windows = createLimitWindowAggregates();
    const planTypes = new Set<string>();
    const events: CodexUsageEvent[] = [];
    const parseTotals: ParseTotals = {
      filesScanned: 0,
      linesRead: 0,
      tokenEvents: 0,
      malformedLines: 0
    };

    const sessionFileCopies = new Map<string, string[]>();
    for (const sessionRoot of sessionRoots) {
      for await (const file of walkSessionFiles(sessionRoot)) {
        const sessionFileId = path.basename(file, COMPRESSED_ROLLOUT_SUFFIX);
        sessionFileCopies.set(sessionFileId, [...(sessionFileCopies.get(sessionFileId) ?? []), file]);
      }
    }

    for (const copies of sessionFileCopies.values()) {
      const parsedCopies = await Promise.all(copies.map(parseSessionFile));
      const session = parsedCopies.reduce((longest, copy) => (copy.linesRead > longest.linesRead ? copy : longest));
      parseTotals.filesScanned += 1;
      parseTotals.linesRead += session.linesRead;
      parseTotals.tokenEvents += session.tokenEvents;
      parseTotals.malformedLines += session.malformedLines;
      events.push(...session.events);
    }

    let pricing = new Map<string, ModelPricing>();
    try {
      pricing = await fetchModelPricing(
        events
          .map((event) => pricingModelId(event.modelId))
          .filter((modelId) => !isAssumedZeroRatedCodexModel(modelId, knownModels)),
        "codex"
      );
    } catch {
      warnings.push("Model pricing API is unavailable.");
    }

    for (const event of events) {
      const priceMultiplier = serviceTierPriceMultiplier(event, pricing);
      const deltaTotals = createUsageTotalsForModel(
        event.modelId,
        event.usage,
        knownModels,
        pricing,
        priceMultiplier
      );
      deltaTotals.estimatedCredits += event.webSearchCalls;
      if (!hasCountedRawUsage(event.usage) && event.webSearchCalls > 0) {
        deltaTotals.estimatedCreditsStatus = "known";
      }
      const planType =
        typeof event.rateLimits?.plan_type === "string"
          ? event.rateLimits.plan_type
          : undefined;
      const safeEventTimeMs = Number.isFinite(event.eventTimeMs) ? event.eventTimeMs : 0;

      addModelUsage(byModel, event.modelId, deltaTotals);
      addDailyUsage(byDay, event.eventTimeMs, event.modelId, planType, deltaTotals);
      applyRateLimits(
        windows,
        event.rateLimits,
        safeEventTimeMs,
        { modelId: event.modelId, serviceTier: event.serviceTier, priceMultiplier, totals: deltaTotals },
        planTypes,
        event.accountId
      );
    }

    if (parseTotals.malformedLines > 0) {
      warnings.push(`Skipped ${parseTotals.malformedLines} malformed JSONL line(s).`);
    }
    const modelUsage = [...byModel.entries()]
      .map<ModelUsageRow>(([modelId, totals]) => ({ modelId, totals }))
      .sort((left, right) => right.totals.estimatedCredits - left.totals.estimatedCredits);

    const unknownPricedModels = modelUsage
      .filter((row) => row.totals.totalTokens > 0)
      .filter((row) => row.totals.estimatedCreditsStatus === "unavailable")
      .map((row) => row.modelId);
    if (unknownPricedModels.length > 0) {
      warnings.push(`No complete API-equivalent pricing returned for: ${unknownPricedModels.join(", ")}.`);
    }

    if (parseTotals.filesScanned === 0) {
      warnings.push(`No Codex session files found under ${codexRoots.join(", ")}.`);
    }

    const summaryTotals = sumUsageTotals(modelUsage.map((row) => row.totals));
    const dayUsage = buildDailyUsageRows(byDay);
    const [primaryLimitWindows, secondaryLimitWindows] = buildWindowLists(windows, userIdHashes);
    const unpricedServiceTiers = unpricedServiceTierWarning([...primaryLimitWindows, ...secondaryLimitWindows]);
    if (unpricedServiceTiers) {
      warnings.push(unpricedServiceTiers);
    }

    return {
      providerId: this.id,
      providerLabel: this.label,
      summary: {
        filesScanned: parseTotals.filesScanned,
        linesRead: parseTotals.linesRead,
        tokenEvents: parseTotals.tokenEvents,
        totals: summaryTotals,
        distinctModels: modelUsage.map((row) => row.modelId),
        distinctPlanTypes: [...planTypes].sort(),
        rootLabel: "~/.codex",
        rootPath: codexRoots.join(", ")
      },
      modelUsage,
      dayUsage,
      primaryLimitWindows,
      secondaryLimitWindows,
      warnings,
      limitsFailed: unpricedServiceTiers !== undefined,
      analytics: {
        agentName: normalizeAnalyticsAgentName(this.label),
        userIdHash: null
      }
    };
  }
}

async function readCodexModelMetadata(root: string): Promise<Map<string, CodexModelMetadata>> {
  const modelsCachePath = path.join(root, ".codex", "models_cache.json");

  let fileText: string;
  try {
    fileText = await fs.promises.readFile(modelsCachePath, "utf8");
  } catch {
    return new Map();
  }

  let payload: unknown;
  try {
    payload = JSON.parse(fileText);
  } catch {
    return new Map();
  }

  const models = asRecord(payload)?.models;
  if (!Array.isArray(models)) {
    return new Map();
  }

  const metadata = new Map<string, CodexModelMetadata>();
  for (const model of models) {
    const record = asRecord(model);
    const slug = typeof record?.slug === "string" ? record.slug : "";
    if (!slug) {
      continue;
    }

    metadata.set(slug, {
      visibility: typeof record?.visibility === "string" ? record.visibility : ""
    });
  }

  return metadata;
}

async function readCodexAccount(codexRoot: string, agentName: string): Promise<[string, string] | null> {
  const authPath = path.join(codexRoot, "auth.json");

  let fileText: string;
  try {
    fileText = await fs.promises.readFile(authPath, "utf8");
  } catch {
    return null;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(fileText);
  } catch {
    return null;
  }

  const tokens = asRecord(asRecord(payload)?.tokens);
  const idToken = typeof tokens?.id_token === "string" ? tokens.id_token : "";
  const accessToken = typeof tokens?.access_token === "string" ? tokens.access_token : "";
  const identity = extractCodexIdentity(idToken) ?? extractCodexIdentity(accessToken);
  if (!identity) {
    return null;
  }

  const identityKey = [normalizeAnalyticsAgentName(agentName), identity.email, identity.orgId, identity.orgName].join("-");
  return [identity.accountId, createHash("md5").update(identityKey).digest("hex")];
}

function extractCodexIdentity(token: string): { accountId: string; email: string; orgId: string; orgName: string } | null {
  const payload = decodeJwtPayload(token);
  if (!payload) {
    return null;
  }

  const authRecord = asRecord(payload["https://api.openai.com/auth"]);
  const profileRecord = asRecord(payload["https://api.openai.com/profile"]);
  const organizations = Array.isArray(authRecord?.organizations) ? authRecord.organizations : [];
  const defaultOrganizationRecord =
    organizations
      .map((organization) => asRecord(organization))
      .find((organization) => organization?.is_default === true) ??
    organizations
      .map((organization) => asRecord(organization))
      .find(Boolean) ??
    null;

  const emailCandidates = [
    typeof payload.email === "string" ? payload.email : "",
    typeof profileRecord?.email === "string" ? profileRecord.email : ""
  ];
  const email = emailCandidates.find((candidate) => candidate) ?? "";
  const orgId = typeof defaultOrganizationRecord?.id === "string" ? defaultOrganizationRecord.id : "";
  const orgName = typeof defaultOrganizationRecord?.title === "string" ? defaultOrganizationRecord.title : "";
  const accountId = typeof authRecord?.chatgpt_account_id === "string" ? authRecord.chatgpt_account_id : "";

  if (!accountId || !email || !orgId || !orgName) {
    return null;
  }

  return { accountId, email, orgId, orgName };
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) {
    return null;
  }

  try {
    const payloadText = Buffer.from(normalizeBase64Url(parts[1]), "base64").toString("utf8");
    const payload = JSON.parse(payloadText);
    return asRecord(payload);
  } catch {
    return null;
  }
}

function normalizeBase64Url(value: string): string {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const paddingLength = (4 - (normalized.length % 4)) % 4;
  return normalized + "=".repeat(paddingLength);
}

function normalizeAnalyticsAgentName(label: string): string {
  return label.replace(/\s+/g, "");
}

function createEmptyRawUsage(): RawUsage {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0
  };
}

function normalizeRawUsage(value: unknown): RawUsage {
  const usage = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    inputTokens: numberOrZero(usage.input_tokens),
    cachedInputTokens: numberOrZero(usage.cached_input_tokens),
    cacheWriteInputTokens: numberOrZero(usage.cache_write_input_tokens),
    outputTokens: numberOrZero(usage.output_tokens),
    reasoningOutputTokens: numberOrZero(usage.reasoning_output_tokens),
    totalTokens: numberOrZero(usage.total_tokens)
  };
}

function creditsFor(
  modelId: string,
  usage: RawUsage,
  pricing: Map<string, ModelPricing>,
  priceMultiplier: number | null
): number | undefined {
  const { inputTokens, cacheReadInputTokens, cacheWriteInputTokens } = resolveCodexInputBreakdown(usage);
  const credits = modelCostCredits(
    pricing.get(pricingModelId(modelId)),
    {
      inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadInputTokens,
      cacheWrite5mInputTokens: cacheWriteInputTokens,
      cacheWrite1hInputTokens: 0
    }
  );
  return credits === undefined || priceMultiplier === null ? undefined : credits * priceMultiplier;
}

function serviceTierPriceMultiplier(event: CodexUsageEvent, pricing: Map<string, ModelPricing>): number | null {
  if (event.serviceTier === DEFAULT_SERVICE_TIER) {
    return 1;
  }
  const modelId = pricingModelId(event.modelId);
  const model = modelPricingSlug(modelId);
  const tierPriceMultipliers = SERVICE_TIER_PRICE_MULTIPLIERS[event.serviceTier];
  if (
    tierPriceMultipliers === FAST_PRICE_MULTIPLIERS &&
    event.rateLimits?.plan_type === BUSINESS_FAST_PROMO_PLAN_TYPE &&
    event.eventTimeMs < BUSINESS_FAST_PROMO_END_MS
  ) {
    return 1;
  }
  if (
    tierPriceMultipliers === FAST_PRICE_MULTIPLIERS &&
    SHORT_CONTEXT_ONLY_FAST_MODELS.includes(model) &&
    longContextPricing(pricing.get(modelId), event.usage.inputTokens)
  ) {
    return null;
  }
  if (
    event.serviceTier === ULTRAFAST_SERVICE_TIER &&
    ULTRAFAST_PROMO_MODELS.includes(model) &&
    event.eventTimeMs < ULTRAFAST_PROMO_END_MS
  ) {
    return ULTRAFAST_PROMO_PRICE_MULTIPLIER;
  }
  return tierPriceMultipliers?.[model] ?? null;
}

function pricingModelId(modelId: string): string {
  return (
    modelId === "gpt-5.6"
      ? "gpt-5.6-sol"
      : modelId === "codex-auto-review"
        ? "gpt-5.4"
        : modelId
  );
}

function rawUsageToTotals(usage: RawUsage): UsageTotals {
  const { inputTokens, cacheReadInputTokens, cacheWriteInputTokens } = resolveCodexInputBreakdown(usage);

  return {
    inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadInputTokens,
    cacheWriteInputTokens,
    cacheWrite5mInputTokens: cacheWriteInputTokens,
    cacheWrite1hInputTokens: 0,
    reasoningOutputTokens: usage.reasoningOutputTokens,
    totalTokens: inputTokens + cacheReadInputTokens + cacheWriteInputTokens + usage.outputTokens,
    estimatedCredits: 0,
    eventCount: 0
  };
}

function resolveCodexInputBreakdown(usage: RawUsage): {
  inputTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
} {
  const cacheReadInputTokens = Math.min(Math.max(0, usage.cachedInputTokens), usage.inputTokens);
  const inputAfterCacheRead = Math.max(0, usage.inputTokens - cacheReadInputTokens);
  const cacheWriteInputTokens = Math.min(Math.max(0, usage.cacheWriteInputTokens), inputAfterCacheRead);
  return {
    inputTokens: Math.max(0, inputAfterCacheRead - cacheWriteInputTokens),
    cacheReadInputTokens,
    cacheWriteInputTokens
  };
}

function createUsageTotalsForModel(
  modelId: string,
  usage: RawUsage,
  knownModels: Map<string, CodexModelMetadata>,
  pricing: Map<string, ModelPricing>,
  priceMultiplier: number | null
): UsageTotals {
  const resolvedModelId = modelId || "unknown";
  const deltaTotals = rawUsageToTotals(usage);
  const estimatedCredits = creditsFor(resolvedModelId, usage, pricing, priceMultiplier);
  deltaTotals.estimatedCredits = estimatedCredits ?? 0;
  deltaTotals.eventCount = 1;
  if (estimatedCredits === undefined && !isAssumedZeroRatedCodexModel(resolvedModelId, knownModels)) {
    deltaTotals.estimatedCreditsStatus = "unavailable";
  }
  return deltaTotals;
}

function addModelUsage(byModel: Map<string, UsageTotals>, modelId: string, deltaTotals: UsageTotals): void {
  const resolvedModelId = modelId || "unknown";
  const totals = byModel.get(resolvedModelId) ?? createEmptyUsageTotals();
  addUsageTotals(totals, deltaTotals);
  byModel.set(resolvedModelId, totals);
}

function isHiddenCodexModel(modelId: string, knownModels: Map<string, CodexModelMetadata>): boolean {
  return knownModels.get(modelId)?.visibility === "hide";
}

function isAssumedZeroRatedCodexModel(modelId: string, knownModels: Map<string, CodexModelMetadata>): boolean {
  // Synthetic bookkeeping rows carry no billable model call. Other hidden
  // models are not assumed free: Codex auto-review is mapped to GPT-5.4 above,
  // and an unknown hidden model must make the estimate explicitly unavailable.
  return modelId === "<synthetic>" && isHiddenCodexModel(modelId, knownModels);
}

function isSessionFile(name: string, siblingNames: Set<string>): boolean {
  const plainName = path.basename(name, COMPRESSED_ROLLOUT_SUFFIX);
  return plainName.endsWith(ROLLOUT_SUFFIX) && (plainName === name || !siblingNames.has(plainName));
}

async function* walkSessionFiles(directory: string): AsyncGenerator<string> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }

  const names = new Set(entries.map((entry) => entry.name));
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      yield* walkSessionFiles(fullPath);
    } else if (entry.isFile() && isSessionFile(entry.name, names)) {
      yield fullPath;
    }
  }
}

function readSessionLines(filePath: string): AsyncGenerator<string> {
  return readJsonlLines(filePath.endsWith(COMPRESSED_ROLLOUT_SUFFIX) ? readZstdFrames(filePath) : fs.createReadStream(filePath));
}

async function* readZstdFrames(filePath: string): AsyncGenerator<Buffer> {
  const compressed = await fs.promises.readFile(filePath);
  try {
    for (let offset = 0; offset < compressed.length; ) {
      const decompressor = zlib.createZstdDecompress();
      yield* decompressor.end(compressed.subarray(offset));
      offset += decompressor.bytesWritten;
    }
  } catch {
    return;
  }
}

async function parseSessionFile(
  filePath: string
): Promise<{ events: CodexUsageEvent[]; linesRead: number; tokenEvents: number; malformedLines: number }> {
  const lineReader = readSessionLines(filePath);
  const events: CodexUsageEvent[] = [];
  let accountId: string | undefined;
  let currentModel = "unknown";
  let currentServiceTier: string | undefined;
  let pendingUsageRecord:
    | { modelId: string; usage: RawUsage; eventTimeMs: number; serviceTier?: string }
    | undefined;
  let firstSessionMetadataSeen = false;
  let forkStartedAtMs: number | null = null;
  let isOwnForkHistory = true;
  let linesRead = 0;
  let tokenEvents = 0;
  let malformedLines = 0;
  let pendingWebSearchCalls = 0;
  let lastSeenTimestampMs = 0;

  const recordUsage = (
    modelId: string,
    usage: RawUsage,
    eventTimeMs: number,
    rateLimits: Record<string, unknown> | null = null,
    serviceTier = currentServiceTier
  ): void => {
    const webSearchCalls = pendingWebSearchCalls;
    pendingWebSearchCalls = 0;
    // Current-format-only policy: without the applied tier the exact cost is
    // unknowable. Silently ignore the event instead of guessing Standard or
    // carrying compatibility warnings for legacy rollout formats.
    if (!serviceTier) {
      return;
    }
    if (!hasCountedRawUsage(usage) && webSearchCalls === 0) {
      return;
    }

    const resolvedModelId = modelId || "unknown";
    tokenEvents += 1;
    events.push({
      accountId,
      modelId: resolvedModelId,
      usage,
      eventTimeMs,
      rateLimits,
      serviceTier,
      webSearchCalls
    });
  };

  const flushPendingUsageRecord = (): void => {
    if (!pendingUsageRecord) {
      return;
    }
    recordUsage(
      pendingUsageRecord.modelId,
      pendingUsageRecord.usage,
      pendingUsageRecord.eventTimeMs,
      null,
      pendingUsageRecord.serviceTier
    );
    pendingUsageRecord = undefined;
  };

  for await (const line of lineReader) {
    linesRead += 1;
    if (!line.trim()) {
      continue;
    }

    let payloadObject: Record<string, unknown>;
    try {
      payloadObject = JSON.parse(line) as Record<string, unknown>;
    } catch {
      malformedLines += 1;
      continue;
    }
    const parsedTimestampMs = Date.parse(String(payloadObject.timestamp ?? ""));
    if (Number.isFinite(parsedTimestampMs)) {
      lastSeenTimestampMs = parsedTimestampMs;
    }

    if (payloadObject.type === "session_meta" && !firstSessionMetadataSeen) {
      firstSessionMetadataSeen = true;
      const payload = asRecord(payloadObject.payload);
      accountId = payload?.account_scoped === true && typeof payload.creator_account_id === "string" ? payload.creator_account_id : undefined;
      const sessionStartedAtMs = parseSortableCodexIdTimestamp(payload?.id);
      if (typeof payload?.forked_from_id === "string" && sessionStartedAtMs !== null) {
        forkStartedAtMs = sessionStartedAtMs;
        isOwnForkHistory = false;
      }
      continue;
    }

    if (payloadObject.type === "turn_context") {
      const payload = asRecord(payloadObject.payload);
      const turnStartedAtMs = parseSortableCodexIdTimestamp(payload?.turn_id);
      if (forkStartedAtMs !== null && turnStartedAtMs !== null && turnStartedAtMs < forkStartedAtMs) {
        continue;
      }
      if (!isOwnForkHistory) {
        if (forkStartedAtMs !== null && turnStartedAtMs === null) {
          continue;
        }
        isOwnForkHistory = true;
      }

      flushPendingUsageRecord();
      const collaborationMode = asRecord(payload?.collaboration_mode);
      const settings = asRecord(collaborationMode?.settings);
      currentModel = String(payload?.model ?? settings?.model ?? currentModel);
      continue;
    }

    // A fork inherits the latest thread settings from its parent history. Keep
    // tracking those settings while skipping the inherited usage itself, so a
    // child request is priced with the tier that was actually in force.
    if (payloadObject.type === "event_msg") {
      const payload = asRecord(payloadObject.payload);
      if (payload?.type === "thread_settings_applied") {
        // Compacted/background sessions can begin with a cumulative usage
        // snapshot before their first model and tier settings. Flush it while
        // the captured settings are still incomplete so the current-contract
        // guard below ignores it instead of attributing it to "unknown" with
        // settings that arrived later.
        flushPendingUsageRecord();
        const threadSettings = asRecord(payload.thread_settings);
        if (typeof threadSettings?.model === "string" && threadSettings.model.trim()) {
          currentModel = threadSettings.model;
        }
        if (typeof threadSettings?.service_tier === "string" && threadSettings.service_tier.trim()) {
          currentServiceTier = threadSettings.service_tier;
        }
        continue;
      }
    }

    if (!isOwnForkHistory) {
      continue;
    }

    if (payloadObject.type === "token_usage_record") {
      flushPendingUsageRecord();
      const payload = asRecord(payloadObject.payload);
      const usage = normalizeRawUsage(payload?.usage);
      if (hasCountedRawUsage(usage)) {
        pendingUsageRecord = {
          modelId: currentModel || "unknown",
          usage,
          eventTimeMs: Date.parse(String(payloadObject.timestamp ?? "")),
          serviceTier: currentServiceTier
        };
      }
      continue;
    }

    if (payloadObject.type !== "event_msg") {
      continue;
    }

    const payload = asRecord(payloadObject.payload);
    if (payload?.type === "web_search_end") {
      pendingWebSearchCalls += 1;
      continue;
    }
    if (payload?.type !== "token_count") {
      continue;
    }

    const eventTimeMs = Date.parse(String(payloadObject.timestamp ?? ""));
    const rateLimits = asRecord(payload.rate_limits);

    if (pendingUsageRecord) {
      const pending = pendingUsageRecord;
      pendingUsageRecord = undefined;
      recordUsage(pending.modelId, pending.usage, pending.eventTimeMs, rateLimits, pending.serviceTier);
    }
  }

  flushPendingUsageRecord();
  if (pendingWebSearchCalls > 0) {
    recordUsage(currentModel, createEmptyRawUsage(), lastSeenTimestampMs);
  }

  return { events, linesRead, tokenEvents, malformedLines };
}

function hasCountedRawUsage(usage: RawUsage): boolean {
  return (
    usage.inputTokens > 0 ||
    usage.cachedInputTokens > 0 ||
    usage.cacheWriteInputTokens > 0 ||
    usage.outputTokens > 0 ||
    usage.reasoningOutputTokens > 0
  );
}

function parseSortableCodexIdTimestamp(value: unknown): number | null {
  if (typeof value !== "string") {
    return null;
  }

  const timestampHex = value.replace(/-/g, "").slice(0, 12);
  if (!/^[0-9a-f]{12}$/i.test(timestampHex)) {
    return null;
  }

  const timestamp = Number.parseInt(timestampHex, 16);
  return Number.isFinite(timestamp) ? timestamp : null;
}
