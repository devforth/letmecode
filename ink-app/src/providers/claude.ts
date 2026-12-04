import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import {
  UsageProviderBase,
  addUsageTotals,
  createEmptyUsageTotals,
  sumUsageTotals,
  type LimitWindowRow,
  type ModelUsageRow,
  type ProviderStatsOptions,
  type ProviderStats,
  type ProviderTraceLogger,
  type UsageTotals
} from "./contract.js";
import { asRecord, numberOrZero } from "./limits.js";
import {
  readClaudeLimitSamples,
  writeClaudeLimitSamples,
  type ClaudeLimitSample
} from "./claude-limit-samples.js";
import {
  addDailyUsage,
  buildDailyUsageRows,
  createDailyUsageAggregates
} from "./daily.js";
import {
  fetchModelPricing,
  modelCostCredits,
  type ModelPricing
} from "./pricing.js";

const execFileAsync = promisify(execFile);
const EMPTY_MODEL_PRICING: ReadonlyMap<string, ModelPricing> = new Map();
const CLAUDE_FAST_MODE_PRICE_MULTIPLIER = 2;
const CLAUDE_PERCENT_PRECISION_SCALE = 10;
const CLAUDE_LIMIT_WINDOW_MINUTES: Record<string, number> = {
  session: 5 * 60,
  weekly_all: 7 * 24 * 60,
  weekly_scoped: 7 * 24 * 60
};
const CLAUDE_ORGANIZATION_TYPE_PREFIX = /^claude_/;
const SCOPED_MODEL_ONLY_SUFFIX = /\s+only$/;
const NON_SLUG_CHARACTERS = /[^a-z0-9]+/g;
const CLAUDE_GET_USAGE_REQUEST = `${JSON.stringify({ type: "control_request", request_id: "letmecode-usage", request: { subtype: "get_usage", skip_behaviors: true } })}\n`;

type ClaudeUsage = {
  inputTokens: number;
  cacheReadInputTokens: number;
  cacheCreation5mInputTokens: number;
  cacheCreation1hInputTokens: number;
  outputTokens: number;
  inferenceGeo: string;
  speed: string;
  webSearchRequests: number;
};

type ParseTotals = {
  filesScanned: number;
  linesRead: number;
  tokenEvents: number;
  malformedLines: number;
};

type ClaudeUsageProviderOptions = {
  root?: string;
  id?: string;
  label?: string;
  readUsageCommandOutput?: () => Promise<string>;
  now?: () => Date;
};

type ClaudeOauthAccount = {
  accountUuid: string;
  organizationUuid: string;
  emailAddress: string;
  organizationName: string;
  organizationType: string;
  organizationRateLimitTier: string;
  userRateLimitTier: string | null;
};

type ClaudeSessionOwner = Pick<ClaudeOauthAccount, "accountUuid" | "organizationUuid">;

type ClaudeUsageLimit = {
  kind: string;
  percent: number;
  percent_precise?: number;
  resets_at: string | null;
  scope?: { model?: { display_name: string } | null } | null;
};

type ClaudeUsageControlResponse = {
  type: string;
  response?: { response?: { rate_limits: { limits: ClaudeUsageLimit[] | null } | null } };
};

type ParsedUsageEvent = {
  sessionId: string;
  entrypoint: string;
  filePath: string;
  lineNumber: number;
  usageKeys: string[];
  usageSignature: string;
  timestampMs: number;
  modelId: string;
  usage: ClaudeUsage;
  totals: UsageTotals;
};

type ParsedClaudeSessionFile = {
  filePath: string;
  linesRead: number;
  malformedLines: number;
  events: ParsedUsageEvent[];
  owners: Array<[string, string]>;
};

type ParsedUsageEventAccumulator = {
  keyedEvents: Map<string, ParsedUsageEvent>;
  duplicateUsageKeys: number;
  duplicateUsageKeyCollisions: number;
};

type ClaudeSessionsRootCandidate = {
  rootLabel: string;
  rootPath: string;
};

export class ClaudeUsageProvider extends UsageProviderBase {
  private readonly root: string;
  private readonly readUsageCommandOutput: () => Promise<string>;
  private readonly now: () => Date;

  constructor(options: ClaudeUsageProviderOptions = {}) {
    super(options.id ?? "claude", options.label ?? "Claude");
    this.root = path.resolve(options.root ?? os.homedir());
    this.readUsageCommandOutput = options.readUsageCommandOutput ?? runClaudeUsageCommand;
    this.now = options.now ?? (() => new Date());
  }

