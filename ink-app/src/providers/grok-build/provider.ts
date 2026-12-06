import os from "node:os";
import path from "node:path";
import {
  STANDARD_SERVICE_TIER,
  UsageProviderBase,
  standardServiceTierUsage,
  sumServiceTierUsage,
  sumUsageTotals,
  unpricedServiceTierWarning,
  type ProviderStats,
  type ProviderStatsOptions,
  type ServiceTierUsageRow,
  type UsageTotals
} from "../contract.js";
import { buildUserIdHash, normalizeAnalyticsAgentName } from "../analytics-identity.js";
import { addDailyUsage, buildDailyUsageRows, createDailyUsageAggregates } from "../daily.js";
import { subtractOneUtcCalendarMonth } from "../limits.js";
import { readLimitSamples } from "../live-limit-samples.js";
import {
  buildLiveLimitWindow,
  createLimitSample,
  saveLiveLimitBaselines,
  type LiveLimitWindow
} from "../live-limit-windows.js";
import { readLocalHomes, type ReadWindowsHome } from "../local-homes.js";
import { fetchModelPricing, modelCostCredits, serviceTierPriceMultiplier, type ModelPricing } from "../pricing.js";
import { GROK_WEEKLY_PERIOD, parseGrokPlanUsage, readGrokUserId, runGrokUsageCommand } from "./account.js";
import { grokTurnUsages, readGrokUsageFiles, type GrokModelUsage, type GrokTurnUsage } from "./usage-files.js";
import { readUsageLimitRefusalsMs } from "./usage-limit-refusals.js";

const GROK_MONTHLY_LIMIT_ID = "monthly";
const GROK_WEEK_MINUTES = 7 * 24 * 60;

export type GrokBuildUsageProviderOptions = {
  root?: string;
  readWindowsHome?: ReadWindowsHome;
  readUsageCommandOutput?: () => Promise<string>;
  now?: () => Date;
};

type GrokUsageEvent = {
  timestampMs: number;
  modelId: string;
  serviceTier: string;
  priceMultiplier: number | null;
  totals: UsageTotals;
};

export class GrokBuildUsageProvider extends UsageProviderBase {
  private readonly root: string;
  private readonly readWindowsHome: ReadWindowsHome;
  private readonly readUsageCommandOutput: () => Promise<string>;
  private readonly now: () => Date;

  constructor(options: GrokBuildUsageProviderOptions = {}) {
    super("grok-build", "Grok Build (Cursor)");
    this.root = path.resolve(options.root ?? os.homedir());
    this.readWindowsHome = options.readWindowsHome ?? (async () => undefined);
    this.readUsageCommandOutput = options.readUsageCommandOutput ?? (() => runGrokUsageCommand(this.root));
    this.now = options.now ?? (() => new Date());
  }

  async getStats(_options: ProviderStatsOptions = {}): Promise<ProviderStats> {
    const now = this.now();
    const warnings: string[] = [];
    const grokRoots = (await readLocalHomes(this.root, this.readWindowsHome, warnings, "Grok Build sessions")).map((home) =>
      path.join(home, ".grok")
    );
    const files = (await Promise.all(grokRoots.map((grokRoot) => readGrokUsageFiles(grokRoot, warnings)))).flat();
    const turnUsages = files.flatMap(grokTurnUsages);
    let pricing = new Map<string, ModelPricing>();
    try {
      pricing = await fetchModelPricing(turnUsages.map((turn) => turn.modelId), "grok_build");
    } catch {
      warnings.push("Model pricing API is unavailable.");
    }

    const events = turnUsages.map((turn) => toUsageEvent(turn, pricing.get(turn.modelId)));
    const modelUsage = sumServiceTierUsage(events.map(({ modelId, totals }) => standardServiceTierUsage({ modelId, totals })));
    const byDay = createDailyUsageAggregates();
    for (const event of events) {
      addDailyUsage(byDay, event.timestampMs, event.modelId, undefined, event.totals);
    }

    const unpricedModels = modelUsage
      .filter((row) => row.totals.estimatedCreditsStatus === "unavailable")
      .map((row) => row.modelId);
    if (unpricedModels.length > 0) {
      warnings.push(`No complete API-equivalent pricing returned for: ${unpricedModels.join(", ")}.`);
    }

    if (files.length === 0) {
      warnings.push(`No Grok Build session files found under ${grokRoots.join(", ")}.`);
    }

    const userId = await readGrokUserId(this.root);
    let limitsFailed = false;
    const live =
      files.length > 0 && userId
        ? await this.readLiveLimit(events, grokRoots, now).catch((error: unknown) => {
            warnings.push(`Grok Build plan limits are unavailable: ${error instanceof Error ? error.message : String(error)}.`);
            limitsFailed = true;
            return undefined;
          })
        : undefined;
    const unpricedServiceTiers = unpricedServiceTierWarning(live ? [live.window] : []);
    if (unpricedServiceTiers) {
      warnings.push(unpricedServiceTiers);
    }
    const agentName = normalizeAnalyticsAgentName(this.label);

    return {
      providerId: this.id,
      providerLabel: this.label,
      summary: {
        filesScanned: files.length,
        linesRead: 0,
        tokenEvents: events.length,
        totals: sumUsageTotals(events.map((event) => event.totals)),
        distinctModels: modelUsage.map((row) => row.modelId),
        distinctPlanTypes: live ? [live.sample.planId] : [],
        rootLabel: "~/.grok",
        rootPath: grokRoots.join(", ")
      },
      modelUsage,
      dayUsage: buildDailyUsageRows(byDay),
      primaryLimitWindows: live ? [live.window] : [],
      secondaryLimitWindows: [],
      warnings,
      limitsFailed: limitsFailed || unpricedServiceTiers !== undefined,
      saveLimitBaselines: live ? saveLiveLimitBaselines(this.root, this.id, [live]) : undefined,
      analytics: {
        agentName,
        userIdHash: buildUserIdHash([agentName, userId]),
        reportMetadata: live && {
          limits: [{ kind: live.sample.limitId, percent: live.sample.percent, resets_at: live.sample.resetsAt }]
        }
      }
    };
  }

