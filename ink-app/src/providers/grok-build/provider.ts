import os from "node:os";
import path from "node:path";
import {
  UsageProviderBase,
  standardServiceTierUsage,
  sumServiceTierUsage,
  sumUsageTotals,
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
import { fetchModelPricing, modelCostCredits, type ModelPricing } from "../pricing.js";
import { parseGrokPlanUsage, readGrokUserId, runGrokUsageCommand } from "./account.js";
import { grokTurnUsages, readGrokUsageFiles, type GrokModelUsage } from "./usage-files.js";

const GROK_LIMIT_ID = "monthly";

export type GrokBuildUsageProviderOptions = {
  root?: string;
  readWindowsHome?: ReadWindowsHome;
  readUsageCommandOutput?: () => Promise<string>;
  now?: () => Date;
};

type GrokUsageEvent = {
  timestampMs: number;
  modelId: string;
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

    const events = turnUsages.map<GrokUsageEvent>(({ timestampMs, modelId, usage }) => ({
      timestampMs,
      modelId,
      totals: toUsageTotals(usage, pricing.get(modelId))
    }));
    const modelUsage = sumServiceTierUsage(events.map(toServiceTierUsage));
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
        ? await this.readLiveLimit(events, now).catch((error: unknown) => {
            warnings.push(`Grok Build plan limits are unavailable: ${error instanceof Error ? error.message : String(error)}.`);
            limitsFailed = true;
            return undefined;
          })
        : undefined;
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
      limitsFailed,
      saveLimitBaselines: live ? saveLiveLimitBaselines(this.root, this.id, [live]) : undefined,
      analytics: {
        agentName,
        userIdHash: buildUserIdHash([agentName, userId])
      }
    };
  }

  private async readLiveLimit(events: GrokUsageEvent[], now: Date): Promise<LiveLimitWindow> {
    const usage = parseGrokPlanUsage(await this.readUsageCommandOutput());
    const sample = createLimitSample(usage.plan, GROK_LIMIT_ID, usage.resetsAt, now, usage.usedPercent);
    const resetsAt = new Date(sample.resetsAt);
    return buildLiveLimitWindow({
      previousSamples: await readLimitSamples(this.root, this.id),
      sample,
      scope: "primary",
      modelType: undefined,
      windowMinutes: (resetsAt.getTime() - subtractOneUtcCalendarMonth(resetsAt).getTime()) / 60_000,
      events,
      toServiceTierUsage
    });
  }
}

function toUsageTotals(usage: GrokModelUsage, pricing: ModelPricing | undefined): UsageTotals {
  const inputTokens = usage.inputTokens - usage.cachedReadTokens - usage.cacheCreationTokens;
  const callCredits = modelCostCredits(pricing, {
    inputTokens: inputTokens / usage.modelCalls,
    outputTokens: usage.outputTokens / usage.modelCalls,
    cacheReadInputTokens: usage.cachedReadTokens / usage.modelCalls,
    cacheWrite5mInputTokens: usage.cacheCreationTokens / usage.modelCalls,
    cacheWrite1hInputTokens: 0
  });

  return {
    inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadInputTokens: usage.cachedReadTokens,
    cacheWriteInputTokens: usage.cacheCreationTokens,
    cacheWrite5mInputTokens: usage.cacheCreationTokens,
    cacheWrite1hInputTokens: 0,
    reasoningOutputTokens: usage.reasoningTokens,
    totalTokens: usage.totalTokens,
    estimatedCredits: (callCredits ?? 0) * usage.modelCalls,
    eventCount: 1,
    estimatedCreditsStatus: callCredits === undefined ? "unavailable" : "known"
  };
}

function toServiceTierUsage({ modelId, totals }: GrokUsageEvent): ServiceTierUsageRow {
  return standardServiceTierUsage({ modelId, totals });
}