  async getStats(options: ProviderStatsOptions = {}): Promise<ProviderStats> {
    const now = this.now();
    traceClaude(
      options.traceLogger,
      `Starting stats collection with root=${this.root} (aggregating all Claude entrypoints).`
    );
    const resolvedSessionsRoot = await resolveClaudeSessionsRoot(this.root, options.traceLogger);
    const sessionsRoot = resolvedSessionsRoot.rootPath;
    const agentName = normalizeAnalyticsAgentName(this.label);
    const account = await readClaudeOauthAccount(this.root);
    const byModel = new Map<string, UsageTotals>();
    const byDay = createDailyUsageAggregates();
    const warnings: string[] = [];
    const parsedEvents = createParsedUsageEventAccumulator();
    const parseTotals: ParseTotals = {
      filesScanned: 0,
      linesRead: 0,
      tokenEvents: 0,
      malformedLines: 0
    };

    const parsedSessionFiles = await loadParsedClaudeSessionFiles(sessionsRoot, options.traceLogger);
    traceClaude(
      options.traceLogger,
      `Loaded ${parsedSessionFiles.length} parsed session file(s) from ${sessionsRoot}.`
    );

    for (const file of parsedSessionFiles) {
      traceClaude(
        options.traceLogger,
        [
          `Session file ${describeSessionFilePath(sessionsRoot, file.filePath)}:`,
          `lines=${file.linesRead}`,
          `malformed=${file.malformedLines}`,
          `assistantUsageEvents=${file.events.length}`,
          `entrypoints=${summarizeEventCounts(file.events.map((event) => event.entrypoint || "<empty>"))}`,
          `models=${summarizeDistinctValues(file.events.map((event) => event.modelId || "unknown"))}`
        ].join(" ")
      );
      if (file.events.length === 0) {
        continue;
      }

      parseTotals.filesScanned += 1;
      parseTotals.linesRead += file.linesRead;
      parseTotals.malformedLines += file.malformedLines;

      for (const event of file.events) {
        recordParsedUsageEvent(parsedEvents, event);
      }
    }

    const selectedEvents = [
      ...new Set(parsedEvents.keyedEvents.values())
    ];
    traceClaude(
      options.traceLogger,
      [
        `Transcript selection summary: filesWithMatches=${parseTotals.filesScanned}/${parsedSessionFiles.length}`,
        `selectedEvents=${selectedEvents.length}`,
        `duplicateUsageKeys=${parsedEvents.duplicateUsageKeys}`,
        `duplicateUsageKeyCollisions=${parsedEvents.duplicateUsageKeyCollisions}`
      ].join(" ")
    );
    if (selectedEvents.length === 0 && parsedSessionFiles.length > 0) {
      traceClaude(
        options.traceLogger,
        "No assistant usage events were found in the parsed Claude session files."
      );
    }

    let pricing = new Map<string, ModelPricing>();
    try {
      pricing = await fetchModelPricing(
        selectedEvents
          .map((event) => event.modelId)
          .filter((modelId) => !isInternalClaudeModel(modelId)),
        "claude_code"
      );
    } catch {
      warnings.push("Model pricing API is unavailable.");
    }

    for (const event of selectedEvents) {
      event.totals = usageToTotals(event.modelId, event.usage, pricing);
      addModelUsage(byModel, event.modelId, event.totals);
      addDailyUsage(byDay, event.timestampMs, event.modelId, undefined, event.totals);
    }

    parseTotals.tokenEvents = selectedEvents.length;

    if (parseTotals.malformedLines > 0) {
      warnings.push(`Skipped ${parseTotals.malformedLines} malformed JSONL line(s).`);
    }

    if (options.verbose && parsedEvents.duplicateUsageKeys > 0) {
      warnings.push(`Collapsed ${parsedEvents.duplicateUsageKeys} duplicate Claude usage event(s) by request/message key.`);
    }

    if (options.verbose && parsedEvents.duplicateUsageKeyCollisions > 0) {
      warnings.push(
        `Detected ${parsedEvents.duplicateUsageKeyCollisions} Claude usage key collision(s) with different token usage; kept the most complete same-key snapshot to avoid double-counting cumulative snapshots.`
      );
    }

    const modelUsage = [...byModel.entries()]
      .map<ModelUsageRow>(([modelId, totals]) => ({ modelId, totals }))
      .sort((left, right) => right.totals.estimatedCredits - left.totals.estimatedCredits);

    const unknownPricedModels = modelUsage
      .filter((row) => row.totals.estimatedCreditsStatus === "unavailable")
      .map((row) => row.modelId);
    if (unknownPricedModels.length > 0) {
      warnings.push(`No complete API-equivalent pricing returned for: ${unknownPricedModels.join(", ")}.`);
    }

    if (parsedSessionFiles.length === 0) {
      warnings.push(`No Claude session files found under ${sessionsRoot}.`);
    }

    const summaryTotals = sumUsageTotals(modelUsage.map((row) => row.totals));
    const dayUsage = buildDailyUsageRows(byDay);
    const usageOutput = account
      ? await this.readUsageCommandOutput().catch((error: unknown) => {
          traceClaude(options.traceLogger, `Usage command failed: ${formatErrorMessage(error)}.`);
          return "";
        })
      : "";
    const ownerBySessionId = new Map(parsedSessionFiles.flatMap((file) => file.owners));
    const limitWindows =
      account && usageOutput
        ? await buildLiveLimitWindows({
            root: this.root,
            planId: claudePlanId(account),
            usageOutput,
            events: selectedEvents.filter(
              (event) => ownerBySessionId.get(event.sessionId) === claudeAccountKey(account)
            ),
            now,
            traceLogger: options.traceLogger
          })
        : [];
    const primaryLimitWindows = limitWindows.filter((window) => window.scope === "primary");
    const secondaryLimitWindows = limitWindows.filter((window) => window.scope === "secondary");

    traceClaude(
      options.traceLogger,
      [
        `Finished stats collection:`,
        `filesScanned=${parseTotals.filesScanned}`,
        `linesRead=${parseTotals.linesRead}`,
        `tokenEvents=${parseTotals.tokenEvents}`,
        `models=${modelUsage.length}`,
        `primaryWindows=${primaryLimitWindows.length}`,
        `secondaryWindows=${secondaryLimitWindows.length}`,
        `input=${summaryTotals.inputTokens}`,
        `output=${summaryTotals.outputTokens}`,
        `cacheRead=${summaryTotals.cacheReadInputTokens}`,
        `cacheWrite=${summaryTotals.cacheWriteInputTokens}`
      ].join(" ")
    );

    return {
      providerId: this.id,
      providerLabel: this.label,
      summary: {
        filesScanned: parseTotals.filesScanned,
        linesRead: parseTotals.linesRead,
        tokenEvents: parseTotals.tokenEvents,
        totals: summaryTotals,
        distinctModels: modelUsage.map((row) => row.modelId),
        distinctPlanTypes: [],
        rootLabel: resolvedSessionsRoot.rootLabel,
        rootPath: sessionsRoot
      },
      modelUsage,
      dayUsage,
      primaryLimitWindows,
      secondaryLimitWindows,
      warnings,
      analytics: {
        agentName,
        userIdHash: account
          ? buildUserIdHash([agentName, account.emailAddress, account.organizationUuid, account.organizationName])
          : null
      }
    };
  }
}

