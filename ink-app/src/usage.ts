import os from "node:os";
import path from "node:path";
import {
  createParsedUsageEventAccumulator,
  loadParsedClaudeSessionFiles,
  recordParsedUsageEvent,
  resolveClaudeSessionsRoots,
  speedPriceMultiplier,
  usageToTotals
} from "./providers/claude.js";
import {
  createUsageTotalsForModel,
  eventPriceMultiplier,
  hasCountedRawUsage,
  parseSessionFile,
  pricingModelId,
  readCodexModelMetadata,
  walkSessionFiles
} from "./providers/codex.js";
import type { UsageTotals } from "./providers/contract.js";
import { readLocalHomes, readWslWindowsHome } from "./providers/local-homes.js";
import { fetchModelPricing, type ModelPricing, type ModelPricingSource } from "./providers/pricing.js";

const CREDITS_PER_USD = 100;

export type UsageEvent = {
  time: string;
  agent: "claude" | "codex";
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number | null;
};

export type UsageOptions = {
  from: Date;
  to: Date;
  root?: string;
};

type UsagePeriod = {
  homes: string[];
  root: string;
  isInPeriod: (timeMs: number) => boolean;
  warnings: string[];
};

export async function getUsage({ from, to, root = os.homedir() }: UsageOptions): Promise<{ events: UsageEvent[]; warnings: string[] }> {
  const warnings: string[] = [];
  const period: UsagePeriod = {
    homes: await readLocalHomes(root, readWslWindowsHome, warnings, "agent sessions"),
    root,
    isInPeriod: (timeMs) => timeMs >= from.getTime() && timeMs < to.getTime(),
    warnings
  };
  const events = [...(await readClaudeUsage(period)), ...(await readCodexUsage(period))];
  return { events: events.sort((left, right) => left.time.localeCompare(right.time)), warnings };
}

async function readClaudeUsage({ homes, isInPeriod, warnings }: UsagePeriod): Promise<UsageEvent[]> {
  const parsedEvents = createParsedUsageEventAccumulator();
  for (const { rootPath } of await resolveClaudeSessionsRoots(homes)) {
    for (const file of await loadParsedClaudeSessionFiles(rootPath)) {
      for (const event of file.events) {
        recordParsedUsageEvent(parsedEvents, event);
      }
    }
  }

  const events = [...new Set(parsedEvents.keyedEvents.values())].filter((event) => isInPeriod(event.timestampMs));
  const pricing = await readPricing(events.map((event) => event.modelId), "claude_code", warnings);
  return events.map((event) => {
    const priceMultiplier = speedPriceMultiplier(pricing.get(event.modelId), event);
    return toUsageEvent("claude", event.timestampMs, event.modelId, usageToTotals(event.modelId, event.usage, pricing, priceMultiplier));
  });
}

async function readCodexUsage({ homes, root, isInPeriod, warnings }: UsagePeriod): Promise<UsageEvent[]> {
  const sessionFileCopies = new Map<string, string[]>();
  for (const home of homes) {
    for (const directory of ["sessions", "archived_sessions"]) {
      for await (const file of walkSessionFiles(path.join(home, ".codex", directory))) {
        const sessionFileId = path.basename(file, ".zst");
        sessionFileCopies.set(sessionFileId, [...(sessionFileCopies.get(sessionFileId) ?? []), file]);
      }
    }
  }

  const sessionEvents: Awaited<ReturnType<typeof parseSessionFile>>["events"] = [];
  for (const copies of sessionFileCopies.values()) {
    const parsedCopies = await Promise.all(copies.map(parseSessionFile));
    const session = parsedCopies.reduce((longest, copy) => (copy.linesRead > longest.linesRead ? copy : longest));
    sessionEvents.push(...session.events);
  }

  const events = sessionEvents.filter((event) => isInPeriod(event.eventTimeMs));
  const knownModels = await readCodexModelMetadata(root);
  const pricing = await readPricing(events.map((event) => pricingModelId(event.modelId)), "codex", warnings);
  return events.map((event) => {
    const planType = typeof event.rateLimits?.plan_type === "string" ? event.rateLimits.plan_type : undefined;
    const totals = createUsageTotalsForModel(event.modelId, event.usage, knownModels, pricing, eventPriceMultiplier(event, planType, pricing));
    totals.estimatedCredits += event.webSearchCalls;
    if (!hasCountedRawUsage(event.usage)) {
      totals.estimatedCreditsStatus = "known";
    }
    return toUsageEvent("codex", event.eventTimeMs, event.modelId, totals);
  });
}

async function readPricing(modelIds: string[], source: ModelPricingSource, warnings: string[]): Promise<Map<string, ModelPricing>> {
  try {
    return await fetchModelPricing(modelIds, source);
  } catch (error) {
    warnings.push(`Model pricing API is unavailable: ${error instanceof Error ? error.message : String(error)}.`);
    return new Map();
  }
}

function toUsageEvent(agent: UsageEvent["agent"], timeMs: number, model: string, totals: UsageTotals): UsageEvent {
  return {
    time: new Date(timeMs).toISOString(),
    agent,
    model,
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    cacheReadTokens: totals.cacheReadInputTokens,
    cacheWriteTokens: totals.cacheWriteInputTokens,
    costUsd: totals.estimatedCreditsStatus === "unavailable" ? null : totals.estimatedCredits / CREDITS_PER_USD
  };
}