  private async readLiveLimit(events: GrokUsageEvent[], grokRoots: string[], now: Date): Promise<LiveLimitWindow> {
    const usage = parseGrokPlanUsage(await this.readUsageCommandOutput());
    const weekly = usage.period === GROK_WEEKLY_PERIOD;
    const sample = createLimitSample(
      usage.plan,
      weekly ? GROK_WEEKLY_PERIOD : GROK_MONTHLY_LIMIT_ID,
      usage.resetsAt,
      now,
      usage.usedPercent,
      usage.payAsYouGo.usedCents
    );
    const resetsAt = new Date(sample.resetsAt);
    return buildLiveLimitWindow({
      previousSamples: await readLimitSamples(this.root, this.id),
      sample,
      scope: "primary",
      modelType: undefined,
      windowMinutes: weekly ? GROK_WEEK_MINUTES : (resetsAt.getTime() - subtractOneUtcCalendarMonth(resetsAt).getTime()) / 60_000,
      events,
      usageLimitRefusalsMs: (await Promise.all(grokRoots.map(readUsageLimitRefusalsMs))).flat(),
      toServiceTierUsage
    });
  }
}

function toUsageEvent({ timestampMs, modelId, serviceTier, usage }: GrokTurnUsage, pricing: ModelPricing | undefined): GrokUsageEvent {
  const priceMultiplier =
    serviceTier === STANDARD_SERVICE_TIER
      ? 1
      : serviceTierPriceMultiplier(pricing, { serviceTier, eventTimeMs: timestampMs, inputTokens: usage.inputTokens / usage.modelCalls });
  return { timestampMs, modelId, serviceTier, priceMultiplier, totals: toUsageTotals(usage, pricing, priceMultiplier) };
}

function toUsageTotals(usage: GrokModelUsage, pricing: ModelPricing | undefined, priceMultiplier: number | null): UsageTotals {
  const inputTokens = usage.inputTokens - usage.cachedReadTokens - usage.cacheCreationTokens;
  const callCredits = modelCostCredits(pricing, {
    inputTokens: inputTokens / usage.modelCalls,
    outputTokens: usage.outputTokens / usage.modelCalls,
    cacheReadInputTokens: usage.cachedReadTokens / usage.modelCalls,
    cacheWrite5mInputTokens: usage.cacheCreationTokens / usage.modelCalls,
    cacheWrite1hInputTokens: 0
  });
  const credits = callCredits === undefined || priceMultiplier === null ? undefined : callCredits * priceMultiplier * usage.modelCalls;

  return {
    inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadInputTokens: usage.cachedReadTokens,
    cacheWriteInputTokens: usage.cacheCreationTokens,
    cacheWrite5mInputTokens: usage.cacheCreationTokens,
    cacheWrite1hInputTokens: 0,
    reasoningOutputTokens: usage.reasoningTokens,
    totalTokens: usage.totalTokens,
    estimatedCredits: credits ?? 0,
    eventCount: 1,
    estimatedCreditsStatus: credits === undefined ? "unavailable" : "known"
  };
}

function toServiceTierUsage({ modelId, serviceTier, priceMultiplier, totals }: GrokUsageEvent): ServiceTierUsageRow {
  return { modelId, serviceTier, priceMultiplier, totals };
}