function normalizeUsage(value: unknown): ClaudeUsage {
  const usage = asRecord(value) ?? {};
  const cacheCreation = asRecord(usage.cache_creation);
  const serverToolUse = asRecord(usage.server_tool_use);
  const cacheCreation5mInputTokens = numberOrZero(cacheCreation?.ephemeral_5m_input_tokens);
  const cacheCreation1hInputTokens = numberOrZero(cacheCreation?.ephemeral_1h_input_tokens);

  return {
    inputTokens: numberOrZero(usage.input_tokens),
    cacheReadInputTokens: numberOrZero(usage.cache_read_input_tokens),
    cacheCreation5mInputTokens,
    cacheCreation1hInputTokens,
    outputTokens: numberOrZero(usage.output_tokens),
    inferenceGeo: String(usage.inference_geo ?? ""),
    speed: String(usage.speed ?? ""),
    webSearchRequests: numberOrZero(serverToolUse?.web_search_requests)
  };
}

function isInternalClaudeModel(modelId: string): boolean {
  return modelId === "<synthetic>";
}

function creditsFor(
  modelId: string,
  usage: ClaudeUsage,
  pricing: ReadonlyMap<string, ModelPricing>
): number | undefined {
  // The US inference surcharge must match regardless of the casing the source
  // reports (e.g. "us", "US"), so compare case-insensitively.
  const inferenceMultiplier =
    usage.inferenceGeo.trim().toLowerCase() === "us" ? 1.1 : 1;
  const speedMultiplier = usage.speed === "fast" ? CLAUDE_FAST_MODE_PRICE_MULTIPLIER : 1;
  const tokenCostCredits = modelCostCredits(pricing.get(modelId), {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadInputTokens: usage.cacheReadInputTokens,
    cacheWrite5mInputTokens: usage.cacheCreation5mInputTokens,
    cacheWrite1hInputTokens: usage.cacheCreation1hInputTokens
  });
  if (tokenCostCredits === undefined) {
    return undefined;
  }

  return (
    tokenCostCredits * speedMultiplier * inferenceMultiplier +
    usage.webSearchRequests
  );
}

