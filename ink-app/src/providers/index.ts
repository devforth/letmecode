import { ClaudeUsageProvider } from "./claude.js";
import { CodexUsageProvider } from "./codex.js";
import { CopilotUsageProvider } from "./copilot.js";
import { AntigravityUsageProvider } from "./antigravity.js";
import type { UsageProviderBase } from "./contract.js";
import { GrokBuildUsageProvider } from "./grok-build/provider.js";
import { readWslWindowsHome } from "./local-homes.js";

export function createProviders(): UsageProviderBase[] {
  return [
    new CodexUsageProvider({ readWindowsHome: readWslWindowsHome }),
    new ClaudeUsageProvider({ readWindowsHome: readWslWindowsHome }),
    new CopilotUsageProvider(),
    new AntigravityUsageProvider(),
    new GrokBuildUsageProvider({ readWindowsHome: readWslWindowsHome })
  ];
}

export { AntigravityUsageProvider } from "./antigravity.js";
export type {
  AntigravityQuotaEntry,
  AntigravityQuotaSnapshot,
  AntigravityUsageProviderOptions,
  AntigravityUsageRecord
} from "./antigravity.js";
export { ClaudeUsageProvider } from "./claude.js";
export { CodexUsageProvider } from "./codex.js";
export {
  CopilotUsageProvider,
  configureCopilotVsCodeLogging,
  getCopilotCliOtelEnv
} from "./copilot.js";
export type {
  CopilotVsCodeLoggingOptions,
  CopilotVsCodeLoggingResult
} from "./copilot.js";
export { UsageProviderBase } from "./contract.js";
export type {
  DailyUsageRow,
  LimitWindowRow,
  LimitWindowScope,
  ModelUsageRow,
  ProviderAnalytics,
  ProviderStats,
  ProviderStatsOptions,
  ProviderTraceLogger,
  ProviderSummary,
  ServiceTierUsageRow,
  UsageTotals
} from "./contract.js";
