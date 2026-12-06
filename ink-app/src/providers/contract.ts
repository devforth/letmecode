export type UsageValueStatus = "known" | "unavailable";

export type UsageTotals = {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
  cacheWrite5mInputTokens: number;
  cacheWrite1hInputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  estimatedCredits: number;
  eventCount: number;
  cacheReadStatus?: UsageValueStatus;
  cacheWriteStatus?: UsageValueStatus;
  estimatedCreditsStatus?: UsageValueStatus;
};

export type ModelUsageRow = {
  modelId: string;
  totals: UsageTotals;
};

export type ServiceTierUsageRow = ModelUsageRow & {
  serviceTier: string;
  priceMultiplier: number | null;
};

export const STANDARD_SERVICE_TIER = "standard";

export type DailyUsageRow = {
  dayKey: string;
  firstEventUtcIso: string | null;
  lastEventUtcIso: string | null;
  distinctModels: string[];
  distinctPlanTypes: string[];
  totals: UsageTotals;
};

export type LimitWindowScope = "primary" | "secondary";

export type LimitWindowRow = {
  scope: LimitWindowScope;
  planType: string;
  limitId: string;
  modelType?: string;
  windowMinutes: number;
  startTimeUtcIso: string;
  endTimeUtcIso: string;
  firstSeenUtcIso: string;
  lastSeenUtcIso: string;
  minUsedPercent: number;
  maxUsedPercent: number;
  /**
   * Percentage represented by `totals`/`modelUsage`, rather than the provider's
   * cumulative percentage at the time it was sampled. `null` means that the
   * local token data could not be paired with a percentage interval.
   */
  measuredUsedPercent?: number | null;
  usedExhausted?: boolean;
  pairedUsageStartUtcIso?: string;
  totals: UsageTotals;
  modelUsage: ServiceTierUsageRow[];
  eventCount: number;
  userIdHash?: string | null;
};

export type ProviderSummary = {
  filesScanned: number;
  linesRead: number;
  tokenEvents: number;
  totals: UsageTotals;
  distinctModels: string[];
  distinctPlanTypes: string[];
  rootLabel: string;
  rootPath: string;
};

export type ProviderAnalytics = {
  agentName: string;
  userIdHash: string | null;
  reportMetadata?: Record<string, unknown>;
};

export type ProviderTraceLogger = {
  log(message: string): void;
};

export type ProviderStats = {
  providerId: string;
  providerLabel: string;
  summary: ProviderSummary;
  modelUsage: ModelUsageRow[];
  dayUsage: DailyUsageRow[];
  primaryLimitWindows: LimitWindowRow[];
  secondaryLimitWindows: LimitWindowRow[];
  warnings: string[];
  limitsFailed?: boolean;
  saveLimitBaselines?: (reportedWindows: LimitWindowRow[]) => Promise<void>;
  analytics?: ProviderAnalytics;
};

export type ProviderStatsOptions = {
  verbose?: boolean;
  traceLogger?: ProviderTraceLogger;
};

export abstract class UsageProviderBase {
  public readonly id: string;
  public readonly label: string;

  protected constructor(id: string, label: string) {
    this.id = id;
    this.label = label;
  }

  abstract getStats(options?: ProviderStatsOptions): Promise<ProviderStats>;
}

export function createEmptyUsageTotals(): UsageTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    cacheWrite5mInputTokens: 0,
    cacheWrite1hInputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
    estimatedCredits: 0,
    eventCount: 0
  };
}

export function cloneUsageTotals(totals: UsageTotals): UsageTotals {
  return { ...totals };
}

export function addUsageTotals(target: UsageTotals, source: UsageTotals): void {
  target.inputTokens += source.inputTokens;
  target.outputTokens += source.outputTokens;
  target.cacheReadInputTokens += source.cacheReadInputTokens;
  target.cacheWriteInputTokens += source.cacheWriteInputTokens;
  target.cacheWrite5mInputTokens += source.cacheWrite5mInputTokens;
  target.cacheWrite1hInputTokens += source.cacheWrite1hInputTokens;
  target.reasoningOutputTokens += source.reasoningOutputTokens;
  target.totalTokens += source.totalTokens;
  target.estimatedCredits += source.estimatedCredits;
  target.eventCount += source.eventCount;
  if (source.cacheReadStatus === "unavailable") {
    target.cacheReadStatus = "unavailable";
  }
  if (source.cacheWriteStatus === "unavailable") {
    target.cacheWriteStatus = "unavailable";
  }
  if (source.estimatedCreditsStatus === "unavailable") {
    target.estimatedCreditsStatus = "unavailable";
  }
}

export function sumUsageTotals(rows: UsageTotals[]): UsageTotals {
  const totals = createEmptyUsageTotals();
  for (const row of rows) {
    addUsageTotals(totals, row);
  }

  return totals;
}

export function standardServiceTierUsage(row: ModelUsageRow): ServiceTierUsageRow {
  return { ...row, serviceTier: STANDARD_SERVICE_TIER, priceMultiplier: 1 };
}

export function sumServiceTierUsage(rows: ServiceTierUsageRow[]): ServiceTierUsageRow[] {
  const byServiceTier = new Map<string, ServiceTierUsageRow>();
  for (const row of rows) {
    const key = JSON.stringify([row.modelId, row.serviceTier]);
    const existing = byServiceTier.get(key);
    if (existing) {
      existing.priceMultiplier = mergePriceMultipliers(existing, row);
      addUsageTotals(existing.totals, row.totals);
    } else {
      byServiceTier.set(key, { ...row, totals: cloneUsageTotals(row.totals) });
    }
  }

  return [...byServiceTier.values()].sort((left, right) => right.totals.estimatedCredits - left.totals.estimatedCredits);
}

function mergePriceMultipliers(left: ServiceTierUsageRow, right: ServiceTierUsageRow): number | null {
  if (left.priceMultiplier === null || right.priceMultiplier === null) {
    return null;
  }
  if (left.priceMultiplier === right.priceMultiplier) {
    return left.priceMultiplier;
  }
  const credits = left.totals.estimatedCredits + right.totals.estimatedCredits;
  return credits / (left.totals.estimatedCredits / left.priceMultiplier + right.totals.estimatedCredits / right.priceMultiplier);
}

export function unpricedServiceTierWarning(windows: LimitWindowRow[]): string | undefined {
  const unpriced = new Set(
    windows
      .flatMap((window) => window.modelUsage)
      .filter((row) => row.priceMultiplier === null)
      .map((row) => `${row.modelId} ${row.serviceTier}`)
  );
  return unpriced.size > 0
    ? `No official price multiplier for: ${[...unpriced].join(", ")}. Limit windows with this usage are not reported.`
    : undefined;
}