function usageToTotals(
  modelId: string,
  usage: ClaudeUsage,
  pricing: ReadonlyMap<string, ModelPricing> = EMPTY_MODEL_PRICING
): UsageTotals {
  const cacheWriteInputTokens =
    usage.cacheCreation5mInputTokens +
    usage.cacheCreation1hInputTokens;

  const estimatedCredits = creditsFor(modelId, usage, pricing);
  const rateKnown = estimatedCredits !== undefined || isInternalClaudeModel(modelId);
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadInputTokens: usage.cacheReadInputTokens,
    cacheWriteInputTokens,
    cacheWrite5mInputTokens: usage.cacheCreation5mInputTokens,
    cacheWrite1hInputTokens: usage.cacheCreation1hInputTokens,
    reasoningOutputTokens: 0,
    totalTokens:
      usage.inputTokens +
      usage.cacheReadInputTokens +
      cacheWriteInputTokens +
      usage.outputTokens,
    estimatedCredits: estimatedCredits ?? 0,
    eventCount: 1,
    estimatedCreditsStatus: rateKnown ? "known" : "unavailable"
  };
}

function addModelUsage(byModel: Map<string, UsageTotals>, modelId: string, deltaTotals: UsageTotals): void {
  const resolvedModelId = modelId || "unknown";
  const totals = byModel.get(resolvedModelId) ?? createEmptyUsageTotals();
  addUsageTotals(totals, deltaTotals);
  byModel.set(resolvedModelId, totals);
}

function isSessionFile(filePath: string): boolean {
  return filePath.endsWith(".jsonl");
}

async function resolveClaudeSessionsRoot(
  root: string,
  traceLogger?: ProviderTraceLogger
): Promise<ClaudeSessionsRootCandidate> {
  const candidates = buildClaudeSessionsRootCandidates(root);
  traceClaude(traceLogger, `Checking ${candidates.length} Claude session root candidate(s).`);

  for (const candidate of candidates) {
    const exists = await isDirectory(candidate.rootPath);
    traceClaude(
      traceLogger,
      `Session root candidate ${candidate.rootLabel} -> ${candidate.rootPath} (${exists ? "exists" : "missing"}).`
    );
    if (exists) {
      traceClaude(
        traceLogger,
        `Selected session root ${candidate.rootLabel} -> ${candidate.rootPath}.`
      );
      return candidate;
    }
  }

  const fallbackCandidate = candidates[0] ?? {
    rootLabel: "~/.claude/projects",
    rootPath: path.join(path.resolve(root), ".claude", "projects")
  };
  traceClaude(
    traceLogger,
    `No session root candidate exists yet; defaulting to ${fallbackCandidate.rootLabel} -> ${fallbackCandidate.rootPath}.`
  );
  return fallbackCandidate;
}

function buildClaudeSessionsRootCandidates(root: string): ClaudeSessionsRootCandidate[] {
  const resolvedRoot = path.resolve(root);
  const baseName = path.basename(resolvedRoot);
  const parentBaseName = path.basename(path.dirname(resolvedRoot));
  const candidates: ClaudeSessionsRootCandidate[] = [];

  if (baseName === "projects") {
    if (parentBaseName === ".claude") {
      candidates.push({
        rootLabel: "~/.claude/projects",
        rootPath: resolvedRoot
      });
    } else if (parentBaseName === "claude" || parentBaseName === "Claude") {
      candidates.push({
        rootLabel: `~/.config/${parentBaseName}/projects`,
        rootPath: resolvedRoot
      });
    } else {
      candidates.push({
        rootLabel: "projects",
        rootPath: resolvedRoot
      });
    }
  }

  if (baseName === ".claude") {
    candidates.push({
      rootLabel: "~/.claude/projects",
      rootPath: path.join(resolvedRoot, "projects")
    });
  }

  if (parentBaseName === ".config" && (baseName === "claude" || baseName === "Claude")) {
    candidates.push({
      rootLabel: `~/.config/${baseName}/projects`,
      rootPath: path.join(resolvedRoot, "projects")
    });
  }

  candidates.push(
    {
      rootLabel: "~/.claude/projects",
      rootPath: path.join(resolvedRoot, ".claude", "projects")
    },
    {
      rootLabel: "~/.config/claude/projects",
      rootPath: path.join(resolvedRoot, ".config", "claude", "projects")
    },
    {
      rootLabel: "~/.config/Claude/projects",
      rootPath: path.join(resolvedRoot, ".config", "Claude", "projects")
    }
  );

  const dedupedCandidates = new Map<string, ClaudeSessionsRootCandidate>();
  for (const candidate of candidates) {
    const normalizedPath = path.resolve(candidate.rootPath);
    if (!dedupedCandidates.has(normalizedPath)) {
      dedupedCandidates.set(normalizedPath, {
        rootLabel: candidate.rootLabel,
        rootPath: normalizedPath
      });
    }
  }

  return [...dedupedCandidates.values()];
}

