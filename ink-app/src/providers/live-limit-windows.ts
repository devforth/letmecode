import {
  sumServiceTierUsage,
  sumUsageTotals,
  type LimitWindowRow,
  type LimitWindowScope,
  type ServiceTierUsageRow,
  type UsageTotals
} from "./contract.js";
import { writeLimitSamples, type LimitSample } from "./live-limit-samples.js";

const PERCENT_PRECISION_SCALE = 10;

export type LiveLimitWindow = {
  window: LimitWindowRow;
  baseline: LimitSample | undefined;
  sample: LimitSample;
};

type LiveLimitEvent = {
  timestampMs: number;
  totals: UsageTotals;
};

export function toUtcIso(value: number): string {
  return new Date(value).toISOString().replace(".000Z", "Z");
}

export function createLimitSample(planId: string, limitId: string, resetsAt: string, now: Date, percent: number): LimitSample {
  return {
    planId,
    limitId,
    resetsAt: toUtcIso(Math.round(Date.parse(resetsAt) / 60_000) * 60_000),
    sampledAt: toUtcIso(now.getTime()),
    percent
  };
}

export function buildLiveLimitWindow<Event extends LiveLimitEvent>(options: {
  previousSamples: LimitSample[];
  sample: LimitSample;
  scope: LimitWindowScope;
  modelType: string | undefined;
  windowMinutes: number;
  events: Event[];
  toServiceTierUsage: (event: Event) => ServiceTierUsageRow;
}): LiveLimitWindow {
  const { sample } = options;
  const baseline = options.previousSamples.find(
    (previous) =>
      previous.planId === sample.planId &&
      previous.limitId === sample.limitId &&
      previous.resetsAt === sample.resetsAt
  );
  const windowStartMs = Date.parse(sample.resetsAt) - options.windowMinutes * 60_000;
  const pairedFromMs = baseline ? Date.parse(baseline.sampledAt) : windowStartMs;
  const sampledAtMs = Date.parse(sample.sampledAt);
  const basePercent = baseline?.percent ?? 0;
  const pairedEvents = options.events.filter((event) => event.timestampMs > pairedFromMs && event.timestampMs <= sampledAtMs);
  const totals = sumUsageTotals(pairedEvents.map((event) => event.totals));
  const usedPercent = Math.round((sample.percent - basePercent) * PERCENT_PRECISION_SCALE) / PERCENT_PRECISION_SCALE;

  return {
    window: {
      scope: options.scope,
      planType: sample.planId,
      limitId: sample.limitId,
      modelType: options.modelType,
      windowMinutes: options.windowMinutes,
      startTimeUtcIso: toUtcIso(windowStartMs),
      endTimeUtcIso: sample.resetsAt,
      firstSeenUtcIso: toUtcIso(pairedFromMs),
      lastSeenUtcIso: sample.sampledAt,
      minUsedPercent: basePercent,
      maxUsedPercent: sample.percent,
      measuredUsedPercent: usedPercent > 0 && totals.estimatedCredits > 0 ? usedPercent : null,
      pairedUsageStartUtcIso: baseline?.sampledAt,
      totals,
      modelUsage: sumServiceTierUsage(pairedEvents.map(options.toServiceTierUsage)),
      eventCount: totals.eventCount
    },
    baseline,
    sample
  };
}

export function saveLiveLimitBaselines(
  root: string,
  providerId: string,
  windows: LiveLimitWindow[]
): (reportedWindows: LimitWindowRow[]) => Promise<void> {
  return (reportedWindows) =>
    writeLimitSamples(
      root,
      providerId,
      windows.flatMap((entry) => nextLimitBaseline(entry, reportedWindows.includes(entry.window)) ?? [])
    );
}

function nextLimitBaseline({ window, baseline, sample }: LiveLimitWindow, reported: boolean): LimitSample | undefined {
  if (baseline?.percent === sample.percent) {
    return baseline;
  }

  const awaitingReport = sample.percent > (baseline?.percent ?? 0) && window.eventCount > 0;
  return reported || !awaitingReport ? sample : baseline;
}