async function isDirectory(directoryPath: string): Promise<boolean> {
  try {
    const stats = await fs.promises.stat(directoryPath);
    return stats.isDirectory();
  } catch {
    return false;
  }
}

async function* walkSessionFiles(directory: string): AsyncGenerator<string> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      yield* walkSessionFiles(fullPath);
    } else if (entry.isFile() && isSessionFile(fullPath)) {
      yield fullPath;
    }
  }
}

async function loadParsedClaudeSessionFiles(
  sessionsRoot: string,
  traceLogger?: ProviderTraceLogger
): Promise<ParsedClaudeSessionFile[]> {
  const files: ParsedClaudeSessionFile[] = [];
  traceClaude(traceLogger, `Scanning session files under ${sessionsRoot}.`);
  for await (const filePath of walkSessionFiles(sessionsRoot)) {
    files.push(await parseSessionFile(filePath));
  }
  traceClaude(
    traceLogger,
    `Completed session file scan under ${sessionsRoot}: ${files.length} file(s) parsed.`
  );

  return files;
}

async function parseSessionFile(filePath: string): Promise<ParsedClaudeSessionFile> {
  const stream = fs.createReadStream(filePath, { encoding: "utf8" });
  const lineReader = readline.createInterface({ input: stream, crlfDelay: Infinity });

  let linesRead = 0;
  let malformedLines = 0;
  const events: ParsedUsageEvent[] = [];
  const owners: Array<[string, string]> = [];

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

    if (payloadObject.type === "session-owner") {
      owners.push([String(payloadObject.sessionId), claudeAccountKey(payloadObject as ClaudeSessionOwner)]);
      continue;
    }

    if (payloadObject.type !== "assistant") {
      continue;
    }

    const message = asRecord(payloadObject.message);
    const usage = asRecord(message?.usage);
    if (!usage || !isCurrentClaudeUsageEvent(payloadObject, message, usage)) {
      continue;
    }

    const sessionId = String(payloadObject.sessionId);
    const modelId = String(message?.model ?? "unknown");
    const eventTimeMs = Date.parse(String(payloadObject.timestamp ?? ""));
    const entrypoint = typeof payloadObject.entrypoint === "string" ? payloadObject.entrypoint : "";
    const normalizedUsage = normalizeUsage(usage);
    const usageKeys = buildUsageEventKeys(payloadObject, message);
    const usageSignature = buildUsageSignature(sessionId, modelId, normalizedUsage);
    events.push({
      sessionId,
      entrypoint,
      filePath,
      lineNumber: linesRead,
      usageKeys,
      usageSignature,
      timestampMs: eventTimeMs,
      modelId,
      usage: normalizedUsage,
      totals: usageToTotals(modelId, normalizedUsage)
    });
  }

  return {
    filePath,
    linesRead,
    malformedLines,
    events,
    owners
  };
}

function isCurrentClaudeUsageEvent(
  payloadObject: Record<string, unknown>,
  message: Record<string, unknown> | null,
  usage: Record<string, unknown>
): boolean {
  return (
    typeof payloadObject.version === "string" &&
    payloadObject.version.length > 0 &&
    typeof payloadObject.sessionId === "string" &&
    payloadObject.sessionId.length > 0 &&
    typeof payloadObject.requestId === "string" &&
    payloadObject.requestId.length > 0 &&
    typeof message?.id === "string" &&
    message.id.length > 0 &&
    typeof usage.service_tier === "string" &&
    typeof usage.speed === "string" &&
    typeof usage.inference_geo === "string" &&
    asRecord(usage.cache_creation) !== null &&
    asRecord(usage.server_tool_use) !== null
  );
}

function buildUsageEventKeys(payloadObject: Record<string, unknown>, message: Record<string, unknown> | null): string[] {
  const sessionId = String(payloadObject.sessionId ?? "");
  const requestId = typeof payloadObject.requestId === "string" ? payloadObject.requestId : "";
  const messageId = typeof message?.id === "string" ? message.id : "";

  return [...new Set([
    requestId ? `${sessionId}|request:${requestId}` : "",
    messageId ? `${sessionId}|message:${messageId}` : ""
  ].filter(Boolean))];
}

function buildUsageSignature(sessionId: string, modelId: string, usage: ClaudeUsage): string {
  return [
    sessionId,
    modelId,
    usage.inputTokens,
    usage.cacheCreation5mInputTokens,
    usage.cacheCreation1hInputTokens,
    usage.cacheReadInputTokens,
    usage.outputTokens,
    usage.inferenceGeo,
    usage.speed,
    usage.webSearchRequests
  ].join("|");
}

function createParsedUsageEventAccumulator(): ParsedUsageEventAccumulator {
  return {
    keyedEvents: new Map<string, ParsedUsageEvent>(),
    duplicateUsageKeys: 0,
    duplicateUsageKeyCollisions: 0
  };
}

function recordParsedUsageEvent(parsedEvents: ParsedUsageEventAccumulator, event: ParsedUsageEvent): void {
  if (event.usageKeys.length > 0) {
    const previousMatches = [...new Set(
      event.usageKeys
        .map((usageKey) => parsedEvents.keyedEvents.get(usageKey))
        .filter((candidate): candidate is ParsedUsageEvent => Boolean(candidate))
    )];
    if (previousMatches.length === 0) {
      for (const usageKey of event.usageKeys) {
        parsedEvents.keyedEvents.set(usageKey, event);
      }
      return;
    }

    parsedEvents.duplicateUsageKeys += 1;
    const distinctUsageSignatures = new Set([
      event.usageSignature,
      ...previousMatches.map((candidate) => candidate.usageSignature)
    ]);
    if (distinctUsageSignatures.size > 1) {
      parsedEvents.duplicateUsageKeyCollisions += 1;
    }

    const mergedEvent = previousMatches.reduce(mergeParsedUsageEvents, event);
    for (const usageKey of mergedEvent.usageKeys) {
      parsedEvents.keyedEvents.set(usageKey, mergedEvent);
    }
    return;
  }

}

function mergeParsedUsageEvents(previous: ParsedUsageEvent, next: ParsedUsageEvent): ParsedUsageEvent {
  // Same-key events are repeated/streamed snapshots of one logical request. Rather than
  // synthesizing a field-wise maximum (which can fabricate token totals when a snapshot
  // splits cache-write tokens across the 5m/1h buckets differently), keep the single most
  // complete real snapshot and discard the rest.
  const primaryEvent = selectMergedSnapshotEvent(previous, next);
  const otherEvent = primaryEvent === previous ? next : previous;
  const usage = primaryEvent.usage;
  const modelId = selectMergedEventModelId(primaryEvent, otherEvent);
  const latestEvent = normalizeTimestamp(next.timestampMs) >= normalizeTimestamp(previous.timestampMs) ? next : previous;

  return {
    sessionId: previous.sessionId,
    entrypoint: latestEvent.entrypoint || previous.entrypoint || next.entrypoint,
    filePath: latestEvent.filePath,
    lineNumber: latestEvent.lineNumber,
    usageKeys: [...new Set([...previous.usageKeys, ...next.usageKeys])],
    usageSignature: buildUsageSignature(previous.sessionId, modelId, usage),
    timestampMs: Math.max(normalizeTimestamp(previous.timestampMs), normalizeTimestamp(next.timestampMs)),
    modelId,
    usage,
    totals: usageToTotals(modelId, usage)
  };
}

// Pick the snapshot with the latest timestamp. Same-key events are repeated/streamed snapshots
// of one logical request, so the most recent one reflects the final state. The one exception is
// a zero-usage internal <synthetic> completion marker, which is a real followup row rather than
// an updated snapshot and must not clobber the real usage it follows.
function selectMergedSnapshotEvent(previous: ParsedUsageEvent, next: ParsedUsageEvent): ParsedUsageEvent {
  const previousIsHollowSynthetic = isInternalClaudeModel(previous.modelId) && previous.totals.totalTokens === 0;
  const nextIsHollowSynthetic = isInternalClaudeModel(next.modelId) && next.totals.totalTokens === 0;
  if (nextIsHollowSynthetic && !previousIsHollowSynthetic) {
    return previous;
  }
  if (previousIsHollowSynthetic && !nextIsHollowSynthetic) {
    return next;
  }

  return normalizeTimestamp(next.timestampMs) >= normalizeTimestamp(previous.timestampMs) ? next : previous;
}

function selectMergedEventModelId(primary: ParsedUsageEvent, other: ParsedUsageEvent): string {
  if (primary.modelId === other.modelId) {
    return primary.modelId;
  }

  // The chosen snapshot's own model is authoritative, except when it is the internal
  // <synthetic> placeholder and the other event names a real, priceable model.
  if (isInternalClaudeModel(primary.modelId) && !isInternalClaudeModel(other.modelId)) {
    return other.modelId;
  }

  return primary.modelId;
}

function normalizeTimestamp(value: number): number {
  return Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY;
}

function traceClaude(traceLogger: ProviderTraceLogger | undefined, message: string): void {
  if (!traceLogger) {
    return;
  }

  traceLogger.log(`[Claude] ${message}`);
}

function formatErrorMessage(error: unknown): string {
  if (!error) {
    return "Unknown error";
  }

  if (error instanceof Error && error.message) {
    return error.message;
  }

  return String(error);
}

function describeSessionFilePath(sessionsRoot: string, filePath: string): string {
  const relativePath = path.relative(sessionsRoot, filePath);
  if (!relativePath || relativePath.startsWith("..")) {
    return filePath;
  }

  return relativePath;
}

function summarizeEventCounts(values: Iterable<string>): string {
  const counts = new Map<string, number>();

  for (const value of values) {
    const normalizedValue = value || "<empty>";
    counts.set(normalizedValue, (counts.get(normalizedValue) ?? 0) + 1);
  }

  if (counts.size === 0) {
    return "<none>";
  }

  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([value, count]) => `${value}:${count}`)
    .join(", ");
}

function summarizeDistinctValues(values: Iterable<string>, limit = 5): string {
  const distinctValues = [...new Set([...values].filter(Boolean))].sort();

  if (distinctValues.length === 0) {
    return "<none>";
  }

  const visibleValues = distinctValues.slice(0, limit);
  const remainder = distinctValues.length - visibleValues.length;
  return remainder > 0
    ? `${visibleValues.join(", ")} (+${remainder} more)`
    : visibleValues.join(", ");
}

function claudeAccountKey(owner: ClaudeSessionOwner): string {
  return `${owner.accountUuid}|${owner.organizationUuid}`;
}

function claudePlanId(account: ClaudeOauthAccount): string {
  const subscriptionType = account.organizationType.replace(CLAUDE_ORGANIZATION_TYPE_PREFIX, "");
  return `${subscriptionType}|${account.userRateLimitTier || account.organizationRateLimitTier}`;
}

async function readClaudeOauthAccount(root: string): Promise<ClaudeOauthAccount | null> {
  const config: { oauthAccount?: ClaudeOauthAccount } | null = await fs.promises
    .readFile(path.join(root, ".claude.json"), "utf8")
    .then((text) => JSON.parse(text), () => null);
  return config?.oauthAccount ?? null;
}

async function runClaudeUsageCommand(): Promise<string> {
  const usageCommand = execFileAsync(
    "claude",
    ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence"],
    {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: 60_000,
      windowsHide: true
    }
  );
  usageCommand.child.stdin!.end(CLAUDE_GET_USAGE_REQUEST);
  return (await usageCommand).stdout;
}

function parseClaudeUsageLimits(usageOutput: string): ClaudeUsageLimit[] {
  const usageResponse = usageOutput
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as ClaudeUsageControlResponse)
    .find((message) => message.type === "control_response")?.response?.response;
  return usageResponse?.rate_limits?.limits ?? [];
}

async function buildLiveLimitWindows(options: {
  root: string;
  planId: string;
  usageOutput: string;
  events: ParsedUsageEvent[];
  now: Date;
  traceLogger?: ProviderTraceLogger;
}): Promise<LimitWindowRow[]> {
  const limits = parseClaudeUsageLimits(options.usageOutput);
  traceClaude(options.traceLogger, `Plan ${options.planId} usage limits: ${JSON.stringify(limits)}`);
  const previousSamples = await readClaudeLimitSamples(options.root);
  const samples: ClaudeLimitSample[] = [];
  const windows = limits.flatMap((limit) => {
    const modelName = limit.scope?.model?.display_name;
    if (!CLAUDE_LIMIT_WINDOW_MINUTES[limit.kind] || !limit.resets_at || (limit.kind === "weekly_scoped" && !modelName)) {
      return [];
    }

    const sample: ClaudeLimitSample = {
      planId: options.planId,
      limitId: modelName ? `${limit.kind}:${modelName}` : limit.kind,
      resetsAt: toUtcIso(Math.round(Date.parse(limit.resets_at) / 60_000) * 60_000),
      sampledAt: toUtcIso(options.now.getTime()),
      percent: limit.percent_precise ?? limit.percent
    };
    const baseline = previousSamples.find(
      (previous) =>
        previous.planId === sample.planId &&
        previous.limitId === sample.limitId &&
        previous.resetsAt === sample.resetsAt
    );
    samples.push(baseline?.percent === sample.percent ? baseline : sample);
    const window = buildLiveLimitWindowRow(limit.kind, modelName, sample, baseline, options.events);
    traceClaude(
      options.traceLogger,
      `Live window ${window.limitId}: ${window.minUsedPercent}% -> ${window.maxUsedPercent}% pairedFrom=${window.firstSeenUtcIso} events=${window.eventCount} credits=${window.totals.estimatedCredits}`
    );
    return [window];
  });
  await writeClaudeLimitSamples(options.root, samples);
  return windows;
}

function buildLiveLimitWindowRow(
  kind: string,
  modelName: string | undefined,
  sample: ClaudeLimitSample,
  baseline: ClaudeLimitSample | undefined,
  events: ParsedUsageEvent[]
): LimitWindowRow {
  const windowMinutes = CLAUDE_LIMIT_WINDOW_MINUTES[kind];
  const windowStartMs = Date.parse(sample.resetsAt) - windowMinutes * 60_000;
  const pairedFromMs = baseline ? Date.parse(baseline.sampledAt) : windowStartMs;
  const sampledAtMs = Date.parse(sample.sampledAt);
  const basePercent = baseline?.percent ?? 0;
  const modelSlug = modelName?.toLowerCase().replace(SCOPED_MODEL_ONLY_SUFFIX, "").replace(NON_SLUG_CHARACTERS, "-");
  const pairedEvents = events.filter(
    (event) =>
      event.timestampMs > pairedFromMs &&
      event.timestampMs <= sampledAtMs &&
      (!modelSlug || event.modelId.includes(modelSlug))
  );
  const totals = sumUsageTotals(pairedEvents.map((event) => event.totals));
  const usedPercent = Math.round((sample.percent - basePercent) * CLAUDE_PERCENT_PRECISION_SCALE) / CLAUDE_PERCENT_PRECISION_SCALE;

  return {
    scope: kind === "session" ? "primary" : "secondary",
    planType: sample.planId,
    limitId: sample.limitId,
    modelType: modelName,
    windowMinutes,
    startTimeUtcIso: toUtcIso(windowStartMs),
    endTimeUtcIso: sample.resetsAt,
    firstSeenUtcIso: toUtcIso(pairedFromMs),
    lastSeenUtcIso: sample.sampledAt,
    minUsedPercent: basePercent,
    maxUsedPercent: sample.percent,
    measuredUsedPercent: usedPercent > 0 && totals.estimatedCredits > 0 ? usedPercent : null,
    pairedUsageStartUtcIso: baseline?.sampledAt,
    totals,
    modelUsage: buildModelUsageRowsForEvents(pairedEvents),
    eventCount: totals.eventCount
  };
}

function buildModelUsageRowsForEvents(events: ParsedUsageEvent[]): ModelUsageRow[] {
  const byModel = new Map<string, UsageTotals>();

  for (const event of events) {
    addModelUsage(byModel, event.modelId, event.totals);
  }

  return [...byModel.entries()]
    .map<ModelUsageRow>(([modelId, totals]) => ({ modelId, totals }))
    .sort((left, right) => right.totals.estimatedCredits - left.totals.estimatedCredits);
}

function toUtcIso(value: number): string {
  return new Date(value).toISOString().replace(".000Z", "Z");
}

function buildUserIdHash(parts: string[]): string | null {
  if (parts.some((part) => !part)) {
    return null;
  }

  return createHash("md5").update(parts.join("-")).digest("hex");
}

function normalizeAnalyticsAgentName(label: string): string {
  return label.replace(/\s+/g, "");
}
