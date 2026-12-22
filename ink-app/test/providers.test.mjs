import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import nodeFs from "node:fs";
import fs from "node:fs/promises";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { parse as parseJsonc } from "jsonc-parser";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { zstdCompressSync } from "node:zlib";
import { installModelPricingMock, modelPricingRequests } from "./model-pricing.mock.mjs";
import {
  AntigravityUsageProvider,
  parseAntigravityQuotaEntries,
  parseAntigravityUserStatus
} from "../dist/providers/antigravity.js";
import { ClaudeUsageProvider } from "../dist/providers/claude.js";
import { CodexUsageProvider } from "../dist/providers/codex.js";
import { GrokBuildUsageProvider } from "../dist/providers/grok-build/provider.js";
import {
  buildAnonymousUsagePayload,
  buildAnonymousUsageReports,
  reportAnonymousUsage,
  reportedUserIdHashes,
  selectReportedWindows
} from "../dist/reporting.js";
import {
  CopilotUsageProvider,
  configureCopilotVsCodeLogging
} from "../dist/providers/copilot.js";
import { createProviders } from "../dist/providers/index.js";
import { readWslWindowsHome } from "../dist/providers/local-homes.js";
import {
  numberOrZero,
  estimateLimitFullValue,
  isLimitWindowActive,
  selectLatestActiveLimitWindows
} from "../dist/providers/limits.js";

// Keep the Copilot provider tests hermetic: never resolve a real GitHub token or
// hit the network for quota. OTEL-focused tests inject "no quota"; quota-focused
// tests inject their own fetchUserInfo.
const copilotNoQuota = async () => ({ quotaInfo: undefined, warnings: [] });

async function withTempRoot(run) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "letmecode-codex-"));
  try {
    await run(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function writeSession(root, relativePath, lines, serviceTier = "default", accountId = codexAccountId) {
  await writeCodexRollout(path.join(root, ".codex", "sessions", relativePath), lines, serviceTier, accountId);
}

async function writeArchivedCodexSession(root, relativePath, lines, serviceTier = "default") {
  await writeCodexRollout(path.join(root, ".codex", "archived_sessions", relativePath), lines, serviceTier, codexAccountId);
}

async function writeCodexRollout(target, lines, serviceTier, accountId) {
  await fs.mkdir(path.dirname(target), { recursive: true });
  const currentFormatLines = serviceTier
    ? [codexSessionMeta(accountId), codexThreadSettings(serviceTier), ...lines]
    : lines;
  const text = currentFormatLines.join("\n");
  await fs.writeFile(target, target.endsWith(".zst") ? zstdCompressSync(text) : text);
}

async function writeCodexModelsCache(root, models) {
  const target = path.join(root, ".codex", "models_cache.json");
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, JSON.stringify({ models }, null, 2), "utf8");
}

async function writeCodexAuth(root, payload) {
  const target = path.join(root, ".codex", "auth.json");
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, JSON.stringify(payload, null, 2), "utf8");
}

async function writeClaudeSession(root, relativePath, lines) {
  const target = path.join(root, ".claude", "projects", relativePath);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, lines.join("\n"), "utf8");
}

async function writeClaudeSessionAt(targetRoot, relativePath, lines) {
  const target = path.join(targetRoot, relativePath);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, lines.join("\n"), "utf8");
}

const claudeAccount = {
  accountUuid: "account-1",
  organizationUuid: "org-1",
  emailAddress: "ivan@devforth.io",
  organizationName: "Devforth",
  organizationType: "claude_team",
  organizationRateLimitTier: "default_claude_max_5x",
  userRateLimitTier: null
};

async function writeClaudeAccount(root, overrides = {}) {
  await fs.writeFile(
    path.join(root, ".claude.json"),
    JSON.stringify({ oauthAccount: { ...claudeAccount, ...overrides } }),
    "utf8"
  );
}

async function readClaudeLimitSamplesFile(root) {
  return JSON.parse(await fs.readFile(path.join(root, ".letmecode", "claude-limit-samples.json"), "utf8"));
}

async function sampleClaudeWeek(root, percent, resetsAt, now, posted = true) {
  const stats = await new ClaudeUsageProvider({
    root,
    readUsageCommandOutput: claudeUsageOutput(claudeLimit("weekly_all", percent, resetsAt)),
    now: () => new Date(now)
  }).getStats();
  await stats.saveLimitBaselines(posted ? selectReportedWindows(stats) : []);
  return stats;
}

async function writeExecutable(target, contents) {
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, contents, "utf8");
  await fs.chmod(target, 0o755);
}

async function writeCopilotSession(root, relativePath, lines) {
  const target = path.join(root, ".copilot", "session-state", relativePath);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, lines.join("\n"), "utf8");
}

async function writeCopilotOtel(root, lines) {
  const target = path.join(root, ".copilot", "otel", "vscode.jsonl");
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, lines.join("\n"), "utf8");
}

async function writeTokscaleAntigravitySession(root, relativePath, lines, syncedAt = "2026-06-24T12:56:10.967Z") {
  const target = path.join(root, ".config", "tokscale", "antigravity-cache", "sessions", relativePath);
  const manifest = path.join(root, ".config", "tokscale", "antigravity-cache", "manifest.json");
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, lines.join("\n"), "utf8");
  await fs.writeFile(manifest, JSON.stringify({ version: 1, syncedAt }), "utf8");
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function turnContext(model, cwd = "/tmp/project") {
  return JSON.stringify({
    timestamp: "2026-06-18T20:00:00.000Z",
    type: "turn_context",
    payload: {
      model,
      cwd
    }
  });
}

function turnContextWithId(model, turnId, cwd = "/tmp/project") {
  return JSON.stringify({
    timestamp: "2026-09-05T12:00:00.000Z",
    type: "turn_context",
    payload: {
      model,
      turn_id: turnId,
      cwd
    }
  });
}

function tokenEvent({
  timestamp,
  total,
  last,
  planType = "team",
  primary,
  secondary
}) {
  const usage = last ?? total;
  const usageRecord = JSON.stringify({
    timestamp,
    type: "token_usage_record",
    payload: {
      response_id: `response-${timestamp}`,
      usage
    }
  });
  return [usageRecord, tokenCountEvent({ timestamp, total, last, planType, primary, secondary })].join("\n");
}

function tokenCountEvent({
  timestamp,
  total,
  last,
  planType = "team",
  primary,
  secondary
}) {
  return JSON.stringify({
    timestamp,
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        total_token_usage: total,
        ...(last ? { last_token_usage: last } : {})
      },
      rate_limits: {
        limit_id: "codex",
        plan_type: planType,
        primary,
        secondary
      }
    }
  });
}

const codexAccountId = "chatgpt-account-1";

function codexSessionMeta(accountId) {
  return JSON.stringify({
    timestamp: "2026-09-05T12:00:00.000Z",
    type: "session_meta",
    payload: { account_scoped: true, creator_account_id: accountId }
  });
}

function codexAuth(accountId, email) {
  return {
    auth_mode: "chatgpt",
    tokens: {
      id_token: fakeJwt({
        email,
        "https://api.openai.com/auth": {
          chatgpt_account_id: accountId,
          organizations: [
            { id: "org-devforth", title: "devforth", is_default: true },
            { id: "org-personal", title: "Personal", is_default: false }
          ]
        }
      })
    }
  };
}

function codexUserIdHash(email) {
  return createHash("md5").update(`Codex-${email}-org-devforth-devforth`).digest("hex");
}

function codexThreadSettings(serviceTier) {
  return JSON.stringify({
    timestamp: "2026-09-05T12:00:00.000Z",
    type: "event_msg",
    payload: {
      type: "thread_settings_applied",
      thread_settings: { service_tier: serviceTier }
    }
  });
}

function fakeJwt(payload) {
  const header = encodeBase64Url(JSON.stringify({ alg: "none", typ: "JWT" }));
  const encodedPayload = encodeBase64Url(JSON.stringify(payload));
  return `${header}.${encodedPayload}.signature`;
}

function encodeBase64Url(value) {
  return Buffer.from(value)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function claudeAssistantEvent({
  timestamp,
  requestId,
  messageId,
  model,
  entrypoint = "sdk-cli",
  inputTokens,
  cacheReadInputTokens = 0,
  cacheCreation5mInputTokens = 0,
  cacheCreation1hInputTokens = 0,
  outputTokens,
  inferenceGeo = "global",
  speed = "standard",
  webSearchRequests = 0,
  serviceTier = "standard",
  version = "2.1.260",
  sessionId = "claude-session-1"
}) {
  return JSON.stringify({
    type: "assistant",
    sessionId,
    requestId,
    timestamp,
    entrypoint,
    version,
    message: {
      id: messageId,
      model,
      role: "assistant",
      usage: {
        input_tokens: inputTokens,
        cache_read_input_tokens: cacheReadInputTokens,
        cache_creation_input_tokens: cacheCreation5mInputTokens + cacheCreation1hInputTokens,
        output_tokens: outputTokens,
        inference_geo: inferenceGeo,
        speed,
        service_tier: serviceTier,
        server_tool_use: { web_search_requests: webSearchRequests },
        cache_creation: {
          ephemeral_5m_input_tokens: cacheCreation5mInputTokens,
          ephemeral_1h_input_tokens: cacheCreation1hInputTokens
        }
      }
    }
  });
}

function claudeSessionStart(sessionId = "claude-session-1", account = claudeAccount) {
  return [
    JSON.stringify({
      type: "session-owner",
      accountUuid: account.accountUuid,
      organizationUuid: account.organizationUuid,
      via: "oauth",
      sessionId
    }),
    claudeCredentialOrg(account.organizationUuid, sessionId)
  ].join("\n");
}

function claudeCredentialOrg(organizationUuid, sessionId = "claude-session-1") {
  return JSON.stringify({ type: "attachment", sessionId, attachment: { type: "credential_org", organizationUuid } });
}

function claudeUsageOutput(...limits) {
  return async () =>
    JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "letmecode-usage",
        response: { rate_limits: { limits, seven_day_breakdown: null, weekly_scoped_shares: null } }
      }
    });
}

function claudeLimit(kind, percentPrecise, resetsAt, modelName) {
  return {
    kind,
    percent: Math.round(percentPrecise),
    percent_precise: percentPrecise,
    resets_at: resetsAt,
    scope: modelName ? { model: { id: null, display_name: modelName }, surface: null } : null
  };
}

function claudeOpenedFileInIdeAttachment({
  timestamp,
  entrypoint = "cli",
  sessionId = "claude-session-1",
  filePath = "/tmp/project/app.ts",
  version = "2.1.190"
}) {
  return JSON.stringify({
    type: "attachment",
    timestamp,
    sessionId,
    entrypoint,
    version,
    attachment: {
      type: "opened_file_in_ide",
      filename: filePath
    }
  });
}

function claudeIdeToolsAttachment({
  timestamp,
  entrypoint = "cli",
  sessionId = "claude-session-1",
  version = "2.1.190"
}) {
  return JSON.stringify({
    type: "attachment",
    timestamp,
    sessionId,
    entrypoint,
    version,
    attachment: {
      type: "deferred_tools_delta",
      addedNames: ["mcp__ide__getDiagnostics"]
    }
  });
}

test("provider registry stays UI-generic", async () => {
  const providers = createProviders();
  assert.deepEqual(providers.map((provider) => provider.id), ["codex", "claude", "copilot", "antigravity", "grok-build"]);
  assert.ok(providers.every((provider) => typeof provider.getStats === "function"));
});

test("numberOrZero accepts numeric strings without dropping them to zero", () => {
  // Native numbers pass through; non-finite numbers still floor to zero.
  assert.equal(numberOrZero(300), 300);
  assert.equal(numberOrZero(72.5), 72.5);
  assert.equal(numberOrZero(0), 0);
  assert.equal(numberOrZero(Number.NaN), 0);
  assert.equal(numberOrZero(Number.POSITIVE_INFINITY), 0);
  // Numeric strings are parsed instead of silently zeroed.
  assert.equal(numberOrZero("300"), 300);
  assert.equal(numberOrZero("1750000000000"), 1750000000000);
  assert.equal(numberOrZero("72.5"), 72.5);
  assert.equal(numberOrZero("  42 "), 42);
  // Non-numeric and non-scalar inputs remain zero.
  assert.equal(numberOrZero(""), 0);
  assert.equal(numberOrZero("abc"), 0);
  assert.equal(numberOrZero("Infinity"), 0);
  assert.equal(numberOrZero(null), 0);
  assert.equal(numberOrZero(undefined), 0);
  assert.equal(numberOrZero({}), 0);
  assert.equal(numberOrZero(true), 0);
});

test("isLimitWindowActive includes both time boundaries and rejects invalid ranges", () => {
  const window = {
    startTimeUtcIso: "2026-07-10T10:00:00.000Z",
    endTimeUtcIso: "2026-07-10T11:00:00.000Z"
  };

  assert.equal(isLimitWindowActive(window, Date.parse("2026-07-10T09:59:59.999Z")), false);
  assert.equal(isLimitWindowActive(window, Date.parse(window.startTimeUtcIso)), true);
  assert.equal(isLimitWindowActive(window, Date.parse("2026-07-10T10:30:00.000Z")), true);
  assert.equal(isLimitWindowActive(window, Date.parse(window.endTimeUtcIso)), true);
  assert.equal(isLimitWindowActive(window, Date.parse("2026-07-10T11:00:00.001Z")), false);
  assert.equal(
    isLimitWindowActive({ startTimeUtcIso: "invalid", endTimeUtcIso: window.endTimeUtcIso }, Date.now()),
    false
  );
});

test("selectLatestActiveLimitWindows picks one latest-start row per plan and duration", () => {
  const nowMs = Date.parse("2026-07-10T12:00:00.000Z");
  const window = (planType, windowMinutes, startTimeUtcIso, endTimeUtcIso) => ({
    planType,
    windowMinutes,
    startTimeUtcIso,
    endTimeUtcIso
  });
  const olderMonthly = window("team", 43800, "2026-07-08T00:00:00.000Z", "2026-08-08T00:00:00.000Z");
  const latestMonthly = window("team", 43800, "2026-07-10T10:00:00.000Z", "2026-08-10T20:00:00.000Z");
  const futureMonthly = window("team", 43800, "2026-07-11T00:00:00.000Z", "2026-08-11T10:00:00.000Z");
  const expiredMonthly = window("team", 43800, "2026-06-01T00:00:00.000Z", "2026-07-09T00:00:00.000Z");
  const weeklyTeam = window("team", 10080, "2026-07-09T00:00:00.000Z", "2026-07-16T00:00:00.000Z");
  const monthlyPlus = window("plus", 43800, "2026-07-09T00:00:00.000Z", "2026-08-09T10:00:00.000Z");

  const selected = selectLatestActiveLimitWindows(
    [olderMonthly, latestMonthly, futureMonthly, expiredMonthly, weeklyTeam, monthlyPlus],
    nowMs
  );

  assert.deepEqual([...selected], [latestMonthly, weeklyTeam, monthlyPlus]);
});

test("selectLatestActiveLimitWindows keeps same-duration limits of one plan apart", () => {
  // Claude runs an all-models week and a model-family week that share a plan, a
  // duration and a reset instant. Both are active limits, so both must survive.
  const nowMs = Date.parse("2026-09-15T12:00:00.000Z");
  const week = (limitId) => ({
    planType: "team|default_claude_max_5x",
    limitId,
    windowMinutes: 10080,
    startTimeUtcIso: "2026-09-10T12:00:00.000Z",
    endTimeUtcIso: "2026-09-17T12:00:00.000Z"
  });
  const allModelsWeek = week("current-week");
  const fableOnlyWeek = week("current-week-fable-only");

  const selected = selectLatestActiveLimitWindows([allModelsWeek, fableOnlyWeek], nowMs);

  assert.deepEqual([...selected], [allModelsWeek, fableOnlyWeek]);
});

test("estimateLimitFullValue extrapolates a point estimate and a ±1% range", () => {
  // $29 used at 1.9% of the limit implies a ~$1526 full value; the ±1% band
  // spans [1.9%+1% => low, 1.9%-1% => high].
  const estimate = estimateLimitFullValue(29, 1.9);
  assert.ok(Math.abs(estimate.point - 29 / 0.019) < 1e-9); // ≈ 1526.32
  assert.ok(Math.abs(estimate.low - 29 / 0.029) < 1e-9); // ≈ 1000.00 (at 2.9%)
  assert.ok(Math.abs(estimate.high - 29 / 0.009) < 1e-9); // ≈ 3222.22 (at 0.9%)
  assert.ok(estimate.low < estimate.point && estimate.point < estimate.high);
});

test("estimateLimitFullValue reports an unbounded upper bound when percent ≤ tolerance", () => {
  // At 0.5% the lower edge of the ±1% band is negative, so the full value has no
  // finite upper bound.
  const estimate = estimateLimitFullValue(50, 0.5);
  assert.ok(Math.abs(estimate.point - 50 / 0.005) < 1e-9); // ≈ 10000
  assert.ok(Math.abs(estimate.low - 50 / 0.015) < 1e-9); // ≈ 3333.33 (at 1.5%)
  assert.equal(estimate.high, Infinity);
});

test("estimateLimitFullValue honors a custom tolerance", () => {
  const estimate = estimateLimitFullValue(10, 5, 2);
  assert.ok(Math.abs(estimate.low - 10 / 0.07) < 1e-9); // at 7%
  assert.ok(Math.abs(estimate.high - 10 / 0.03) < 1e-9); // at 3%
});

test("estimateLimitFullValue returns null when there is nothing to extrapolate", () => {
  assert.equal(estimateLimitFullValue(0, 5), null); // no observed value
  assert.equal(estimateLimitFullValue(-3, 5), null);
  assert.equal(estimateLimitFullValue(29, 0), null); // no observed percent
  assert.equal(estimateLimitFullValue(29, -1), null);
});

test("AntigravityUsageProvider parses one normalized usage record", async () => {
  const stats = await new AntigravityUsageProvider({
    collectUsage: async () => [
      {
        type: "usage",
        sessionId: "s1",
        responseId: "r1",
        timestamp: 1782304784564,
        modelId: "gemini-3-flash-a",
        input: 5528,
        cacheRead: 16294,
        cacheWrite: 100,
        output: 158,
        reasoning: 78
      }
    ]
  }).getStats();

  assert.equal(stats.providerId, "antigravity");
  assert.equal(stats.summary.filesScanned, 0);
  assert.equal(stats.summary.tokenEvents, 1);
  assert.equal(stats.modelUsage[0].modelId, "gemini-3-flash");
  assert.equal(stats.summary.totals.inputTokens, 5528);
  assert.equal(stats.summary.totals.cacheReadInputTokens, 16294);
  assert.equal(stats.summary.totals.cacheWriteInputTokens, 100);
  assert.equal(stats.summary.totals.outputTokens, 158);
  assert.equal(stats.summary.totals.reasoningOutputTokens, 78);
  assert.equal(stats.summary.totals.totalTokens, 22080);
  assert.ok(Math.abs(stats.summary.totals.estimatedCredits - 0.41027) < 0.0000001);
});

test("AntigravityUsageProvider sums multiple per-response records without deltas", async () => {
  const stats = await new AntigravityUsageProvider({
    collectUsage: async () => [
      {
        type: "usage",
        sessionId: "s1",
        responseId: "r1",
        timestamp: 1782304784564,
        modelId: "gemini-3-flash-a",
        input: 10,
        cacheRead: 20,
        cacheWrite: 3,
        output: 4,
        reasoning: 2
      },
      {
        type: "usage",
        sessionId: "s1",
        responseId: "r2",
        timestamp: 1782391184564,
        modelId: "unknown-model",
        input: 30,
        cacheRead: 40,
        cacheWrite: 5,
        output: 6,
        reasoning: 1
      }
    ]
  }).getStats();
  const byModel = new Map(stats.modelUsage.map((row) => [row.modelId, row.totals]));

  assert.equal(stats.summary.totals.eventCount, 2);
  assert.equal(stats.summary.totals.inputTokens, 40);
  assert.equal(stats.summary.totals.cacheReadInputTokens, 60);
  assert.equal(stats.summary.totals.cacheWriteInputTokens, 8);
  assert.equal(stats.dayUsage.length, 2);
  assert.equal(byModel.get("unknown-model")?.estimatedCreditsStatus, "unavailable");
  assert.equal(stats.warnings.some((warning) => warning.includes("unknown-model")), true);
});

test("AntigravityUsageProvider uses API pricing and reports unpriced models", async () => {
  const stats = await new AntigravityUsageProvider({
    collectUsage: async () => [
      {
        type: "usage",
        sessionId: "s1",
        responseId: "r1",
        timestamp: 1782304784564,
        modelId: "gemini-3.1-pro",
        input: 250000,
        cacheRead: 100000,
        cacheWrite: 50000,
        output: 1000,
        reasoning: 100
      },
      {
        type: "usage",
        sessionId: "s2",
        responseId: "r2",
        timestamp: 1782304784564,
        modelId: "claude-sonnet-4-6",
        input: 1000,
        cacheRead: 500,
        cacheWrite: 200,
        output: 100,
        reasoning: 0
      },
      {
        type: "usage",
        sessionId: "s3",
        responseId: "r3",
        timestamp: 1782304784564,
        modelId: "gpt-oss-120b",
        input: 1000,
        cacheRead: 0,
        cacheWrite: 0,
        output: 100,
        reasoning: 0
      },
      {
        type: "usage",
        sessionId: "s4",
        responseId: "r4",
        timestamp: 1782304784564,
        modelId: "gemini-3.8-flash-medium",
        input: 1_000_000,
        cacheRead: 1_000_000,
        cacheWrite: 0,
        output: 1_000_000,
        reasoning: 0
      }
    ]
  }).getStats();
  const byModel = new Map(stats.modelUsage.map((row) => [row.modelId, row.totals]));

  assert.ok(Math.abs((byModel.get("gemini-3.1-pro")?.estimatedCredits ?? 0) - 63.2) < 0.0000001);
  assert.ok(Math.abs((byModel.get("claude-sonnet-4-6")?.estimatedCredits ?? 0) - 0.54) < 0.0000001);
  assert.ok(Math.abs((byModel.get("gemini-3.8-flash")?.estimatedCredits ?? 0) - 457.5) < 0.0000001);
  assert.equal(byModel.get("gpt-oss-120b")?.estimatedCredits, 0);
  assert.equal(byModel.get("gpt-oss-120b")?.estimatedCreditsStatus, "unavailable");
  assert.equal(stats.warnings.some((warning) => warning.includes("gpt-oss-120b")), true);
});

test("AntigravityUsageProvider keeps same timestamp responses with different response IDs", async () => {
  const stats = await new AntigravityUsageProvider({
    collectUsage: async () => [
      {
        type: "usage",
        sessionId: "s1",
        responseId: "r1",
        timestamp: 1782304784564,
        modelId: "gemini-3-flash-a",
        input: 10,
        cacheRead: 0,
        cacheWrite: 0,
        output: 1,
        reasoning: 1
      },
      {
        type: "usage",
        sessionId: "s1",
        responseId: "r2",
        timestamp: 1782304784564,
        modelId: "gemini-3-flash-a",
        input: 20,
        cacheRead: 0,
        cacheWrite: 0,
        output: 2,
        reasoning: 1
      }
    ]
  }).getStats();

  assert.equal(stats.summary.totals.eventCount, 2);
  assert.equal(stats.summary.totals.inputTokens, 30);
  assert.equal(stats.summary.totals.cacheReadInputTokens, 0);
  assert.equal(stats.summary.totals.outputTokens, 3);
});

test("AntigravityUsageProvider deduplicates duplicate responses", async () => {
  const duplicate = {
    type: "usage",
    sessionId: "s1",
    responseId: "r1",
    timestamp: 1782304784564,
    modelId: "gemini-3-flash-a",
    input: 10,
    cacheRead: 20,
    cacheWrite: 0,
    output: 1,
    reasoning: 1
  };
  const stats = await new AntigravityUsageProvider({
    collectUsage: async () => [duplicate, duplicate]
  }).getStats();

  assert.equal(stats.summary.filesScanned, 0);
  assert.equal(stats.summary.totals.eventCount, 1);
  assert.equal(stats.summary.totals.inputTokens, 10);
  assert.equal(stats.warnings.some((warning) => warning.includes("Collapsed 1 duplicate")), true);
});

test("AntigravityUsageProvider keeps the largest-total duplicate regardless of order", async () => {
  const base = {
    type: "usage",
    sessionId: "s1",
    responseId: "r1",
    timestamp: 1782304784564,
    modelId: "gemini-3-flash-a",
    reasoning: 1
  };
  // The complete snapshot arrives first and a smaller/partial copy arrives last,
  // so first-write-wins or last-write-wins would both drop tokens.
  const complete = { ...base, input: 100, cacheRead: 200, cacheWrite: 0, output: 10 };
  const partial = { ...base, input: 10, cacheRead: 20, cacheWrite: 0, output: 1 };

  const stats = await new AntigravityUsageProvider({
    collectUsage: async () => [complete, partial]
  }).getStats();

  assert.equal(stats.summary.totals.eventCount, 1);
  assert.equal(stats.summary.totals.inputTokens, 100);
  assert.equal(stats.summary.totals.cacheReadInputTokens, 200);
  assert.equal(stats.summary.totals.outputTokens, 10);
  assert.equal(stats.warnings.some((warning) => warning.includes("Collapsed 1 duplicate")), true);
});

test("AntigravityUsageProvider marks reported cache writes known but leaves unreported ones unavailable", async () => {
  const stats = await new AntigravityUsageProvider({
    collectUsage: async () => [
      {
        type: "usage",
        sessionId: "s1",
        responseId: "with-cache-write",
        timestamp: 1782304784564,
        modelId: "gemini-3-flash-a",
        input: 1000,
        cacheRead: 0,
        cacheWrite: 100,
        output: 10,
        reasoning: 0
      },
      {
        type: "usage",
        sessionId: "s2",
        responseId: "without-cache-write",
        timestamp: 1782304784564,
        modelId: "claude-sonnet-4-6",
        input: 1000,
        cacheRead: 0,
        cacheWrite: 0,
        output: 10,
        reasoning: 0
      }
    ]
  }).getStats();
  const byModel = new Map(stats.modelUsage.map((row) => [row.modelId, row.totals]));

  // A reported cache write is billed, so it must be shown (not hidden as "-").
  assert.equal(byModel.get("gemini-3-flash")?.cacheWriteInputTokens, 100);
  assert.notEqual(byModel.get("gemini-3-flash")?.cacheWriteStatus, "unavailable");
  // The local RPC's unreported cache write stays unknown.
  assert.equal(byModel.get("claude-sonnet-4-6")?.cacheWriteStatus, "unavailable");
});

test("AntigravityUsageProvider does not warn that IDE is closed after empty successful sync", async () => {
  const stats = await new AntigravityUsageProvider({
    collectUsage: async () => []
  }).getStats();

  assert.equal(stats.summary.filesScanned, 0);
  assert.equal(stats.summary.totals.eventCount, 0);
  assert.equal(stats.warnings.some((warning) => warning.includes("Open Antigravity IDE")), false);
});

function antigravityQuotaSummaryPayload(overrides = {}) {
  return {
    response: {
      groups: [
        {
          displayName: "Gemini Models",
          description: "Models within this group: Gemini Flash, Gemini Pro",
          buckets: [
            {
              bucketId: "gemini-weekly",
              displayName: "Weekly Limit",
              window: "weekly",
              remainingFraction: 0.9623046,
              resetTime: "2026-07-02T10:34:04Z"
            },
            {
              bucketId: "gemini-5h",
              displayName: "Five Hour Limit",
              window: "5h",
              remainingFraction: 0.7738277,
              resetTime: "2026-06-25T15:34:04Z"
            }
          ]
        },
        {
          displayName: "Claude and GPT models",
          description: "Models within this group: Claude Opus, Claude Sonnet, GPT-OSS",
          buckets: [
            {
              bucketId: "3p-weekly",
              displayName: "Weekly Limit",
              window: "weekly",
              remainingFraction: 1,
              resetTime: "2026-07-02T13:04:14Z"
            },
            {
              bucketId: "3p-5h",
              displayName: "Five Hour Limit",
              window: "5h",
              remainingFraction: 1,
              resetTime: "2026-06-25T18:04:14Z"
            }
          ]
        }
      ],
      ...overrides
    }
  };
}

test("Antigravity quota parser reads confirmed RetrieveUserQuotaSummary buckets", () => {
  const entries = parseAntigravityQuotaEntries(antigravityQuotaSummaryPayload().response.groups);
  const byId = new Map(entries.map((entry) => [entry.limitId, entry]));

  assert.equal(entries.length, 4);
  assert.equal(byId.get("gemini-5h")?.scope, "primary");
  assert.equal(byId.get("gemini-5h")?.windowMinutes, 300);
  assert.equal(byId.get("gemini-weekly")?.scope, "secondary");
  assert.equal(byId.get("gemini-weekly")?.windowMinutes, 10080);
  assert.equal(byId.get("gemini-weekly")?.resetAt, Date.parse("2026-07-02T10:34:04Z"));
  assert.equal(byId.get("gemini-weekly")?.remainingFraction, 0.9623046);
  assert.equal(byId.get("gemini-5h")?.modelScope, "gemini");
  assert.equal(byId.get("3p-5h")?.modelScope, "third-party");
  assert.equal(byId.get("3p-5h")?.remainingFraction, 1);
});

test("Antigravity quota parser rejects unsupported buckets and unknown groups", () => {
  const entries = parseAntigravityQuotaEntries([
    {
      displayName: "Gemini Models",
      description: "Models within this group: Gemini Flash",
      buckets: [
        {
          bucketId: "bad-window",
          window: "monthly",
          remainingFraction: 0.5,
          resetTime: "2026-07-02T10:34:04Z"
        },
        {
          bucketId: "bad-fraction",
          window: "5h",
          remainingFraction: 2,
          resetTime: "2026-07-02T10:34:04Z"
        },
        {
          bucketId: "bad-reset",
          window: "5h",
          remainingFraction: 0.5,
          resetTime: "not-a-date"
        },
        {
          bucketId: "good",
          window: "5h",
          remainingFraction: 0.5,
          resetTime: "2026-07-02T10:34:04Z"
        }
      ]
    },
    {
      displayName: "Autocomplete",
      description: "Non-agent quota",
      buckets: [
        {
          bucketId: "autocomplete-5h",
          window: "5h",
          remainingFraction: 0.1,
          resetTime: "2026-07-02T10:34:04Z"
        }
      ]
    }
  ]);

  assert.deepEqual(entries.map((entry) => entry.limitId), ["good"]);
});

function antigravityUserStatusPayload(userTier, overrides = {}) {
  return {
    userStatus: {
      email: "user@example.com",
      planStatus: {
        planInfo: {
          teamsTier: "TEAMS_TIER_PRO",
          planName: "Pro",
          monthlyPromptCredits: 50000,
          monthlyFlowCredits: 150000
        },
        availablePromptCredits: 500,
        availableFlowCredits: 100
      },
      acceptedLatestTermsOfService: true,
      ...(userTier === undefined ? {} : { userTier }),
      ...overrides
    }
  };
}

test("Antigravity user status resolves plan from userTier instead of legacy planInfo.planName", () => {
  const freeStatus = parseAntigravityUserStatus(
    antigravityUserStatusPayload({
      id: "free-tier",
      name: "Antigravity",
      description: "Gemini-powered code suggestions and chat in multiple IDEs",
      isDefault: true
    })
  );
  assert.equal(freeStatus.planName, "Free");
  assert.equal(freeStatus.email, "user@example.com");

  const proStatus = parseAntigravityUserStatus(
    antigravityUserStatusPayload({
      id: "g1-pro-tier",
      name: "Google AI Pro",
      description: "Google AI Pro",
      upgradeSubscriptionUri: "https://antigravity.google/g1-upgrade",
      upgradeSubscriptionText:
        "You can upgrade to a Google AI Ultra plan to receive higher rate limits.",
      upgradeButtonText: "Upgrade to AI Ultra"
    })
  );
  assert.equal(proStatus.planName, "Pro");

  const expectedByTierId = [
    ["g1-plus-tier", "Plus"],
    ["g1-ultra-tier", "Ultra"],
    ["g1-ultra-5x-tier", "Ultra 5x"],
    ["g1-ultra-20x-tier", "Ultra 20x"],
    ["gdp-premium-tier", "GDP Premium"],
    ["standard-tier", "Standard"],
    ["legacy-tier", "Legacy"],
    ["enterprise-tier", "Enterprise"],
    ["gcp-standard-tier", "GCP Standard"],
    ["gcp-enterprise-tier", "GCP Enterprise"],
    ["gcp-ge-standard-tier", "Enterprise Standard"],
    ["gcp-ge-plus-tier", "Enterprise Plus"],
    ["gcp-ge-ultra-tier", "Enterprise Ultra"],
    ["ge-workspace-business-standard-tier", "Workspace Standard"],
    ["agy-business-paygo-tier", "Pay As You Go"]
  ];
  for (const [id, expected] of expectedByTierId) {
    assert.equal(
      parseAntigravityUserStatus(antigravityUserStatusPayload({ id })).planName,
      expected
    );
  }

  const unmappedStatus = parseAntigravityUserStatus(
    antigravityUserStatusPayload({
      id: "custom-org-tier",
      name: "Custom Org Plan",
      description: "Custom Org Plan"
    })
  );
  assert.equal(unmappedStatus.planName, "Custom Org Plan");

  const missingTierStatus = parseAntigravityUserStatus(
    antigravityUserStatusPayload(undefined)
  );
  assert.equal(missingTierStatus.planName, null);
});

test("AntigravityUsageProvider sets dashboard planType and report plan_id from GetUserStatus userTier", async () => {
  async function runWithUserStatus(userStatusPayload) {
    const body = JSON.stringify(userStatusPayload);
    const originalRequest = https.request;
    https.request = (_options, callback) =>
      Object.assign(
        new Writable({
          write: (_chunk, _encoding, done) => done(),
          final: (done) => {
            callback(
              Object.assign(Readable.from([Buffer.from(body)]), {
                statusCode: 200
              })
            );
            done();
          }
        }),
        { setTimeout: () => {} }
      );
    syncBuiltinESMExports();
    try {
      const stats = await new AntigravityUsageProvider({
        findConnection: async () => ({
          server: { port: 44321, csrfToken: "test-csrf" },
          quotaSummary: antigravityQuotaSummaryPayload()
        }),
        collectUsage: async () => [
          {
            type: "usage",
            sessionId: "s1",
            responseId: "r1",
            timestamp: Date.parse("2026-06-25T12:00:00.000Z"),
            modelId: "gemini-3-flash-a",
            input: 100,
            cacheRead: 10,
            cacheWrite: 0,
            output: 20,
            reasoning: 0
          }
        ]
      }).getStats();
      const reports = await buildAnonymousUsageReports([stats]);
      return { stats, reports };
    } finally {
      https.request = originalRequest;
      syncBuiltinESMExports();
    }
  }

  const freeResult = await runWithUserStatus(
    antigravityUserStatusPayload({
      id: "free-tier",
      name: "Antigravity",
      description: "Gemini-powered code suggestions and chat in multiple IDEs",
      isDefault: true
    })
  );
  assert.deepEqual(freeResult.stats.summary.distinctPlanTypes, ["Free"]);
  assert.ok(freeResult.stats.primaryLimitWindows.length > 0);
  for (const row of [
    ...freeResult.stats.primaryLimitWindows,
    ...freeResult.stats.secondaryLimitWindows
  ]) {
    assert.equal(row.planType, "Free");
  }
  assert.ok(freeResult.reports.length > 0);
  for (const report of freeResult.reports) {
    assert.equal(report.plan_id, "Free");
  }

  const proResult = await runWithUserStatus(
    antigravityUserStatusPayload({
      id: "g1-pro-tier",
      name: "Google AI Pro",
      description: "Google AI Pro"
    })
  );
  assert.deepEqual(proResult.stats.summary.distinctPlanTypes, ["Pro"]);
  assert.ok(proResult.stats.primaryLimitWindows.length > 0);
  for (const row of [
    ...proResult.stats.primaryLimitWindows,
    ...proResult.stats.secondaryLimitWindows
  ]) {
    assert.equal(row.planType, "Pro");
  }
  assert.ok(proResult.reports.length > 0);
  for (const report of proResult.reports) {
    assert.equal(report.plan_id, "Pro");
  }
});


test("AntigravityUsageProvider reconstructs confirmed quota buckets by model pool and window", async () => {
  const payload = antigravityQuotaSummaryPayload();
  const stats = await new AntigravityUsageProvider({
    collectQuota: async () => ({
      fetchedAt: Date.parse("2026-06-25T14:00:00.000Z"),
      entries: parseAntigravityQuotaEntries(payload.response.groups),
      planType: "pro",
      userIdHash: "antigravity-user"
    }),
    collectUsage: async () => [
      {
        type: "usage",
        sessionId: "s1",
        responseId: "gemini-in-5h",
        timestamp: Date.parse("2026-06-25T12:00:00.000Z"),
        modelId: "gemini-3-flash-a",
        input: 100,
        cacheRead: 10,
        cacheWrite: 5,
        output: 20,
        reasoning: 3
      },
      {
        type: "usage",
        sessionId: "s2",
        responseId: "gemini-out-5h",
        timestamp: Date.parse("2026-06-25T10:00:00.000Z"),
        modelId: "gemini-3-flash-a",
        input: 1000,
        cacheRead: 0,
        cacheWrite: 0,
        output: 10,
        reasoning: 0
      },
      {
        type: "usage",
        sessionId: "s3",
        responseId: "claude-in-3p",
        timestamp: Date.parse("2026-06-25T14:00:00.000Z"),
        modelId: "claude-sonnet-4-6",
        input: 200,
        cacheRead: 20,
        cacheWrite: 10,
        output: 30,
        reasoning: 5
      },
      {
        type: "usage",
        sessionId: "s4",
        responseId: "gpt-in-3p",
        timestamp: Date.parse("2026-06-25T15:00:00.000Z"),
        modelId: "gpt-oss-120b",
        input: 300,
        cacheRead: 0,
        cacheWrite: 0,
        output: 40,
        reasoning: 0
      }
    ]
  }).getStats();
  const primary = new Map(stats.primaryLimitWindows.map((row) => [row.limitId, row]));
  const secondary = new Map(stats.secondaryLimitWindows.map((row) => [row.limitId, row]));

  assert.deepEqual(stats.analytics, {
    agentName: "Antigravity",
    userIdHash: "antigravity-user"
  });
  assert.deepEqual([...primary.keys()].sort(), ["3p-5h", "gemini-5h"]);
  assert.deepEqual([...secondary.keys()].sort(), ["3p-weekly", "gemini-weekly"]);
  assert.ok(Math.abs((primary.get("gemini-5h")?.maxUsedPercent ?? 0) - 22.61723) < 0.00001);
  assert.equal(primary.get("3p-5h")?.maxUsedPercent, 0);
  assert.equal(primary.get("gemini-5h")?.totals.inputTokens, 100);
  assert.equal(primary.get("gemini-5h")?.eventCount, 1);
  assert.equal(primary.get("3p-5h")?.totals.inputTokens, 500);
  assert.equal(primary.get("3p-5h")?.eventCount, 2);
  assert.equal(secondary.get("gemini-weekly")?.totals.inputTokens, 100);
  assert.equal(secondary.get("3p-weekly")?.totals.inputTokens, 500);
});

test("AntigravityUsageProvider reconstructs live quota windows from quota snapshot and usage records", async () => {
  const resetAt = Date.parse("2026-06-24T15:00:00.000Z");
  const fetchedAt = Date.parse("2026-06-24T12:45:00.000Z");
  const stats = await new AntigravityUsageProvider({
    collectQuota: async () => ({
      fetchedAt,
      planType: "google-ai-pro",
      userIdHash: null,
      entries: [
        {
          limitId: "gemini-primary",
          modelScope: "gemini",
          remainingFraction: 0.25,
          resetAt,
          windowMinutes: 300,
          scope: "primary"
        }
      ]
    }),
    collectUsage: async () => [
      {
        type: "usage",
        sessionId: "s1",
        responseId: "in-window",
        timestamp: Date.parse("2026-06-24T11:00:00.000Z"),
        modelId: "gemini-3-flash-a",
        input: 100,
        cacheRead: 20,
        cacheWrite: 5,
        output: 10,
        reasoning: 3
      },
      {
        type: "usage",
        sessionId: "s2",
        responseId: "outside-window",
        timestamp: Date.parse("2026-06-24T09:59:59.000Z"),
        modelId: "gemini-3-flash-a",
        input: 1000,
        cacheRead: 0,
        cacheWrite: 0,
        output: 10,
        reasoning: 0
      },
      {
        type: "usage",
        sessionId: "s3",
        responseId: "wrong-model",
        timestamp: Date.parse("2026-06-24T11:30:00.000Z"),
        modelId: "claude-sonnet-4-6",
        input: 500,
        cacheRead: 0,
        cacheWrite: 0,
        output: 10,
        reasoning: 0
      }
    ]
  }).getStats();

  assert.equal(stats.primaryLimitWindows.length, 1);
  assert.equal(stats.secondaryLimitWindows.length, 0);
  const row = stats.primaryLimitWindows[0];
  assert.equal(row.limitId, "gemini-primary");
  assert.equal(row.planType, "google-ai-pro");
  assert.equal(row.windowMinutes, 300);
  assert.equal(row.startTimeUtcIso, "2026-06-24T10:00:00.000Z");
  assert.equal(row.endTimeUtcIso, "2026-06-24T15:00:00.000Z");
  // first/last-seen reflect the single in-window usage record (11:00), not the fetch time.
  assert.equal(row.firstSeenUtcIso, "2026-06-24T11:00:00.000Z");
  assert.equal(row.lastSeenUtcIso, "2026-06-24T11:00:00.000Z");
  assert.equal(row.minUsedPercent, 75);
  assert.equal(row.maxUsedPercent, 75);
  assert.equal(row.eventCount, 1);
  assert.equal(row.totals.eventCount, 1);
  assert.equal(row.totals.inputTokens, 100);
  assert.equal(row.totals.cacheReadInputTokens, 20);
  assert.equal(row.totals.cacheWriteInputTokens, 5);
  assert.equal(row.totals.outputTokens, 10);
  assert.deepEqual(stats.summary.distinctPlanTypes, ["google-ai-pro"]);
});

test("AntigravityUsageProvider returns live quota windows when usage collection fails", async () => {
  const resetAt = Date.parse("2026-06-24T15:00:00.000Z");
  const stats = await new AntigravityUsageProvider({
    collectUsage: async () => {
      throw new Error("sync failed");
    },
    collectQuota: async () => ({
      fetchedAt: Date.parse("2026-06-24T12:45:00.000Z"),
      planType: "unknown",
      userIdHash: null,
      entries: [
        {
          limitId: "shared-primary",
          modelScope: "gemini",
          remainingFraction: 0.6,
          resetAt,
          windowMinutes: 300,
          scope: "primary"
        }
      ]
    })
  }).getStats();

  assert.equal(stats.summary.tokenEvents, 0);
  assert.equal(stats.primaryLimitWindows.length, 1);
  assert.equal(stats.primaryLimitWindows[0].maxUsedPercent, 40);
  assert.equal(stats.primaryLimitWindows[0].eventCount, 0);
  assert.equal(stats.primaryLimitWindows[0].totals.eventCount, 0);
  assert.equal(stats.warnings.some((warning) => warning.includes("Antigravity usage")), true);
});

test("AntigravityUsageProvider returns historical usage when quota collection fails", async () => {
  const stats = await new AntigravityUsageProvider({
    collectQuota: async () => {
      throw new Error("quota failed");
    },
    collectUsage: async () => [
      {
        type: "usage",
        sessionId: "s1",
        responseId: "r1",
        timestamp: 1782304784564,
        modelId: "gemini-3-flash-a",
        input: 10,
        cacheRead: 0,
        cacheWrite: 0,
        output: 1,
        reasoning: 0
      }
    ]
  }).getStats();

  assert.equal(stats.summary.tokenEvents, 1);
  assert.equal(stats.primaryLimitWindows.length, 0);
  assert.equal(stats.warnings.some((warning) => warning.includes("Live Antigravity quota is unavailable")), true);
});

test("AntigravityUsageProvider does not import Tokscale cache as IDE sync", async () => {
  await withTempRoot(async (root) => {
    await writeTokscaleAntigravitySession(root, "session-1.jsonl", [
      JSON.stringify({
        type: "usage",
        sessionId: "s1",
        responseId: "r1",
        timestamp: 1782304784564,
        modelId: "gemini-3-flash-a",
        input: 10,
        cacheRead: 20,
        cacheWrite: 3,
        output: 4,
        reasoning: 2
      })
    ]);

    const stats = await new AntigravityUsageProvider({
      collectUsage: async () => []
    }).getStats();
    const importedFile = path.join(root, ".letmecode", "cache", "antigravity", "sessions", "session-1.jsonl");

    assert.equal(await fileExists(importedFile), false);
    assert.equal(stats.summary.filesScanned, 0);
    assert.equal(stats.summary.totals.eventCount, 0);
    assert.equal(stats.summary.totals.inputTokens, 0);
    assert.equal(stats.warnings.some((warning) => warning.includes("Imported existing normalized Antigravity usage cache")), false);
  });
});

test("CopilotUsageProvider parses only VS Code OTEL usage and ignores old session-state metrics", async () => {
  await withTempRoot(async (root) => {
    await writeCopilotSession(root, "cli-session/events.jsonl", [
      JSON.stringify({
        type: "session.shutdown",
        timestamp: "2026-06-18T20:00:00.000Z",
        data: {
          modelMetrics: {
            "gpt-5-mini": {
              requests: { count: 2, cost: 0.25 },
              usage: {
                inputTokens: 100,
                cacheReadTokens: 40,
                outputTokens: 10,
                reasoningTokens: 3
              }
            }
          }
        }
      })
    ]);

    await writeCopilotOtel(root, [
      JSON.stringify({
        hrTime: [1781800000, 0],
        attributes: {
          "gen_ai.response.model": "gpt-4.1",
          "gen_ai.operation.name": "chat",
          "gen_ai.usage.input_tokens": 30,
          "gen_ai.usage.cache_read.input_tokens": 5,
          "gen_ai.usage.output_tokens": 7
        }
      })
    ]);

    const stats = await new CopilotUsageProvider({ root, env: {}, fetchUserInfo: copilotNoQuota }).getStats();
    assert.equal(stats.providerId, "copilot");
    assert.equal(stats.providerLabel, "Copilot");
    assert.equal(stats.summary.filesScanned, 1);
    assert.equal(stats.summary.tokenEvents, 1);
    assert.equal(stats.summary.totals.inputTokens, 25);
    assert.equal(stats.summary.totals.cacheReadInputTokens, 5);
    assert.equal(stats.summary.totals.outputTokens, 7);
    assert.equal(stats.summary.totals.reasoningOutputTokens, 0);
    assert.equal(stats.summary.totals.estimatedCredits, 0);
    assert.deepEqual(stats.summary.distinctPlanTypes, []);
    assert.deepEqual(
      stats.modelUsage.map((row) => row.modelId).sort(),
      ["gpt-4.1"]
    );
    assert.equal(stats.dayUsage.length > 0, true);
  });
});

test("CopilotUsageProvider ignores generic OTLP log envelopes", async () => {
  await withTempRoot(async (root) => {
    await writeCopilotOtel(root, [
      JSON.stringify({
        resourceLogs: [
          {
            scopeLogs: [
              {
                logRecords: [
                  {
                    timeUnixNano: "1781800000000000000",
                    body: {
                      attributes: {
                        "gen_ai.response.model": "gpt-4.1",
                        "gen_ai.operation.name": "chat",
                        "gen_ai.usage.input_tokens": 30,
                        "gen_ai.usage.cache_read.input_tokens": 5,
                        "gen_ai.usage.output_tokens": 7
                      }
                    }
                  }
                ]
              }
            ]
          }
        ]
      })
    ]);

    const stats = await new CopilotUsageProvider({ root, env: {}, fetchUserInfo: copilotNoQuota }).getStats();

    assert.equal(stats.summary.tokenEvents, 0);
    assert.equal(stats.summary.totals.cacheReadInputTokens, 0);
    assert.equal(stats.dayUsage.length, 0);
  });
});

test("CopilotUsageProvider ignores OTLP key/value attributes and unix nano timestamps", async () => {
  await withTempRoot(async (root) => {
    await writeCopilotOtel(root, [
      JSON.stringify({
        resourceSpans: [
          {
            scopeSpans: [
              {
                spans: [
                  {},
                  {
                    startTimeUnixNano: "1782130578148000000",
                    attributes: [
                      { key: "gen_ai.response.model", value: { stringValue: "gpt-5-mini" } },
                      { key: "gen_ai.operation.name", value: { stringValue: "chat" } },
                      { key: "gen_ai.usage.input_tokens", value: { intValue: "100000" } },
                      { key: "gen_ai.usage.input_tokens.cached", value: { intValue: "40000" } },
                      { key: "gen_ai.usage.output_tokens", value: { intValue: "1000" } }
                    ]
                  }
                ]
              }
            ]
          }
        ]
      })
    ]);

    const stats = await new CopilotUsageProvider({ root, env: {}, fetchUserInfo: copilotNoQuota }).getStats();

    assert.equal(stats.summary.tokenEvents, 0);
    assert.equal(stats.summary.totals.inputTokens, 0);
    assert.equal(stats.summary.totals.cacheReadInputTokens, 0);
    assert.equal(stats.dayUsage.length, 0);
  });
});

test("CopilotUsageProvider prefers completion time (startTime over hrTime)", async () => {
  await withTempRoot(async (root) => {
    await writeCopilotOtel(root, [
      JSON.stringify({
        startTime: [1782130578, 148000000],
        hrTime: [1782206354, 661000000],
        attributes: {
          "gen_ai.response.model": "gpt-4.1",
          "gen_ai.operation.name": "chat",
          "gen_ai.usage.input_tokens": 50,
          "gen_ai.usage.output_tokens": 9
        }
      })
    ]);

    const stats = await new CopilotUsageProvider({ root, env: {}, fetchUserInfo: copilotNoQuota }).getStats();

    // startTime (1782130578) wins over hrTime (1782206354), which are on
    // different days; the day bucket reflects the startTime day.
    const startDay = new Date(1782130578 * 1000).toISOString().slice(0, 10);
    const hrDay = new Date(1782206354 * 1000).toISOString().slice(0, 10);
    assert.notEqual(startDay, hrDay);
    assert.equal(stats.summary.tokenEvents, 1);
    assert.equal(stats.dayUsage.length, 1);
    assert.equal(stats.dayUsage[0].dayKey, startDay);
  });
});

test("CopilotUsageProvider parses file exporter hrTime timestamps", async () => {
  await withTempRoot(async (root) => {
    await writeCopilotOtel(root, [
      JSON.stringify({
        hrTime: [1782206354, 661000000],
        hrTimeObserved: [1782206354, 661000000],
        attributes: {
          "gen_ai.response.model": "gpt-4.1",
          "gen_ai.operation.name": "chat",
          "gen_ai.usage.input_tokens": 50,
          "gen_ai.usage.output_tokens": 9
        }
      })
    ]);

    const stats = await new CopilotUsageProvider({ root, env: {}, fetchUserInfo: copilotNoQuota }).getStats();

    assert.equal(stats.summary.tokenEvents, 1);
    assert.equal(stats.dayUsage.length, 1);
    assert.equal(stats.dayUsage[0].dayKey, "2026-06-23");
  });
});

test("CopilotUsageProvider estimates credits when Copilot telemetry omits premium request cost", async () => {
  await withTempRoot(async (root) => {
    await writeCopilotOtel(root, [
      JSON.stringify({
        hrTime: [1782130578, 148000000],
        attributes: {
          "gen_ai.response.model": "gpt-5.4-2026-03-01",
          "gen_ai.operation.name": "chat",
          "gen_ai.usage.input_tokens": 84275,
          "gen_ai.usage.output_tokens": 328
        }
      })
    ]);

    const stats = await new CopilotUsageProvider({ root, env: {}, fetchUserInfo: copilotNoQuota }).getStats();

    assert.equal(stats.summary.tokenEvents, 1);
    assert.equal(stats.modelUsage[0].modelId, "gpt-5.4-2026-03-01");
    assert.equal(stats.modelUsage[0].totals.estimatedCredits, 0);
    assert.equal(stats.modelUsage[0].totals.estimatedCreditsStatus, "unavailable");
    assert.equal(stats.modelUsage[0].totals.cacheReadStatus, "unavailable");
    assert.equal(stats.modelUsage[0].totals.cacheWriteStatus, "unavailable");
  });
});

test("CopilotUsageProvider estimates credits for GPT-5 mini OTEL usage", async () => {
  await withTempRoot(async (root) => {
    await writeCopilotOtel(root, [
      JSON.stringify({
        hrTime: [1782130578, 148000000],
        attributes: {
          "gen_ai.response.model": "gpt-5-mini",
          "gen_ai.operation.name": "chat",
          "gen_ai.usage.input_tokens": 100000,
          "gen_ai.usage.cache_read.input_tokens": 40000,
          "gen_ai.usage.output_tokens": 1000
        }
      })
    ]);

    const stats = await new CopilotUsageProvider({ root, env: {}, fetchUserInfo: copilotNoQuota }).getStats();

    assert.equal(stats.summary.tokenEvents, 1);
    assert.equal(stats.modelUsage[0].modelId, "gpt-5-mini");
    assert.ok(Math.abs(stats.modelUsage[0].totals.estimatedCredits - 1.8) < 0.0000001);
  });
});

test("CopilotUsageProvider reads dotted cache attributes and Claude cache-write usage", async () => {
  await withTempRoot(async (root) => {
    await writeCopilotOtel(root, [
      JSON.stringify({
        hrTime: [1782130578, 148000000],
        attributes: {
          "gen_ai.response.model": "claude-haiku-4-5-20251001",
          "gen_ai.operation.name": "chat",
          "gen_ai.usage.input_tokens": 100000,
          "gen_ai.usage.cache_read.input_tokens": 20000,
          "gen_ai.usage.cache_creation.input_tokens": 10000,
          "gen_ai.usage.output_tokens": 1000,
          "gen_ai.usage.reasoning.output_tokens": 1500
        }
      })
    ]);

    const stats = await new CopilotUsageProvider({ root, env: {}, fetchUserInfo: copilotNoQuota }).getStats();

    // Reported input INCLUDES cache-read but NOT cache-write, so uncached input
    // subtracts only cache-read (100000 - 20000); cache-write is additive.
    assert.equal(stats.summary.tokenEvents, 1);
    assert.equal(stats.summary.totals.cacheReadInputTokens, 20000);
    assert.equal(stats.summary.totals.inputTokens, 80000);
    assert.equal(stats.summary.totals.cacheWriteInputTokens, 10000);
    assert.equal(stats.summary.totals.outputTokens, 1000);
    assert.equal(stats.summary.totals.reasoningOutputTokens, 1000);
    assert.equal(stats.summary.totals.totalTokens, 111000);
    assert.ok(Math.abs(stats.summary.totals.estimatedCredits - 9.95) < 0.0000001);
  });
});

test("CopilotUsageProvider leaves GPT-4o mini credits unknown and estimates Claude Haiku Copilot models", async () => {
  await withTempRoot(async (root) => {
    await writeCopilotOtel(root, [
      JSON.stringify({
        hrTime: [1782130578, 148000000],
        attributes: {
          "gen_ai.response.model": "gpt-4o-mini-2024-07-18",
          "gen_ai.operation.name": "chat",
          "gen_ai.usage.input_tokens": 20527,
          "gen_ai.usage.output_tokens": 283
        }
      }),
      JSON.stringify({
        hrTime: [1782130580, 148000000],
        attributes: {
          "gen_ai.response.model": "claude-haiku-4-5-20251001",
          "gen_ai.operation.name": "chat",
          "gen_ai.usage.input_tokens": 261123,
          "gen_ai.usage.output_tokens": 874
        }
      })
    ]);

    const stats = await new CopilotUsageProvider({ root, env: {}, fetchUserInfo: copilotNoQuota }).getStats();
    const byModel = new Map(stats.modelUsage.map((row) => [row.modelId, row.totals]));

    assert.equal(byModel.get("gpt-4o-mini-2024-07-18")?.estimatedCredits, 0);
    assert.equal(byModel.get("gpt-4o-mini-2024-07-18")?.estimatedCreditsStatus, "unavailable");
    assert.equal(byModel.get("claude-haiku-4-5-20251001")?.estimatedCredits, 0);
    assert.equal(byModel.get("claude-haiku-4-5-20251001")?.estimatedCreditsStatus, "unavailable");
  });
});

test("CopilotUsageProvider treats Copilot NES and suggestion models as non-billable", async () => {
  await withTempRoot(async (root) => {
    await writeCopilotOtel(root, [
      JSON.stringify({
        hrTime: [1782130578, 148000000],
        attributes: {
          "gen_ai.response.model": "copilot-nes",
          "gen_ai.operation.name": "chat",
          "gen_ai.usage.input_tokens": 1000,
          "gen_ai.usage.output_tokens": 20
        }
      }),
      JSON.stringify({
        hrTime: [1782130580, 148000000],
        attributes: {
          "gen_ai.response.model": "copilot-suggestion-2026-01-01",
          "gen_ai.operation.name": "chat",
          "gen_ai.usage.input_tokens": 2000,
          "gen_ai.usage.output_tokens": 30
        }
      })
    ]);

    const stats = await new CopilotUsageProvider({ root, env: {}, fetchUserInfo: copilotNoQuota }).getStats();
    const byModel = new Map(stats.modelUsage.map((row) => [row.modelId, row.totals]));

    assert.equal(stats.summary.totals.inputTokens, 3000);
    assert.equal(stats.summary.totals.outputTokens, 50);
    assert.equal(stats.summary.totals.estimatedCredits, 0);
    assert.equal(byModel.get("copilot-nes")?.estimatedCredits, 0);
    assert.equal(byModel.get("copilot-suggestion-2026-01-01")?.estimatedCredits, 0);
  });
});

test("CopilotUsageProvider uses API rates for large GPT-5.4 and GPT-5.5 chat calls", async () => {
  await withTempRoot(async (root) => {
    await writeCopilotOtel(root, [
      JSON.stringify({
        hrTime: [1782130578, 148000000],
        attributes: {
          "gen_ai.response.model": "gpt-5.4-2026-03-01",
          "gen_ai.operation.name": "chat",
          "gen_ai.usage.input_tokens": 272001,
          "gen_ai.usage.output_tokens": 1000
        }
      }),
      JSON.stringify({
        hrTime: [1782130580, 148000000],
        attributes: {
          "gen_ai.response.model": "gpt-5.5-2026-06-01",
          "gen_ai.operation.name": "chat",
          "gen_ai.usage.input_tokens": 272001,
          "gen_ai.usage.cache_read.input_tokens": 72001,
          "gen_ai.usage.output_tokens": 1000
        }
      })
    ]);

    const stats = await new CopilotUsageProvider({ root, env: {}, fetchUserInfo: copilotNoQuota }).getStats();
    const byModel = new Map(stats.modelUsage.map((row) => [row.modelId, row.totals]));

    assert.equal(byModel.get("gpt-5.4-2026-03-01")?.estimatedCredits, 0);
    assert.equal(byModel.get("gpt-5.4-2026-03-01")?.estimatedCreditsStatus, "unavailable");
    assert.ok(Math.abs((byModel.get("gpt-5.5-2026-06-01")?.estimatedCredits ?? 0) - 211.7001) < 0.0000001);
  });
});

test("CopilotUsageProvider does not infer missing cache telemetry for large calls", async () => {
  await withTempRoot(async (root) => {
    await writeCopilotOtel(root, [
      JSON.stringify({
        hrTime: [1782130578, 148000000],
        attributes: {
          "gen_ai.response.model": "gemini-3.1-pro",
          "gen_ai.operation.name": "chat",
          "gen_ai.usage.input_tokens": 200001,
          "gen_ai.usage.output_tokens": 1000
        }
      })
    ]);

    const stats = await new CopilotUsageProvider({ root, env: {}, fetchUserInfo: copilotNoQuota }).getStats();

    assert.equal(stats.summary.totals.estimatedCredits, 0);
    assert.equal(stats.summary.totals.estimatedCreditsStatus, "unavailable");
  });
});

test("CopilotUsageProvider counts only Copilot chat spans instead of invoke_agent aggregate usage", async () => {
  await withTempRoot(async (root) => {
    await writeCopilotOtel(root, [
      JSON.stringify({
        hrTime: [1782130578, 148000000],
        attributes: {
          "gen_ai.trace.id": "trace-agent-1",
          "gen_ai.response.model": "gpt-5.4-2026-03-01",
          "gen_ai.operation.name": "chat",
          "gen_ai.usage.input_tokens": 84275,
          "gen_ai.usage.output_tokens": 328
        }
      }),
      JSON.stringify({
        hrTime: [1782130578, 154000000],
        attributes: {
          "gen_ai.trace.id": "trace-agent-1",
          "event.name": "copilot_chat.agent.turn",
          "gen_ai.operation.name": "invoke_agent",
          "turn.index": 0,
          "gen_ai.usage.input_tokens": 84275,
          "gen_ai.usage.output_tokens": 328
        }
      })
    ]);

    const stats = await new CopilotUsageProvider({ root, env: {}, fetchUserInfo: copilotNoQuota }).getStats();

    // The invoke_agent record is an aggregate (agent-summary-span) sharing the
    // chat span's trace, so it is suppressed; only the granular chat span counts.
    assert.equal(stats.summary.tokenEvents, 1);
    assert.equal(stats.summary.totals.inputTokens, 84275);
    assert.deepEqual(stats.modelUsage.map((row) => row.modelId), ["gpt-5.4-2026-03-01"]);
  });
});

test("configureCopilotVsCodeLogging writes user settings for file OTEL export", async () => {
  await withTempRoot(async (root) => {
    const settingsPath = path.join(root, "Code", "User", "settings.json");
    const outfile = path.join(root, ".copilot", "otel", "vscode.jsonl");
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(
      settingsPath,
      [
        "{",
        "    // Keep this comment",
        '    "editor.tabSize": 2,',
        '    "example.url": "https://example.com/path//inside-string"',
        "}",
        ""
      ].join("\n"),
      "utf8"
    );

    const result = await configureCopilotVsCodeLogging({ root, settingsPath });
    const rawSettings = await fs.readFile(settingsPath, "utf8");
    const settings = parseJsonc(rawSettings);

    assert.equal(result.changed, true);
    assert.equal(result.outfile, outfile);
    assert.equal(result.settingsPath, settingsPath);
    assert.equal(await fileExists(outfile), false);
    assert.equal(rawSettings.includes("// Keep this comment"), true);
    assert.equal(settings["example.url"], "https://example.com/path//inside-string");
    assert.equal(settings["editor.tabSize"], 2);
    assert.equal(settings["github.copilot.chat.otel.enabled"], true);
    assert.equal(settings["github.copilot.chat.otel.exporterType"], "file");
    assert.equal(settings["github.copilot.chat.otel.outfile"], outfile);
    assert.equal(settings["github.copilot.chat.otel.captureContent"], false);

    const unchangedResult = await configureCopilotVsCodeLogging({ root, settingsPath });
    assert.equal(unchangedResult.changed, false);
  });
});

test("configureCopilotVsCodeLogging falls back to Insiders when Stable user settings root is missing", async () => {
  await withTempRoot(async (root) => {
    const insidersSettingsPath = path.join(root, ".config", "Code - Insiders", "User", "settings.json");
    await fs.mkdir(path.dirname(insidersSettingsPath), { recursive: true });

    const result = await configureCopilotVsCodeLogging({ root });

    assert.equal(result.settingsPath, insidersSettingsPath);
    assert.equal(await fileExists(path.join(root, ".config", "Code", "User", "settings.json")), false);

    const settings = parseJsonc(await fs.readFile(insidersSettingsPath, "utf8"));
    assert.equal(settings["github.copilot.chat.otel.enabled"], true);
    assert.equal(settings["github.copilot.chat.otel.exporterType"], "file");
    assert.equal(settings["github.copilot.chat.otel.outfile"], path.join(root, ".copilot", "otel", "vscode.jsonl"));
    assert.equal(settings["github.copilot.chat.otel.captureContent"], false);
  });
});

test("CopilotUsageProvider warns when VS Code logging is enabled but no OTEL file exists yet", async () => {
  await withTempRoot(async (root) => {
    const outfile = path.join(root, ".copilot", "otel", "vscode.jsonl");
    const settingsPath = path.join(root, ".config", "Code", "User", "settings.json");
    await fs.mkdir(path.dirname(settingsPath), { recursive: true });
    await fs.writeFile(
      settingsPath,
      JSON.stringify(
        {
          "github.copilot.chat.otel.enabled": true,
          "github.copilot.chat.otel.exporterType": "file",
          "github.copilot.chat.otel.outfile": outfile
        },
        null,
        2
      ),
      "utf8"
    );

    const stats = await new CopilotUsageProvider({ root, env: {}, fetchUserInfo: copilotNoQuota }).getStats();

    assert.equal(stats.summary.tokenEvents, 0);
    assert.equal(
      stats.warnings.some((warning) => warning.includes("has not been created yet")),
      true
    );
  });
});

test("CopilotUsageProvider returns OTEL usage even when quota loading fails", async () => {
  await withTempRoot(async (root) => {
    await writeCopilotOtel(root, [
      JSON.stringify({
        hrTime: [1782130578, 148000000],
        attributes: {
          "gen_ai.response.model": "gpt-5-mini",
          "gen_ai.operation.name": "chat",
          "gen_ai.usage.input_tokens": 120,
          "gen_ai.usage.output_tokens": 12
        }
      })
    ]);

    const stats = await new CopilotUsageProvider({
      root,
      env: {},
      fetchUserInfo: async () => {
        throw new Error("quota down");
      }
    }).getStats();

    assert.equal(stats.summary.tokenEvents, 1);
    assert.equal(stats.summary.totals.inputTokens, 120);
    assert.equal(stats.primaryLimitWindows.length, 0);
    assert.equal(
      stats.warnings.some((w) => w.includes("plan and quota are unavailable")),
      true
    );
  });
});

test("CopilotUsageProvider returns quota windows even when no OTEL files exist", async () => {
  await withTempRoot(async (root) => {
    const stats = await new CopilotUsageProvider({
      root,
      env: {},
      fetchUserInfo: async () => ({
        quotaInfo: {
          plan: "copilot_pro",
          quotas: [{ id: "chat", label: "Chat", usedPercent: 30, remainingPercent: 70 }]
        },
        warnings: []
      })
    }).getStats();

    assert.equal(stats.summary.tokenEvents, 0);
    assert.deepEqual(stats.summary.distinctPlanTypes, ["copilot_pro"]);
    assert.equal(stats.primaryLimitWindows.length, 1);
    assert.equal(stats.primaryLimitWindows[0].limitId, "chat");
    assert.equal(stats.primaryLimitWindows[0].maxUsedPercent, 30);
    assert.equal(
      stats.warnings.some((w) => w.includes("No Copilot OTEL files were found")),
      true
    );
  });
});

test("CopilotUsageProvider pairs the AI Credits window from the billing start when OTEL predates it", async () => {
  await withTempRoot(async (root) => {
    const inWindowSec = Math.floor(Date.UTC(2026, 5, 15) / 1000); // 2026-06-15
    const beforeWindowSec = Math.floor(Date.UTC(2026, 4, 15) / 1000); // 2026-05-15 (outside)
    await writeCopilotOtel(root, [
      JSON.stringify({
        hrTime: [inWindowSec, 0],
        attributes: {
          "gen_ai.response.model": "claude-haiku-4-5-20251001",
          "gen_ai.operation.name": "chat",
          "gen_ai.usage.input_tokens": 100000,
          "gen_ai.usage.cache_read.input_tokens": 20000,
          "gen_ai.usage.cache_creation.input_tokens": 10000,
          "gen_ai.usage.output_tokens": 1000
        }
      }),
      JSON.stringify({
        hrTime: [beforeWindowSec, 0],
        attributes: {
          "gen_ai.response.model": "gpt-5-mini",
          "gen_ai.operation.name": "chat",
          "gen_ai.usage.input_tokens": 500,
          "gen_ai.usage.output_tokens": 50
        }
      })
    ]);

    const stats = await new CopilotUsageProvider({
      root,
      env: {},
      now: () => new Date("2026-06-20T00:00:00Z"),
      fetchUserInfo: async () => ({
        quotaInfo: {
          plan: "individual",
          tokenBasedBilling: true,
          resetAt: "2026-07-01T00:00:00.000Z",
          quotas: [
            { id: "chat", label: "Chat", unlimited: true },
            { id: "completions", label: "Completions", unlimited: true },
            {
              id: "premium_interactions",
              label: "Premium",
              total: 1500,
              used: 28.2,
              remaining: 1471.8,
              usedPercent: 1.9,
              remainingPercent: 98.1
            }
          ]
        },
        warnings: []
      })
    }).getStats();

    // All-time summary counts BOTH events; the window must not restrict it.
    assert.equal(stats.summary.tokenEvents, 2);

    assert.equal(stats.primaryLimitWindows.length, 1);
    assert.equal(stats.secondaryLimitWindows.length, 0); // chat/completions unlimited
    const row = stats.primaryLimitWindows[0];
    assert.equal(row.limitId, "premium_interactions");
    assert.equal(row.modelType, "AI Credits");
    assert.equal(row.startTimeUtcIso, "2026-06-01T00:00:00Z");
    assert.equal(row.endTimeUtcIso, "2026-07-01T00:00:00Z");
    assert.equal(row.windowMinutes, 30 * 24 * 60); // June = 30 days
    assert.equal(row.minUsedPercent, 0);
    assert.equal(row.maxUsedPercent, 1.9); // official quota percentage from the API
    assert.equal(row.measuredUsedPercent, 1.9);
    assert.equal(row.pairedUsageStartUtcIso, undefined);
    // Totals = only the in-window OTEL event.
    assert.equal(row.eventCount, 1);
    assert.equal(row.totals.inputTokens, 80000);
    assert.equal(row.totals.cacheReadInputTokens, 20000);
    assert.equal(row.totals.cacheWriteInputTokens, 10000);
    assert.ok(row.totals.estimatedCredits > 0); // API-equivalent cost from local pricing
    assert.notEqual(row.totals.estimatedCreditsStatus, "unavailable");
    assert.equal(
      stats.warnings.some((w) => w.includes("cache token counts")),
      false
    ); // cache attributes were present, so no cache warning
  });
});

test("CopilotUsageProvider warns when cache tokens are missing so cost cannot be estimated", async () => {
  await withTempRoot(async (root) => {
    const inWindowSec = Math.floor(Date.UTC(2026, 5, 15) / 1000);
    await writeCopilotOtel(root, [
      copilotOtelUsage("gpt-5-mini", "2026-05-20T00:00:00Z"),
      JSON.stringify({
        hrTime: [inWindowSec, 0],
        attributes: {
          "gen_ai.response.model": "gpt-5-mini",
          "gen_ai.operation.name": "chat",
          "gen_ai.usage.input_tokens": 1000,
          "gen_ai.usage.output_tokens": 100
        } // no cache_read / cache_write attributes
      })
    ]);

    const stats = await new CopilotUsageProvider({
      root,
      env: {},
      now: () => new Date("2026-06-20T00:00:00Z"),
      fetchUserInfo: async () => ({
        quotaInfo: {
          plan: "individual",
          tokenBasedBilling: true,
          resetAt: "2026-07-01T00:00:00.000Z",
          quotas: [{ id: "premium_interactions", label: "Premium", total: 1500, used: 28.2, usedPercent: 1.9 }]
        },
        warnings: []
      })
    }).getStats();

    const row = stats.primaryLimitWindows[0];
    assert.equal(row.eventCount, 1);
    assert.equal(row.totals.estimatedCreditsStatus, "unavailable"); // cost unknown
    assert.equal(
      stats.warnings.some((w) => w.includes("cache token counts")),
      true
    );
  });
});

test("CopilotUsageProvider flags incomplete telemetry when official usage has no local events", async () => {
  await withTempRoot(async (root) => {
    const stats = await new CopilotUsageProvider({
      root,
      env: {},
      now: () => new Date("2026-06-20T00:00:00Z"),
      fetchUserInfo: async () => ({
        quotaInfo: {
          plan: "individual",
          tokenBasedBilling: true,
          resetAt: "2026-07-01T00:00:00.000Z",
          quotas: [
            { id: "premium_interactions", label: "Premium", total: 1500, used: 28.2, usedPercent: 1.9 }
          ]
        },
        warnings: []
      })
    }).getStats();

    assert.equal(stats.primaryLimitWindows.length, 1);
    const row = stats.primaryLimitWindows[0];
    assert.equal(row.eventCount, 0);
    assert.equal(row.measuredUsedPercent, null);
    assert.equal(
      stats.warnings.some((w) => w.includes("Local token totals are incomplete")),
      true
    );
  });
});

test("CopilotUsageProvider shows only metered quota buckets, not unlimited ones", async () => {
  await withTempRoot(async (root) => {
    const stats = await new CopilotUsageProvider({
      root,
      env: {},
      fetchUserInfo: async () => ({
        quotaInfo: {
          plan: "individual",
          quotas: [
            { id: "chat", label: "Chat", unlimited: true, usedPercent: 0, remainingPercent: 100 },
            { id: "completions", label: "Completions", unlimited: true, usedPercent: 0, remainingPercent: 100 },
            { id: "premium_interactions", label: "Premium", usedPercent: 2, remainingPercent: 98 }
          ]
        },
        warnings: []
      })
    }).getStats();

    const allWindows = [...stats.primaryLimitWindows, ...stats.secondaryLimitWindows];
    assert.deepEqual(allWindows.map((w) => w.limitId), ["premium_interactions"]);
    assert.equal(stats.primaryLimitWindows[0].maxUsedPercent, 2);
    // Unlimited buckets are not "unknown" — they must not produce that warning.
    assert.equal(
      stats.warnings.some((w) => w.includes("quota usage is unknown")),
      false
    );
  });
});

test("CopilotUsageProvider omits an unknown-usage quota window and warns", async () => {
  await withTempRoot(async (root) => {
    const stats = await new CopilotUsageProvider({
      root,
      env: {},
      fetchUserInfo: async () => ({
        quotaInfo: {
          plan: "copilot_pro",
          quotas: [{ id: "chat", label: "Chat" }] // no usable percent/total
        },
        warnings: []
      })
    }).getStats();

    assert.equal(stats.primaryLimitWindows.length, 0);
    assert.equal(stats.secondaryLimitWindows.length, 0);
    assert.equal(
      stats.warnings.some((w) => w.includes("quota usage is unknown for: Chat")),
      true
    );
  });
});

test("CopilotUsageProvider does not duplicate warnings", async () => {
  await withTempRoot(async (root) => {
    const stats = await new CopilotUsageProvider({
      root,
      env: {},
      fetchUserInfo: copilotNoQuota
    }).getStats();
    assert.equal(stats.warnings.length, new Set(stats.warnings).size);
  });
});

const copilotUserIdHash = createHash("md5").update("Copilot-583231").digest("hex");

function copilotUserInfo(premiumUsedPercent, { tokenBasedBilling = true, userId = "583231" } = {}) {
  return async () => ({
    quotaInfo: {
      plan: "individual",
      tokenBasedBilling,
      resetAt: "2026-07-01T00:00:00.000Z",
      quotas: [
        { id: "chat", label: "Chat", usedPercent: 40 },
        { id: "premium_interactions", label: "Premium", usedPercent: premiumUsedPercent }
      ]
    },
    userId,
    warnings: []
  });
}

function copilotOtelUsage(model, endedAt) {
  return JSON.stringify({
    hrTime: [Date.parse(endedAt) / 1000, 0],
    attributes: {
      "gen_ai.response.model": model,
      "gen_ai.operation.name": "chat",
      "gen_ai.usage.input_tokens": 100_000,
      "gen_ai.usage.cache_read.input_tokens": 20_000,
      "gen_ai.usage.cache_creation.input_tokens": 10_000,
      "gen_ai.usage.output_tokens": 1_000
    }
  });
}

function copilotStats(root, now, fetchUserInfo) {
  return new CopilotUsageProvider({ root, env: {}, now: () => new Date(now), fetchUserInfo }).getStats();
}

async function copilotReportedLimits(root, now, fetchUserInfo) {
  return selectReportedWindows(await copilotStats(root, now, fetchUserInfo)).map((window) => window.limitId);
}

const copilotSonnetUsageRaw = {
  "claude-sonnet-4-6": {
    standard: {
      price_multiplier: 1,
      output: 1_000,
      input_non_cache: 80_000,
      input_cache_w5m: 10_000,
      input_cache_w1h: 0,
      input_cache_read: 20_000
    }
  }
};

test("Copilot reports AI Credits pairs between samples under the GitHub user id hash", async () => {
  await withTempRoot(async (root) => {
    await writeCopilotOtel(root, [
      copilotOtelUsage("gpt-5-mini", "2026-05-20T00:00:00Z"),
      copilotOtelUsage("claude-sonnet-4-6", "2026-06-15T00:00:00Z"),
      copilotOtelUsage("claude-sonnet-4-6", "2026-06-25T00:00:00Z")
    ]);
    const first = await copilotStats(root, "2026-06-20T00:00:00Z", copilotUserInfo(12.5));

    assert.deepEqual(first.analytics, { agentName: "Copilot", userIdHash: copilotUserIdHash });
    assert.deepEqual(
      (await buildAnonymousUsageReports([first])).map(({ letmecode_version, ...report }) => report),
      [
        {
          agent: "Copilot",
          model_type: "AI Credits",
          limit_class: "AI Credits",
          userid_hash: copilotUserIdHash,
          plan_id: "individual",
          window_duration_seconds: 30 * 24 * 60 * 60,
          window_start_utc_iso: "2026-06-01T00:00:00Z",
          window_end_utc_iso: "2026-07-01T00:00:00Z",
          paired_from_utc_iso: undefined,
          used_percents: 12.5,
          used_exhausted: false,
          value_dollars: 0.2985,
          usage_raw: copilotSonnetUsageRaw,
          metadata: undefined
        }
      ]
    );

    await first.saveLimitBaselines(selectReportedWindows(first));
    const second = await copilotStats(root, "2026-06-30T00:00:00Z", copilotUserInfo(20));
    assert.deepEqual(
      (await buildAnonymousUsageReports([second])).map((report) => [
        report.paired_from_utc_iso,
        report.used_percents,
        report.value_dollars,
        report.usage_raw
      ]),
      [["2026-06-20T00:00:00Z", 7.5, 0.2985, copilotSonnetUsageRaw]]
    );
  });
});

test("Copilot pairs AI Credits only from a baseline that local OTEL events predate", async () => {
  await withTempRoot(async (root) => {
    await writeCopilotOtel(root, [
      copilotOtelUsage("claude-sonnet-4-6", "2026-06-12T00:00:00Z"),
      copilotOtelUsage("claude-sonnet-4-6", "2026-06-18T00:00:00Z")
    ]);
    const run = async (now, usedPercent) => {
      const stats = await copilotStats(root, now, copilotUserInfo(usedPercent));
      const reported = selectReportedWindows(stats);
      await stats.saveLimitBaselines(reported);
      return reported.map((window) => [window.pairedUsageStartUtcIso, window.measuredUsedPercent]);
    };

    assert.deepEqual(await run("2026-06-10T00:00:00Z", 2), []);
    assert.deepEqual(await run("2026-06-15T00:00:00Z", 5), []);
    assert.deepEqual(await run("2026-06-20T00:00:00Z", 9), [["2026-06-15T00:00:00Z", 4]]);
  });
});

test("Copilot does not report premium requests, unpriced, small or full AI Credits windows, or an unknown user", async () => {
  await withTempRoot(async (root) => {
    const now = "2026-06-20T00:00:00Z";
    await writeCopilotOtel(root, [
      copilotOtelUsage("gpt-5-mini", "2026-05-20T00:00:00Z"),
      copilotOtelUsage("claude-sonnet-4-6", "2026-06-15T00:00:00Z")
    ]);
    assert.deepEqual(await copilotReportedLimits(root, now, copilotUserInfo(12.5)), ["premium_interactions"]);
    assert.deepEqual(await copilotReportedLimits(root, now, copilotUserInfo(12.5, { tokenBasedBilling: false })), []);
    assert.deepEqual(await copilotReportedLimits(root, now, copilotUserInfo(3)), []);
    assert.deepEqual(await copilotReportedLimits(root, now, copilotUserInfo(100)), []);
    assert.deepEqual(await copilotReportedLimits(root, now, copilotUserInfo(12.5, { userId: null })), []);

    await writeCopilotOtel(root, [
      copilotOtelUsage("gpt-5-mini", "2026-05-20T00:00:00Z"),
      copilotOtelUsage("claude-sonnet-4-6", "2026-06-15T00:00:00Z"),
      copilotOtelUsage("unpriced-model", "2026-06-16T00:00:00Z")
    ]);
    assert.deepEqual(await copilotReportedLimits(root, now, copilotUserInfo(12.5)), []);
  });
});

test("CodexUsageProvider returns valid ProviderStats", async () => {
  await withTempRoot(async (root) => {
    await writeSession(root, "2026/06/18/fixture.jsonl", [
      turnContext("gpt-5.5"),
      tokenEvent({
        timestamp: "2026-06-18T20:00:01.000Z",
        total: {
          input_tokens: 100,
          cached_input_tokens: 20,
          output_tokens: 10,
          reasoning_output_tokens: 5,
          total_tokens: 110
        },
        last: {
          input_tokens: 100,
          cached_input_tokens: 20,
          output_tokens: 10,
          reasoning_output_tokens: 5,
          total_tokens: 110
        },
        primary: { used_percent: 1, window_minutes: 300, resets_at: 1780589753 }
      })
    ]);

    const stats = await new CodexUsageProvider({ root }).getStats();
    assert.equal(stats.providerId, "codex");
    assert.equal(stats.providerLabel, "Codex");
    assert.equal(stats.summary.filesScanned, 1);
    assert.equal(stats.summary.tokenEvents, 1);
    assert.equal(stats.modelUsage.length, 1);
    assert.equal(stats.modelUsage[0].modelId, "gpt-5.5");
    assert.equal(stats.primaryLimitWindows.length, 1);
    assert.equal(stats.primaryLimitWindows[0].startTimeUtcIso.endsWith("Z"), true);
    assert.equal(stats.primaryLimitWindows[0].endTimeUtcIso.endsWith("Z"), true);
    // A lone 1% post-request snapshot has no before-percent baseline. The
    // all-time/day totals retain the tokens, while the paired window is empty.
    assert.equal(stats.primaryLimitWindows[0].measuredUsedPercent, 0);
    assert.equal(stats.primaryLimitWindows[0].totals.inputTokens, 0);
    assert.equal(stats.primaryLimitWindows[0].totals.cacheReadInputTokens, 0);
    assert.equal(stats.primaryLimitWindows[0].totals.outputTokens, 0);
    assert.equal(stats.primaryLimitWindows[0].totals.eventCount, 0);
    assert.equal(stats.dayUsage.length, 1);
    assert.equal(stats.dayUsage[0].dayKey, "2026-06-18");
    assert.equal(stats.dayUsage[0].totals.inputTokens, 80);
    assert.deepEqual(stats.dayUsage[0].distinctModels, ["gpt-5.5"]);
    assert.deepEqual(stats.dayUsage[0].distinctPlanTypes, ["team"]);
    assert.deepEqual(stats.secondaryLimitWindows, []);
  });
});

test("CodexUsageProvider groups usage into descending day buckets", async () => {
  await withTempRoot(async (root) => {
    await writeSession(root, "2026/06/18/day-buckets.jsonl", [
      turnContext("gpt-5.5"),
      tokenEvent({
        timestamp: "2026-06-18T20:00:01.000Z",
        total: {
          input_tokens: 100,
          cached_input_tokens: 20,
          output_tokens: 10,
          reasoning_output_tokens: 5,
          total_tokens: 110
        },
        last: {
          input_tokens: 100,
          cached_input_tokens: 20,
          output_tokens: 10,
          reasoning_output_tokens: 5,
          total_tokens: 110
        },
        primary: { used_percent: 1, window_minutes: 300, resets_at: 1780589753 }
      }),
      tokenEvent({
        timestamp: "2026-06-19T08:00:01.000Z",
        total: {
          input_tokens: 180,
          cached_input_tokens: 40,
          output_tokens: 20,
          reasoning_output_tokens: 7,
          total_tokens: 200
        },
        last: {
          input_tokens: 80,
          cached_input_tokens: 20,
          output_tokens: 10,
          reasoning_output_tokens: 2,
          total_tokens: 90
        },
        planType: "plus",
        primary: { used_percent: 4, window_minutes: 300, resets_at: 1780675200 }
      })
    ]);

    const stats = await new CodexUsageProvider({ root }).getStats();
    assert.deepEqual(
      stats.dayUsage.map((row) => row.dayKey),
      ["2026-06-19", "2026-06-18"]
    );
    assert.equal(stats.dayUsage[0].totals.inputTokens, 60);
    assert.equal(stats.dayUsage[0].totals.cacheReadInputTokens, 20);
    assert.equal(stats.dayUsage[0].totals.outputTokens, 10);
    assert.deepEqual(stats.dayUsage[0].distinctPlanTypes, ["plus"]);
    assert.equal(stats.dayUsage[0].firstEventUtcIso, "2026-06-19T08:00:01Z");
    assert.equal(stats.dayUsage[0].lastEventUtcIso, "2026-06-19T08:00:01Z");
    assert.equal(stats.dayUsage[1].totals.inputTokens, 80);
    assert.deepEqual(stats.dayUsage[1].distinctPlanTypes, ["team"]);
  });
});

test("parser handles canonical usage records, multiple models, unknown model warnings, and window caps", async () => {
  await withTempRoot(async (root) => {
    const lines = [turnContext("gpt-5.5")];

    lines.push(
      tokenEvent({
        timestamp: "2026-06-18T20:00:01.000Z",
        total: {
          input_tokens: 100,
          cached_input_tokens: 10,
          output_tokens: 20,
          reasoning_output_tokens: 3,
          total_tokens: 120
        },
        primary: { used_percent: 10, window_minutes: 300, resets_at: 1780589753 },
        secondary: { used_percent: 1, window_minutes: 10080, resets_at: 1781176553 }
      })
    );

    lines.push(
      tokenEvent({
        timestamp: "2026-06-18T20:01:01.000Z",
        total: {
          input_tokens: 180,
          cached_input_tokens: 30,
          output_tokens: 35,
          reasoning_output_tokens: 5,
          total_tokens: 215
        },
        last: {
          input_tokens: 80,
          cached_input_tokens: 20,
          output_tokens: 15,
          reasoning_output_tokens: 2,
          total_tokens: 95
        },
        primary: { used_percent: 11, window_minutes: 300, resets_at: 1780589753 },
        secondary: { used_percent: 2, window_minutes: 10080, resets_at: 1781176553 }
      })
    );

    lines.push(turnContext("gpt-5.4-mini"));
    lines.push(
      tokenEvent({
        timestamp: "2026-06-18T20:02:01.000Z",
        total: {
          input_tokens: 300,
          cached_input_tokens: 100,
          output_tokens: 55,
          reasoning_output_tokens: 8,
          total_tokens: 355
        },
        last: {
          input_tokens: 120,
          cached_input_tokens: 40,
          output_tokens: 20,
          reasoning_output_tokens: 3,
          total_tokens: 140
        },
        planType: "plus",
        primary: { used_percent: 5, window_minutes: 300, resets_at: 1780590053 },
        secondary: { used_percent: 3, window_minutes: 10080, resets_at: 1781176853 }
      })
    );

    lines.push(turnContext("gpt-9"));
    lines.push("{ definitely not json");
    for (let index = 0; index < 6; index += 1) {
      lines.push(
        tokenEvent({
          timestamp: `2026-06-18T20:${10 + index}:01.000Z`,
          total: {
            input_tokens: 400 + index * 10,
            cached_input_tokens: 100 + index * 5,
            output_tokens: 60 + index,
            reasoning_output_tokens: 8,
            total_tokens: 460 + index * 11
          },
          last: {
            input_tokens: 10,
            cached_input_tokens: 5,
            output_tokens: 1,
            reasoning_output_tokens: 0,
            total_tokens: 11
          },
          primary: { used_percent: 20 + index, window_minutes: 300, resets_at: 1780591053 + index * 60 },
          secondary: { used_percent: 4 + index, window_minutes: 10080, resets_at: 1781177853 + index * 60 }
        })
      );
    }

    await writeSession(root, "2026/06/18/fixture.jsonl", lines);

    const stats = await new CodexUsageProvider({ root }).getStats();
    assert.equal(stats.summary.filesScanned, 1);
    const expectedLineCount = [codexSessionMeta(codexAccountId), codexThreadSettings("default"), ...lines].join("\n").split("\n").length;
    assert.equal(stats.summary.linesRead, expectedLineCount);
    assert.equal(stats.summary.tokenEvents, 9);
    assert.equal(stats.summary.totals.eventCount, 9);
    assert.equal(stats.summary.totals.cacheReadInputTokens, 100);
    assert.equal(stats.summary.totals.inputTokens, 260);
    assert.equal(stats.summary.totals.outputTokens, 61);
    assert.equal(stats.summary.distinctModels.includes("gpt-5.5"), true);
    assert.equal(stats.summary.distinctModels.includes("gpt-5.4-mini"), true);
    assert.equal(stats.summary.distinctModels.includes("gpt-9"), true);
    assert.deepEqual(stats.summary.distinctPlanTypes, ["plus", "team"]);
    assert.equal(stats.modelUsage[0].modelId, "gpt-5.5");
    assert.equal(stats.primaryLimitWindows.length, 5);
    assert.equal(stats.secondaryLimitWindows.length, 5);
    assert.equal(stats.primaryLimitWindows[0].endTimeUtcIso > stats.primaryLimitWindows[4].endTimeUtcIso, true);
    assert.equal(stats.primaryLimitWindows[0].startTimeUtcIso.endsWith("Z"), true);
    assert.equal(stats.secondaryLimitWindows[0].endTimeUtcIso.endsWith("Z"), true);
    assert.equal(stats.primaryLimitWindows[0].eventCount, stats.primaryLimitWindows[0].totals.eventCount);
    assert.equal(stats.secondaryLimitWindows[0].eventCount, stats.secondaryLimitWindows[0].totals.eventCount);
    assert.equal(stats.primaryLimitWindows[0].measuredUsedPercent, 0);
    assert.equal(stats.primaryLimitWindows[0].totals.inputTokens, 0);
    assert.equal(stats.warnings.some((warning) => warning.includes("malformed")), true);
    assert.equal(stats.warnings.some((warning) => warning.includes("gpt-9")), true);
    assert.equal(stats.modelUsage.find((row) => row.modelId === "gpt-9")?.totals.estimatedCreditsStatus, "unavailable");
  });
});

test("CodexUsageProvider builds limit windows when rate limits arrive as numeric strings", async () => {
  await withTempRoot(async (root) => {
    const lines = [
      turnContext("gpt-5.5"),
      tokenEvent({
        timestamp: "2026-06-18T20:00:01.000Z",
        total: {
          input_tokens: 100,
          cached_input_tokens: 10,
          output_tokens: 20,
          total_tokens: 120
        },
        // Numeric fields serialized as strings must not zero out the window,
        // which would otherwise be dropped by the windowMinutes/resets_at guard.
        primary: { used_percent: "5", window_minutes: "300", resets_at: "1780589753" }
      })
    ];

    await writeSession(root, "2026/06/18/string-limits.jsonl", lines);

    const stats = await new CodexUsageProvider({ root }).getStats();
    assert.equal(stats.primaryLimitWindows.length, 1);
    assert.equal(stats.primaryLimitWindows[0].windowMinutes, 300);
    assert.equal(stats.primaryLimitWindows[0].minUsedPercent, 5);
    assert.equal(stats.primaryLimitWindows[0].endTimeUtcIso.endsWith("Z"), true);
  });
});

test("CodexUsageProvider coalesces monthly reset jitter into logical cycles", async () => {
  await withTempRoot(async (root) => {
    const monthlyReset = 1780589753;
    await writeSession(root, "2026/06/18/monthly-window.jsonl", [
      turnContext("gpt-5.6-sol"),
      tokenEvent({
        timestamp: "2026-06-18T20:00:01.000Z",
        total: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 10, total_tokens: 110 },
        last: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 10, total_tokens: 110 },
        primary: { used_percent: 0, window_minutes: 43800, resets_at: monthlyReset }
      }),
      tokenEvent({
        timestamp: "2026-06-18T20:01:01.000Z",
        total: { input_tokens: 220, cached_input_tokens: 50, output_tokens: 25, total_tokens: 245 },
        last: { input_tokens: 120, cached_input_tokens: 30, output_tokens: 15, total_tokens: 135 },
        primary: { used_percent: 1, window_minutes: 43800, resets_at: monthlyReset + 180 }
      }),
      tokenEvent({
        timestamp: "2026-06-18T20:02:01.000Z",
        total: { input_tokens: 360, cached_input_tokens: 90, output_tokens: 45, total_tokens: 405 },
        last: { input_tokens: 140, cached_input_tokens: 40, output_tokens: 20, total_tokens: 160 },
        primary: { used_percent: 2, window_minutes: 43800, resets_at: monthlyReset + 600 }
      }),
      tokenEvent({
        timestamp: "2026-06-19T16:00:01.000Z",
        total: { input_tokens: 410, cached_input_tokens: 100, output_tokens: 50, total_tokens: 460 },
        last: { input_tokens: 50, cached_input_tokens: 10, output_tokens: 5, total_tokens: 55 },
        primary: { used_percent: 0, window_minutes: 43800, resets_at: monthlyReset + 20 * 60 * 60 }
      })
    ]);

    const stats = await new CodexUsageProvider({ root }).getStats();
    assert.equal(stats.primaryLimitWindows.length, 2);

    const jitteredWindow = stats.primaryLimitWindows[1];
    assert.equal(jitteredWindow.windowMinutes, 43800);
    assert.equal(jitteredWindow.minUsedPercent, 0);
    assert.equal(jitteredWindow.maxUsedPercent, 2);
    assert.equal(jitteredWindow.measuredUsedPercent, 2);
    assert.equal(jitteredWindow.eventCount, 2);
    assert.equal(jitteredWindow.totals.inputTokens, 190);
    assert.equal(jitteredWindow.totals.cacheReadInputTokens, 70);
    assert.equal(jitteredWindow.totals.outputTokens, 35);
    assert.equal(jitteredWindow.totals.totalTokens, 295);
  });
});

test("CodexUsageProvider prices the GPT-5.6 family, alias, and dated slugs from API rates", async () => {
  await withTempRoot(async (root) => {
    const standardUsage = {
      input_tokens: 100_000,
      cached_input_tokens: 10_000,
      output_tokens: 10_000,
      total_tokens: 110_000
    };
    const lines = [];
    for (const [index, model] of ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.6"].entries()) {
      lines.push(turnContext(model));
      lines.push(
        tokenEvent({
          timestamp: `2026-07-10T10:0${index}:01.000Z`,
          total: standardUsage,
          last: standardUsage
        })
      );
    }

    lines.push(turnContext("gpt-5.6-sol-2026-07-09"));
    lines.push(
      tokenEvent({
        timestamp: "2026-07-10T10:04:01.000Z",
        total: {
          input_tokens: 300_000,
          cached_input_tokens: 100_000,
          output_tokens: 100_000,
          total_tokens: 400_000
        },
        last: {
          input_tokens: 300_000,
          cached_input_tokens: 100_000,
          output_tokens: 100_000,
          total_tokens: 400_000
        }
      })
    );

    await writeSession(root, "2026/07/10/gpt-5.6.jsonl", lines);

    const stats = await new CodexUsageProvider({ root }).getStats();
    const byModel = new Map(stats.modelUsage.map((row) => [row.modelId, row.totals]));

    assert.ok(Math.abs((byModel.get("gpt-5.6-sol")?.estimatedCredits ?? 0) - 56.4) < 1e-9);
    assert.ok(Math.abs((byModel.get("gpt-5.6-terra")?.estimatedCredits ?? 0) - 30.2) < 1e-9);
    assert.ok(Math.abs((byModel.get("gpt-5.6-luna")?.estimatedCredits ?? 0) - 3.02) < 1e-9);
    assert.ok(Math.abs((byModel.get("gpt-5.6")?.estimatedCredits ?? 0) - 56.4) < 1e-9);
    assert.ok(Math.abs((byModel.get("gpt-5.6-sol-2026-07-09")?.estimatedCredits ?? 0) - 468) < 1e-9);
    assert.equal(stats.warnings.some((warning) => warning.includes("gpt-5.6")), false);
    assert.notEqual(stats.summary.totals.estimatedCreditsStatus, "unavailable");
  });
});

test("CodexUsageProvider prices GPT-6 Astra cache writes and dated slugs from API rates", async () => {
  await withTempRoot(async (root) => {
    const standardUsage = {
      input_tokens: 100_000,
      cached_input_tokens: 20_000,
      cache_write_input_tokens: 10_000,
      output_tokens: 5_000,
      total_tokens: 105_000
    };
    const longUsage = {
      input_tokens: 300_000,
      cached_input_tokens: 100_000,
      cache_write_input_tokens: 0,
      output_tokens: 100_000,
      total_tokens: 400_000
    };

    await writeSession(root, "2026/09/05/gpt-6-astra.jsonl", [
      turnContext("gpt-6-astra"),
      tokenEvent({
        timestamp: "2026-09-05T12:00:01.000Z",
        total: standardUsage,
        last: standardUsage
      }),
      turnContext("gpt-6-astra-2026-09-04"),
      tokenEvent({
        timestamp: "2026-09-05T12:01:01.000Z",
        total: longUsage,
        last: longUsage
      })
    ]);

    const stats = await new CodexUsageProvider({ root }).getStats();
    const byModel = new Map(stats.modelUsage.map((row) => [row.modelId, row.totals]));
    const standardTotals = byModel.get("gpt-6-astra");

    assert.equal(standardTotals?.inputTokens, 70_000);
    assert.equal(standardTotals?.cacheReadInputTokens, 20_000);
    assert.equal(standardTotals?.cacheWriteInputTokens, 10_000);
    assert.equal(standardTotals?.cacheWrite5mInputTokens, 10_000);
    assert.equal(standardTotals?.totalTokens, 105_000);
    assert.ok(Math.abs((standardTotals?.estimatedCredits ?? 0) - 109.5) < 1e-9);
    assert.ok(Math.abs((byModel.get("gpt-6-astra-2026-09-04")?.estimatedCredits ?? 0) - 1170) < 1e-9);
    assert.equal(stats.warnings.some((warning) => warning.includes("gpt-6-astra")), false);
  });
});

test("CodexUsageProvider applies recorded processing tiers and web-search call cost", async () => {
  await withTempRoot(async (root) => {
    const usage = {
      input_tokens: 100_000,
      cached_input_tokens: 10_000,
      output_tokens: 10_000,
      total_tokens: 110_000
    };

    await writeSession(root, "2026/09/05/processing-tiers.jsonl", [
      turnContext("gpt-5.6-sol"),
      codexThreadSettings("priority"),
      tokenEvent({
        timestamp: "2026-09-05T12:00:01.000Z",
        total: usage,
        last: usage,
        planType: "plus"
      }),
      turnContext("gpt-5.6-terra"),
      codexThreadSettings("default"),
      JSON.stringify({
        timestamp: "2026-09-05T12:00:02.000Z",
        type: "event_msg",
        payload: { type: "web_search_end", call_id: "search-1", action: { type: "search" } }
      }),
      tokenEvent({
        timestamp: "2026-09-05T12:00:03.000Z",
        total: usage,
        last: usage
      })
    ]);

    const stats = await new CodexUsageProvider({ root }).getStats();
    const byModel = new Map(stats.modelUsage.map((row) => [row.modelId, row.totals]));

    // Sol Standard is 56.4 credits for this request; priority/Fast is 2x.
    assert.ok(Math.abs((byModel.get("gpt-5.6-sol")?.estimatedCredits ?? 0) - 112.8) < 1e-9);
    // Terra Standard is 30.2 credits plus one $0.01 web-search call (= 1 credit).
    assert.ok(Math.abs((byModel.get("gpt-5.6-terra")?.estimatedCredits ?? 0) - 31.2) < 1e-9);
    assert.equal(stats.warnings.some((warning) => warning.includes("processing tier")), false);
  });
});

test("CodexUsageProvider reports usage per logged service tier with the official multiplier", async () => {
  await withTempRoot(async (root) => {
    const usage = { input_tokens: 200_000, cached_input_tokens: 0, output_tokens: 100_000, total_tokens: 300_000 };
    const turn = (second, usedPercent) =>
      tokenEvent({
        timestamp: `2026-09-05T12:00:0${second}.000Z`,
        total: usage,
        last: usage,
        planType: "plus",
        primary: { used_percent: usedPercent, window_minutes: 300, resets_at: 1_788_633_001 }
      });

    await writeSession(root, "2026/09/05/service-tiers.jsonl", [
      turnContext("gpt-6.2-sol"),
      turn(0, 10),
      turn(1, 12),
      codexThreadSettings("priority"),
      turn(2, 14),
      codexThreadSettings("ultrafast"),
      turn(3, 18),
      turnContext("gpt-6-astra"),
      turn(4, 25),
      turnContext("gpt-5.5"),
      codexThreadSettings("priority"),
      turn(5, 28),
      turnContext("gpt-5-mini"),
      turn(6, 30)
    ]);

    const stats = await new CodexUsageProvider({ root }).getStats();
    assert.equal(stats.summary.tokenEvents, 7);
    assert.equal(stats.limitsFailed, false);
    const [report] = await buildAnonymousUsageReports([
      { ...stats, analytics: { agentName: "Codex", userIdHash: "codex-user" } }
    ]);
    const tokens = { output: 100_000, input_non_cache: 200_000, input_cache_w5m: 0, input_cache_w1h: 0, input_cache_read: 0 };

    assert.equal(report.used_percents, 20);
    assert.equal(report.value_dollars, 79.05);
    assert.deepEqual(report.usage_raw, {
      "gpt-6.2-sol": {
        default: { price_multiplier: 1, ...tokens },
        priority: { price_multiplier: 2, ...tokens },
        ultrafast: { price_multiplier: 6, ...tokens }
      },
      "gpt-6-astra": { ultrafast: { price_multiplier: 8, ...tokens } },
      "gpt-5.5": { priority: { price_multiplier: 2.5, ...tokens } },
      "gpt-5-mini": { priority: { price_multiplier: 1.8, ...tokens } }
    });
  });
});

function codexServiceTierTurn(timestamp, usedPercent, resetsAt, usage, planType) {
  return tokenEvent({
    timestamp,
    total: usage,
    last: usage,
    planType,
    primary: { used_percent: usedPercent, window_minutes: 300, resets_at: Date.parse(resetsAt) / 1000 }
  });
}

const codexServiceTierUsage = { input_tokens: 200_000, cached_input_tokens: 0, output_tokens: 100_000, total_tokens: 300_000 };

const teamFastOverride = { service_tiers: ["priority", "fast"], price_multiplier: 1, until: "2027-01-01T00:00:00Z" };

async function withPlanTierOverrides(planTierOverrides, run) {
  installModelPricingMock(planTierOverrides);
  try {
    await run();
  } finally {
    installModelPricingMock();
  }
}

test("CodexUsageProvider prices gpt-6.2 Ultrafast included usage at 6x before and after March 1, 2027", async () => {
  await withTempRoot(async (root) => {
    const turn = (timestamp, usedPercent, resetsAt) =>
      codexServiceTierTurn(timestamp, usedPercent, resetsAt, codexServiceTierUsage);
    await writeSession(root, "2027/03/01/ultrafast.jsonl", [
      turnContext("gpt-6.2-sol"),
      codexThreadSettings("ultrafast"),
      turn("2027-03-01T07:58:00.000Z", 10, "2027-03-01T10:00:00Z"),
      turn("2027-03-01T07:59:59.000Z", 15, "2027-03-01T10:00:00Z"),
      turn("2027-03-01T10:01:00.000Z", 1, "2027-03-01T15:00:00Z"),
      turn("2027-03-01T10:02:00.000Z", 6, "2027-03-01T15:00:00Z")
    ]);

    const stats = await new CodexUsageProvider({ root }).getStats();
    const reports = await buildAnonymousUsageReports([
      { ...stats, analytics: { agentName: "Codex", userIdHash: "codex-user" } }
    ]);

    assert.deepEqual(
      reports.map((report) => [report.window_start_utc_iso, report.value_dollars, report.usage_raw["gpt-6.2-sol"].ultrafast.price_multiplier]),
      [
        ["2027-03-01T10:00:00Z", 8.4, 6],
        ["2027-03-01T05:00:00Z", 8.4, 6]
      ]
    );
  });
});

test("CodexUsageProvider prices a tier at the served plan override until it ends and per model otherwise", async () => {
  await withPlanTierOverrides({ team: [teamFastOverride] }, () => withTempRoot(async (root) => {
    const turn = (timestamp, usedPercent, resetsAt, planType) =>
      codexServiceTierTurn(timestamp, usedPercent, resetsAt, codexServiceTierUsage, planType);
    await writeSession(root, "2026/12/31/fast.jsonl", [
      turnContext("gpt-6.2-astra"),
      turn("2026-12-31T23:50:00.000Z", 10, "2027-01-01T00:00:00Z", "plus"),
      turn("2026-12-31T23:51:00.000Z", 12, "2027-01-01T00:00:00Z", "plus"),
      turnContext("gpt-6.1-sol"),
      turn("2026-12-31T23:52:00.000Z", 14, "2027-01-01T00:00:00Z", "plus"),
      turnContext("gpt-5.6-sol"),
      turn("2026-12-31T23:53:00.000Z", 16, "2027-01-01T00:00:00Z", "plus"),
      turnContext("gpt-6.2-astra"),
      turn("2026-12-31T23:58:00.000Z", 10, "2027-01-01T00:00:00Z", "team"),
      turn("2026-12-31T23:59:59.000Z", 15, "2027-01-01T00:00:00Z", "team"),
      turn("2027-01-01T00:00:00.000Z", 1, "2027-01-01T05:00:00Z", "team"),
      turn("2027-01-01T00:01:00.000Z", 6, "2027-01-01T05:00:00Z", "team")
    ], "priority");

    const stats = await new CodexUsageProvider({ root }).getStats();
    const reports = await buildAnonymousUsageReports([
      { ...stats, analytics: { agentName: "Codex", userIdHash: "codex-user" } }
    ]);

    assert.deepEqual(
      reports.map((report) => [
        report.plan_id,
        report.window_end_utc_iso,
        Object.fromEntries(Object.entries(report.usage_raw).map(([model, tiers]) => [model, tiers.priority.price_multiplier]))
      ]),
      [
        ["team", "2027-01-01T05:00:00Z", { "gpt-6.2-astra": 2 }],
        ["plus", "2027-01-01T00:00:00Z", { "gpt-6.2-astra": 2, "gpt-6.1-sol": 2.5, "gpt-5.6-sol": 2 }],
        ["team", "2027-01-01T00:00:00Z", { "gpt-6.2-astra": 1 }]
      ]
    );
  }));
});

test("CodexUsageProvider reports a weekly window across an override end at the dollar-weighted multiplier", async () => {
  await withPlanTierOverrides({ team: [teamFastOverride] }, () => withTempRoot(async (root) => {
    const turn = (timestamp, usedPercent) =>
      tokenEvent({
        timestamp,
        total: codexServiceTierUsage,
        last: codexServiceTierUsage,
        secondary: { used_percent: usedPercent, window_minutes: 7 * 24 * 60, resets_at: Date.parse("2027-01-04T00:00:00Z") / 1000 }
      });
    await writeSession(root, "2026/12/31/weekly-fast.jsonl", [
      turnContext("gpt-6.2-astra"),
      turn("2026-12-31T20:00:00.000Z", 10),
      turn("2026-12-31T22:00:00.000Z", 12),
      turn("2027-01-01T02:00:00.000Z", 16)
    ], "priority");

    const stats = await new CodexUsageProvider({ root }).getStats();
    const [report] = await buildAnonymousUsageReports([
      { ...stats, analytics: { agentName: "Codex", userIdHash: "codex-user" } }
    ]);

    assert.equal(stats.limitsFailed, false);
    assert.deepEqual(
      [report.plan_id, report.window_start_utc_iso, report.window_end_utc_iso, report.used_percents, report.value_dollars],
      ["team", "2026-12-28T00:00:00Z", "2027-01-04T00:00:00Z", 6, 21]
    );
    assert.equal(report.usage_raw["gpt-6.2-astra"].priority.price_multiplier, 1.5);
  }));
});

test("CodexUsageProvider withholds limit windows with usage that has no official price", async () => {
  await withTempRoot(async (root) => {
    const turn = (timestamp, usedPercent, resetsAt, usage = codexServiceTierUsage) =>
      codexServiceTierTurn(timestamp, usedPercent, resetsAt, usage, "plus");
    const longContextUsage = { input_tokens: 300_000, cached_input_tokens: 0, output_tokens: 100_000, total_tokens: 400_000 };
    await writeSession(root, "2027/03/01/unpriced.jsonl", [
      turnContext("gpt-6.2-sol"),
      turn("2026-09-05T12:00:00.000Z", 10, "2026-09-05T15:00:00Z"),
      turn("2026-09-05T12:01:00.000Z", 15, "2026-09-05T15:00:00Z"),
      turnContext("gpt-5.5"),
      turn("2026-09-05T18:00:00.000Z", 10, "2026-09-05T20:00:00Z"),
      codexThreadSettings("ultrafast"),
      turn("2026-09-05T18:01:00.000Z", 12, "2026-09-05T20:00:00Z"),
      codexThreadSettings("priority"),
      turn("2026-09-05T18:02:00.000Z", 16, "2026-09-05T20:00:00Z", longContextUsage),
      turnContext("gpt-6-astra"),
      codexThreadSettings("turbo"),
      turn("2026-09-05T18:03:00.000Z", 20, "2026-09-05T20:00:00Z")
    ]);

    const stats = await new CodexUsageProvider({ root }).getStats();
    const reports = await buildAnonymousUsageReports([
      { ...stats, analytics: { agentName: "Codex", userIdHash: "codex-user" } }
    ]);
    const warning = stats.warnings.find((entry) => entry.startsWith("No official price multiplier for:"));

    assert.equal(stats.summary.tokenEvents, 6);
    assert.equal(stats.limitsFailed, true);
    for (const usage of ["gpt-5.5 ultrafast", "gpt-5.5 priority", "gpt-6-astra turbo"]) {
      assert.ok(warning.includes(usage), usage);
    }
    assert.deepEqual(
      reports.map((report) => [report.window_start_utc_iso, report.value_dollars, Object.keys(report.usage_raw)]),
      [["2026-09-05T10:00:00Z", 1.4, ["gpt-6.2-sol"]]]
    );
  });
});

test("CodexUsageProvider consumes canonical usage records without double-counting token_count mirrors", async () => {
  await withTempRoot(async (root) => {
    const recoveredUsage = {
      input_tokens: 100_000,
      cached_input_tokens: 20_000,
      cache_write_input_tokens: 10_000,
      output_tokens: 5_000,
      total_tokens: 105_000
    };
    const mirroredUsage = {
      input_tokens: 10_000,
      cached_input_tokens: 1_000,
      cache_write_input_tokens: 0,
      output_tokens: 1_000,
      total_tokens: 11_000
    };

    await writeSession(root, "2026/09/05/canonical-usage.jsonl", [
      turnContext("gpt-6-astra"),
      JSON.stringify({
        timestamp: "2026-09-05T12:00:01.000Z",
        type: "token_usage_record",
        payload: { response_id: "resp-recovered", usage: recoveredUsage }
      }),
      tokenCountEvent({
        timestamp: "2026-09-05T12:00:01.100Z",
        total: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 15_000 },
        last: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 15_000 },
        primary: { used_percent: 1, window_minutes: 300, resets_at: 1_788_633_001 }
      }),
      JSON.stringify({
        timestamp: "2026-09-05T12:01:01.000Z",
        type: "token_usage_record",
        payload: { response_id: "resp-mirrored", usage: mirroredUsage }
      }),
      tokenCountEvent({
        timestamp: "2026-09-05T12:01:01.100Z",
        total: mirroredUsage,
        last: mirroredUsage,
        primary: { used_percent: 2, window_minutes: 300, resets_at: 1_788_633_001 }
      })
    ]);

    const stats = await new CodexUsageProvider({ root }).getStats();
    assert.equal(stats.summary.tokenEvents, 2);
    assert.equal(stats.summary.totals.inputTokens, 79_000);
    assert.equal(stats.summary.totals.cacheReadInputTokens, 21_000);
    assert.equal(stats.summary.totals.cacheWriteInputTokens, 10_000);
    assert.equal(stats.summary.totals.outputTokens, 6_000);
    assert.equal(stats.summary.totals.totalTokens, 116_000);
    assert.equal(stats.primaryLimitWindows[0]?.measuredUsedPercent, 1);
    assert.equal(stats.primaryLimitWindows[0]?.totals.eventCount, 1);
    assert.equal(stats.primaryLimitWindows[0]?.totals.inputTokens, 9_000);
    assert.equal(stats.primaryLimitWindows[0]?.totals.cacheReadInputTokens, 1_000);
    assert.equal(stats.primaryLimitWindows[0]?.totals.outputTokens, 1_000);
  });
});

test("CodexUsageProvider ignores an unscoped compaction snapshot before current thread settings", async () => {
  await withTempRoot(async (root) => {
    const inheritedSnapshot = {
      input_tokens: 249_218,
      cached_input_tokens: 0,
      cache_write_input_tokens: 0,
      output_tokens: 895,
      total_tokens: 250_113
    };
    const currentUsage = {
      input_tokens: 100_000,
      cached_input_tokens: 20_000,
      cache_write_input_tokens: 10_000,
      output_tokens: 5_000,
      total_tokens: 105_000
    };

    await writeSession(root, "2026/09/12/compacted-auto-review.jsonl", [
      JSON.stringify({
        timestamp: "2026-09-12T14:31:18.123Z",
        type: "session_meta",
        payload: { id: "01a09607-a322-7d60-975c-bcf0040e8fca", account_scoped: true, creator_account_id: codexAccountId }
      }),
      JSON.stringify({
        timestamp: "2026-09-12T14:31:18.123Z",
        type: "event_msg",
        payload: { type: "task_started" }
      }),
      JSON.stringify({
        timestamp: "2026-09-12T14:31:18.123Z",
        type: "token_usage_record",
        payload: { response_id: "inherited-snapshot", usage: inheritedSnapshot }
      }),
      JSON.stringify({
        timestamp: "2026-09-12T14:31:18.123Z",
        type: "compacted",
        payload: { replacement_history: [] }
      }),
      JSON.stringify({
        timestamp: "2026-09-12T14:31:18.123Z",
        type: "event_msg",
        payload: {
          type: "thread_settings_applied",
          thread_settings: { model: "codex-auto-review", service_tier: "default" }
        }
      }),
      tokenCountEvent({
        timestamp: "2026-09-12T14:31:18.123Z",
        total: inheritedSnapshot,
        last: inheritedSnapshot,
        primary: { used_percent: 70, window_minutes: 10080, resets_at: 1_789_815_481 }
      }),
      turnContext("codex-auto-review"),
      tokenEvent({
        timestamp: "2026-09-12T14:32:18.123Z",
        total: currentUsage,
        last: currentUsage,
        primary: { used_percent: 71, window_minutes: 10080, resets_at: 1_789_815_481 }
      })
    ], null);

    const stats = await new CodexUsageProvider({ root }).getStats();

    assert.deepEqual(stats.summary.distinctModels, ["codex-auto-review"]);
    assert.equal(stats.summary.tokenEvents, 1);
    assert.equal(stats.summary.totals.totalTokens, 105_000);
    assert.notEqual(stats.primaryLimitWindows[0]?.totals.estimatedCreditsStatus, "unavailable");
    assert.equal(stats.primaryLimitWindows[0]?.modelUsage.some((row) => row.modelId === "unknown"), false);
    assert.equal(stats.warnings.some((warning) => warning.includes("unknown")), false);
  });
});

test("CodexUsageProvider silently ignores legacy token-only and tier-less usage events", async () => {
  await withTempRoot(async (root) => {
    const usage = {
      input_tokens: 100_000,
      cached_input_tokens: 20_000,
      output_tokens: 5_000,
      total_tokens: 105_000
    };

    await writeSession(root, "2026/09/05/token-count-only.jsonl", [
      turnContext("gpt-5.6-sol"),
      tokenCountEvent({
        timestamp: "2026-09-05T12:00:01.000Z",
        total: usage,
        last: usage,
        primary: { used_percent: 1, window_minutes: 300, resets_at: 1_788_633_001 }
      })
    ]);
    await writeSession(root, "2026/09/05/tier-less.jsonl", [
      turnContext("gpt-5.6-sol"),
      tokenEvent({
        timestamp: "2026-09-05T12:01:01.000Z",
        total: usage,
        last: usage,
        primary: { used_percent: 2, window_minutes: 300, resets_at: 1_788_633_001 }
      })
    ], null);

    const stats = await new CodexUsageProvider({ root }).getStats();
    assert.equal(stats.summary.filesScanned, 2);
    assert.equal(stats.summary.tokenEvents, 0);
    assert.equal(stats.summary.totals.totalTokens, 0);
    assert.deepEqual(stats.modelUsage, []);
    assert.deepEqual(stats.primaryLimitWindows, []);
    assert.equal(stats.warnings.some((warning) => warning.includes("processing tier")), false);
  });
});

test("CodexUsageProvider reads archived rollouts and skips inherited fork history", async () => {
  await withTempRoot(async (root) => {
    const inheritedUsage = { input_tokens: 50_000, cached_input_tokens: 10_000, output_tokens: 5_000, total_tokens: 55_000 };
    const ownUsage = { input_tokens: 20_000, cached_input_tokens: 5_000, output_tokens: 2_000, total_tokens: 22_000 };
    const archivedUsage = { input_tokens: 30_000, cached_input_tokens: 0, output_tokens: 3_000, total_tokens: 33_000 };

    await writeSession(root, "2026/09/05/rollout-child.jsonl", [
      JSON.stringify({
        timestamp: "2026-09-05T12:00:00.000Z",
        type: "session_meta",
        payload: {
          id: "01a04345-ec97-7000-8000-000000000001",
          forked_from_id: "01a04340-0000-7000-8000-000000000001",
          account_scoped: true,
          creator_account_id: codexAccountId
        }
      }),
      codexThreadSettings("priority"),
      turnContextWithId("gpt-5.6-sol", "01a04345-c005-7000-8000-000000000001"),
      tokenEvent({
        timestamp: "2026-09-05T11:59:01.000Z",
        total: inheritedUsage,
        last: inheritedUsage
      }),
      turnContextWithId("gpt-6-astra", "01a04345-ed06-7000-8000-000000000001"),
      tokenEvent({
        timestamp: "2026-09-05T12:00:01.000Z",
        total: ownUsage,
        last: ownUsage
      })
    ], null);
    await writeArchivedCodexSession(root, "rollout-archived.jsonl", [
      turnContext("gpt-6-astra"),
      tokenEvent({
        timestamp: "2026-09-04T12:00:01.000Z",
        total: archivedUsage,
        last: archivedUsage
      })
    ]);

    const stats = await new CodexUsageProvider({ root }).getStats();
    assert.equal(stats.summary.filesScanned, 2);
    assert.equal(stats.summary.tokenEvents, 2);
    assert.equal(stats.summary.totals.inputTokens, 45_000);
    assert.equal(stats.summary.totals.cacheReadInputTokens, 5_000);
    assert.equal(stats.summary.totals.outputTokens, 5_000);
    assert.deepEqual(stats.summary.distinctModels, ["gpt-6-astra"]);
    assert.ok(Math.abs(stats.summary.totals.estimatedCredits - 108.75) < 1e-9);
    assert.equal(stats.summary.rootPath, path.join(root, ".codex"));
  });
});

test("CodexUsageProvider prices hidden auto-review usage as GPT-5.4", async () => {
  await withTempRoot(async (root) => {
    await writeCodexModelsCache(root, [
      { slug: "codex-auto-review", visibility: "hide" }
    ]);

    await writeSession(root, "2026/06/22/auto-review.jsonl", [
      turnContext("codex-auto-review"),
      tokenEvent({
        timestamp: "2026-06-22T14:10:31.000Z",
        total: {
          input_tokens: 100,
          cached_input_tokens: 20,
          output_tokens: 10,
          reasoning_output_tokens: 0,
          total_tokens: 110
        },
        last: {
          input_tokens: 100,
          cached_input_tokens: 20,
          output_tokens: 10,
          reasoning_output_tokens: 0,
          total_tokens: 110
        },
        primary: { used_percent: 1, window_minutes: 300, resets_at: 1782139200 }
      })
    ]);

    const stats = await new CodexUsageProvider({ root }).getStats();
    const autoReviewTotals = stats.modelUsage.find((row) => row.modelId === "codex-auto-review")?.totals;

    assert.ok(Math.abs((autoReviewTotals?.estimatedCredits ?? 0) - 0.0355) < 1e-12);
    assert.notEqual(autoReviewTotals?.estimatedCreditsStatus, "unavailable");
    assert.notEqual(stats.summary.totals.estimatedCreditsStatus, "unavailable");
    assert.equal(stats.warnings.some((warning) => warning.includes("codex-auto-review")), false);
  });
});

test("limit window totals stop accumulating after a seen window first reaches 100 percent", async () => {
  await withTempRoot(async (root) => {
    await writeSession(root, "2026/06/18/saturated-window.jsonl", [
      turnContext("gpt-5.5"),
      tokenEvent({
        timestamp: "2026-06-18T20:00:01.000Z",
        total: {
          input_tokens: 100,
          cached_input_tokens: 20,
          output_tokens: 10,
          reasoning_output_tokens: 5,
          total_tokens: 110
        },
        last: {
          input_tokens: 100,
          cached_input_tokens: 20,
          output_tokens: 10,
          reasoning_output_tokens: 5,
          total_tokens: 110
        },
        primary: { used_percent: 99, window_minutes: 300, resets_at: 1780589753 }
      }),
      tokenEvent({
        timestamp: "2026-06-18T20:01:01.000Z",
        total: {
          input_tokens: 220,
          cached_input_tokens: 40,
          output_tokens: 25,
          reasoning_output_tokens: 8,
          total_tokens: 245
        },
        last: {
          input_tokens: 120,
          cached_input_tokens: 20,
          output_tokens: 15,
          reasoning_output_tokens: 3,
          total_tokens: 135
        },
        primary: { used_percent: 100, window_minutes: 300, resets_at: 1780589753 }
      }),
      tokenEvent({
        timestamp: "2026-06-18T20:02:01.000Z",
        total: {
          input_tokens: 360,
          cached_input_tokens: 70,
          output_tokens: 40,
          reasoning_output_tokens: 12,
          total_tokens: 400
        },
        last: {
          input_tokens: 140,
          cached_input_tokens: 30,
          output_tokens: 15,
          reasoning_output_tokens: 4,
          total_tokens: 155
        },
        primary: { used_percent: 100, window_minutes: 300, resets_at: 1780589753 }
      })
    ]);

    const stats = await new CodexUsageProvider({ root }).getStats();
    assert.equal(stats.summary.tokenEvents, 3);
    assert.equal(stats.primaryLimitWindows.length, 1);
    assert.equal(stats.primaryLimitWindows[0].minUsedPercent, 99);
    assert.equal(stats.primaryLimitWindows[0].maxUsedPercent, 100);
    assert.equal(stats.primaryLimitWindows[0].measuredUsedPercent, 1);
    assert.equal(stats.primaryLimitWindows[0].totals.inputTokens, 100);
    assert.equal(stats.primaryLimitWindows[0].totals.cacheReadInputTokens, 20);
    assert.equal(stats.primaryLimitWindows[0].totals.outputTokens, 15);
    assert.equal(stats.primaryLimitWindows[0].totals.eventCount, 1);
    assert.equal(stats.summary.totals.inputTokens, 290);
    assert.equal(stats.summary.totals.cacheReadInputTokens, 70);
    assert.equal(stats.summary.totals.outputTokens, 40);
    assert.equal(stats.summary.totals.eventCount, 3);
  });
});

test("limit window saturation is based on event timestamps, not parse order", async () => {
  await withTempRoot(async (root) => {
    await writeSession(root, "2026/06/18/out-of-order-window.jsonl", [
      turnContext("gpt-5.5"),
      tokenEvent({
        timestamp: "2026-06-18T20:02:01.000Z",
        total: {
          input_tokens: 220,
          cached_input_tokens: 40,
          output_tokens: 25,
          reasoning_output_tokens: 8,
          total_tokens: 245
        },
        last: {
          input_tokens: 120,
          cached_input_tokens: 20,
          output_tokens: 15,
          reasoning_output_tokens: 3,
          total_tokens: 135
        },
        primary: { used_percent: 100, window_minutes: 300, resets_at: 1780589753 }
      }),
      tokenEvent({
        timestamp: "2026-06-18T20:00:01.000Z",
        total: {
          input_tokens: 100,
          cached_input_tokens: 20,
          output_tokens: 10,
          reasoning_output_tokens: 5,
          total_tokens: 110
        },
        last: {
          input_tokens: 100,
          cached_input_tokens: 20,
          output_tokens: 10,
          reasoning_output_tokens: 5,
          total_tokens: 110
        },
        primary: { used_percent: 99, window_minutes: 300, resets_at: 1780589753 }
      }),
      tokenEvent({
        timestamp: "2026-06-18T20:03:01.000Z",
        total: {
          input_tokens: 360,
          cached_input_tokens: 70,
          output_tokens: 40,
          reasoning_output_tokens: 12,
          total_tokens: 400
        },
        last: {
          input_tokens: 140,
          cached_input_tokens: 30,
          output_tokens: 15,
          reasoning_output_tokens: 4,
          total_tokens: 155
        },
        primary: { used_percent: 100, window_minutes: 300, resets_at: 1780589753 }
      })
    ]);

    const stats = await new CodexUsageProvider({ root }).getStats();
    assert.equal(stats.primaryLimitWindows.length, 1);
    assert.equal(stats.primaryLimitWindows[0].measuredUsedPercent, 1);
    assert.equal(stats.primaryLimitWindows[0].totals.inputTokens, 100);
    assert.equal(stats.primaryLimitWindows[0].totals.cacheReadInputTokens, 20);
    assert.equal(stats.primaryLimitWindows[0].totals.outputTokens, 15);
    assert.equal(stats.primaryLimitWindows[0].totals.eventCount, 1);
  });
});

test("missing sessions directory yields empty but friendly stats", async () => {
  await withTempRoot(async (root) => {
    const stats = await new CodexUsageProvider({ root }).getStats();
    assert.equal(stats.summary.filesScanned, 0);
    assert.equal(stats.summary.tokenEvents, 0);
    assert.equal(stats.modelUsage.length, 0);
    assert.equal(stats.dayUsage.length, 0);
    assert.equal(stats.primaryLimitWindows.length, 0);
    assert.equal(stats.secondaryLimitWindows.length, 0);
    assert.equal(stats.warnings.some((warning) => warning.includes("No Codex session files found")), true);
  });
});

function codexLimitTurn(timestamp, inputTokens, usedPercent, resetsAt = 1_796_544_000) {
  const usage = { input_tokens: inputTokens, cached_input_tokens: 0, output_tokens: 0, total_tokens: inputTokens };
  return tokenEvent({
    timestamp,
    total: usage,
    last: usage,
    primary: { used_percent: usedPercent, window_minutes: 300, resets_at: resetsAt }
  });
}

test("CodexUsageProvider tags limit windows with the identity of the rollout's ChatGPT account", async () => {
  await withTempRoot(async (root) => {
    await writeCodexAuth(root, codexAuth(codexAccountId, "ivan@devforth.io"));
    await writeSession(root, "2026/06/18/fixture.jsonl", [
      turnContext("gpt-5.4"),
      tokenEvent({
        timestamp: "2026-06-18T20:00:00.000Z",
        total: {
          input_tokens: 100,
          cached_input_tokens: 20,
          output_tokens: 10,
          total_tokens: 110
        },
        primary: { used_percent: 3, window_minutes: 300, resets_at: 1780589753 }
      })
    ]);

    const stats = await new CodexUsageProvider({ root }).getStats();
    assert.deepEqual(stats.analytics, { agentName: "Codex", userIdHash: null });
    assert.equal(stats.primaryLimitWindows[0].userIdHash, codexUserIdHash("ivan@devforth.io"));
  });
});

test("CodexUsageProvider counts the Windows Codex home and never mixes accounts in limit windows", async () => {
  await withTempRoot(async (root) => {
    const windowsHome = path.join(root, "windows-home");
    const windowsAccountId = "chatgpt-account-2";
    const wslReset = 1_796_544_000;
    const windowsReset = 1_796_544_321;
    const signedOutReset = 1_796_545_000;
    await writeCodexAuth(root, codexAuth(codexAccountId, "wsl@devforth.io"));
    await writeCodexAuth(windowsHome, codexAuth(windowsAccountId, "windows@devforth.io"));
    await writeSession(root, "2026/12/04/rollout-wsl.jsonl", [
      turnContext("gpt-6-astra"),
      codexLimitTurn("2026-12-04T09:00:00.000Z", 1_000, 10, wslReset),
      codexLimitTurn("2026-12-04T09:10:00.000Z", 2_000, 12, wslReset)
    ]);
    await writeSession(windowsHome, "2026/12/04/rollout-windows-wsl-account.jsonl", [
      turnContext("gpt-6-astra"),
      codexLimitTurn("2026-12-04T09:20:00.000Z", 3_000, 12, wslReset),
      codexLimitTurn("2026-12-04T09:30:00.000Z", 4_000, 14, wslReset)
    ]);
    await writeSession(windowsHome, "2026/12/04/rollout-windows.jsonl", [
      turnContext("gpt-6-astra"),
      codexLimitTurn("2026-12-04T09:05:00.000Z", 10_000, 40, windowsReset),
      codexLimitTurn("2026-12-04T09:15:00.000Z", 20_000, 45, windowsReset)
    ], "default", windowsAccountId);
    await writeSession(windowsHome, "2026/10/01/rollout-shared-before-account-scoping.jsonl", [
      JSON.stringify({ timestamp: "2026-10-01T09:00:00.000Z", type: "session_meta", payload: { creator_account_id: codexAccountId } }),
      codexThreadSettings("default"),
      turnContext("gpt-6-astra"),
      codexLimitTurn("2026-12-04T09:25:00.000Z", 40_000, 47, windowsReset)
    ], null);
    await writeSession(windowsHome, "2026/12/04/rollout-signed-out-account.jsonl", [
      turnContext("gpt-6-astra"),
      codexLimitTurn("2026-12-04T09:06:00.000Z", 100_000, 70, signedOutReset),
      codexLimitTurn("2026-12-04T09:16:00.000Z", 200_000, 80, signedOutReset)
    ], "default", "chatgpt-account-3");

    const stats = await new CodexUsageProvider({ root, readWindowsHome: async () => windowsHome }).getStats();

    assert.equal(stats.summary.rootPath, [path.join(root, ".codex"), path.join(windowsHome, ".codex")].join(", "));
    assert.equal(stats.summary.totals.inputTokens, 380_000);
    const windowsByUser = new Map(stats.primaryLimitWindows.map((window) => [window.userIdHash, window]));
    assert.equal(stats.primaryLimitWindows.length, 3);
    assert.deepEqual(
      [codexUserIdHash("wsl@devforth.io"), codexUserIdHash("windows@devforth.io"), null].map((userIdHash) => {
        const window = windowsByUser.get(userIdHash);
        return [window.minUsedPercent, window.maxUsedPercent, window.totals.inputTokens];
      }),
      [[10, 14, 9_000], [40, 47, 60_000], [70, 80, 200_000]]
    );

    const reports = await buildAnonymousUsageReports([stats]);
    assert.deepEqual(
      reports.map((report) => [report.userid_hash, report.used_percents]).sort(),
      [[codexUserIdHash("wsl@devforth.io"), 4], [codexUserIdHash("windows@devforth.io"), 7]].sort()
    );
    assert.deepEqual(reportedUserIdHashes(stats), reports.map((report) => report.userid_hash));
  });
});

test("CodexUsageProvider keeps the longer copy of a session file that both homes hold", async () => {
  await withTempRoot(async (root) => {
    const windowsHome = path.join(root, "windows-home");
    const turns = [
      turnContext("gpt-6-astra"),
      codexLimitTurn("2026-12-04T09:00:00.000Z", 1_000, 10),
      codexLimitTurn("2026-12-04T09:10:00.000Z", 2_000, 12)
    ];
    await writeSession(root, "2026/12/04/rollout-resumed-on-windows.jsonl", turns.slice(0, 2));
    await writeSession(windowsHome, "2026/12/04/rollout-resumed-on-windows.jsonl.zst", turns);
    await writeSession(root, "2026/12/04/rollout-resumed-on-wsl.jsonl", turns);
    await writeSession(windowsHome, "2026/12/04/rollout-resumed-on-wsl.jsonl", turns.slice(0, 2));

    const stats = await new CodexUsageProvider({ root, readWindowsHome: async () => windowsHome }).getStats();

    assert.equal(stats.summary.filesScanned, 2);
    assert.equal(stats.summary.totals.inputTokens, 6_000);
  });
});

test("CodexUsageProvider counts a session whose other copy is a truncated zstd rollout", async () => {
  await withTempRoot(async (root) => {
    const windowsHome = path.join(root, "windows-home");
    const turns = [
      turnContext("gpt-6-astra"),
      codexLimitTurn("2026-12-04T09:00:00.000Z", 1_000, 10),
      codexLimitTurn("2026-12-04T09:10:00.000Z", 2_000, 12)
    ];
    await writeSession(root, "2026/12/04/rollout-copied.jsonl", turns);
    await writeSession(windowsHome, "2026/12/04/rollout-copied.jsonl.zst", turns);
    const truncated = path.join(windowsHome, ".codex", "sessions", "2026/12/04/rollout-copied.jsonl.zst");
    await fs.truncate(truncated, (await fs.stat(truncated)).size - 1);

    const stats = await new CodexUsageProvider({ root, readWindowsHome: async () => windowsHome }).getStats();

    assert.equal(stats.summary.filesScanned, 1);
    assert.equal(stats.summary.totals.inputTokens, 3_000);
  });
});

test("CodexUsageProvider withholds a limit window that rollouts of two accounts share", async () => {
  await withTempRoot(async (root) => {
    await writeCodexAuth(root, codexAuth(codexAccountId, "ivan@devforth.io"));
    await writeSession(root, "2026/12/04/rollout-one.jsonl", [
      turnContext("gpt-6-astra"),
      codexLimitTurn("2026-12-04T09:00:00.000Z", 1_000, 10),
      codexLimitTurn("2026-12-04T09:10:00.000Z", 2_000, 20)
    ]);
    await writeSession(root, "2026/12/04/rollout-two.jsonl", [
      turnContext("gpt-6-astra"),
      codexLimitTurn("2026-12-04T09:20:00.000Z", 3_000, 30)
    ], "default", "chatgpt-account-2");

    const stats = await new CodexUsageProvider({ root }).getStats();

    assert.equal(stats.primaryLimitWindows.length, 1);
    assert.equal(stats.primaryLimitWindows[0].userIdHash, null);
    assert.deepEqual(await buildAnonymousUsageReports([stats]), []);
  });
});

test("readWslWindowsHome hands a non-ASCII Windows profile path to Codex and Claude intact", async () => {
  await withTempRoot(async (root) => {
    const windowsHome = path.join(root, "Іван");
    const bin = path.join(root, "bin");
    await writeExecutable(path.join(bin, "powershell.exe"), "#!/bin/sh\nprintf '%s\\r\\n' 'C:\\Users\\Іван'\n");
    await writeExecutable(path.join(bin, "wslpath"), `#!/bin/sh\n[ "$2" = 'C:\\Users\\Іван' ] && echo '${windowsHome}'\n`);
    await Promise.all([root, windowsHome].map((home) => fs.mkdir(path.join(home, ".claude", "projects"), { recursive: true })));
    const { PATH, WSL_DISTRO_NAME = "" } = process.env;
    Object.assign(process.env, { PATH: bin, WSL_DISTRO_NAME: "Ubuntu" });
    try {
      const codex = await new CodexUsageProvider({ root, readWindowsHome: readWslWindowsHome }).getStats();
      const claude = await new ClaudeUsageProvider({
        root,
        readWindowsHome: readWslWindowsHome,
        readUsageCommandOutput: claudeUsageOutput()
      }).getStats();

      assert.equal(codex.summary.rootPath, [path.join(root, ".codex"), path.join(windowsHome, ".codex")].join(", "));
      assert.equal(
        claude.summary.rootPath,
        [path.join(root, ".claude", "projects"), path.join(windowsHome, ".claude", "projects")].join(", ")
      );
    } finally {
      Object.assign(process.env, { PATH, WSL_DISTRO_NAME });
    }
  });
});

test("CodexUsageProvider reads zstd-compressed rollouts and prefers their plain sibling", async () => {
  await withTempRoot(async (root) => {
    const usage = (inputTokens) => ({ input_tokens: inputTokens, cached_input_tokens: 0, output_tokens: 0, total_tokens: inputTokens });
    const rollout = (inputTokens) => [
      turnContext("gpt-6-astra"),
      tokenEvent({ timestamp: "2026-11-20T09:00:00.000Z", total: usage(inputTokens), last: usage(inputTokens) })
    ];
    await writeSession(root, "2026/11/20/rollout-cold.jsonl.zst", rollout(1_000));
    await writeSession(root, "2026/11/21/rollout-reopened.jsonl", rollout(300));
    await writeSession(root, "2026/11/21/rollout-reopened.jsonl.zst", rollout(999_999));
    await writeArchivedCodexSession(root, "rollout-archived.jsonl.zst", rollout(50));

    const stats = await new CodexUsageProvider({ root }).getStats();

    assert.equal(stats.summary.filesScanned, 3);
    assert.equal(stats.summary.totals.inputTokens, 1_350);
  });
});

test("CodexUsageProvider reads every frame of a multi-frame zstd rollout", async () => {
  await withTempRoot(async (root) => {
    const usageRecord = (inputTokens) => JSON.stringify({
      timestamp: "2026-11-20T09:00:00.000Z",
      type: "token_usage_record",
      payload: { usage: { input_tokens: inputTokens, cached_input_tokens: 0, output_tokens: 0, total_tokens: inputTokens } }
    });
    const lines = [codexSessionMeta(codexAccountId), codexThreadSettings("default"), turnContext("gpt-6-astra"), usageRecord(1_000), usageRecord(2_000)];
    const target = path.join(root, ".codex", "sessions", "2026", "11", "20", "rollout-frames.jsonl.zst");
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, Buffer.concat(lines.map((line) => zstdCompressSync(`${line}\n`))));

    const stats = await new CodexUsageProvider({ root }).getStats();

    assert.equal(stats.summary.linesRead, 5);
    assert.equal(stats.summary.totals.inputTokens, 3_000);
  });
});

test("CodexUsageProvider rereads the rest of a rollout in smaller chunks when a read runs out of memory", async (t) => {
  await withTempRoot(async (root) => {
    const usage = (inputTokens) => ({ input_tokens: inputTokens, cached_input_tokens: 0, output_tokens: 0, total_tokens: inputTokens });
    const rollout = (inputTokens) => [
      turnContext("gpt-6-astra"),
      tokenEvent({ timestamp: "2026-11-20T09:00:00.000Z", total: usage(inputTokens), last: usage(inputTokens) })
    ];
    await writeSession(root, "2026/11/20/rollout-plain.jsonl", rollout(1_000));
    await writeSession(root, "2026/11/20/rollout-cold.jsonl.zst", rollout(200));
    const { createReadStream } = nodeFs;
    let smallestFailingChunk = 16 * 1024;
    t.mock.method(nodeFs, "createReadStream", (filePath, { start, highWaterMark }) =>
      highWaterMark < smallestFailingChunk
        ? createReadStream(filePath, { start, highWaterMark })
        : Readable.from((async function* () {
            yield* createReadStream(filePath, { start, end: start + 9 });
            throw Object.assign(new Error("ENOMEM: not enough memory, read"), { code: "ENOMEM" });
          })())
    );

    const stats = await new CodexUsageProvider({ root }).getStats();
    assert.equal(stats.summary.filesScanned, 2);
    assert.equal(stats.summary.totals.inputTokens, 1_200);

    smallestFailingChunk = 0;
    await assert.rejects(new CodexUsageProvider({ root }).getStats(), { code: "ENOMEM" });
  });
});

test("CodexUsageProvider splits JSONL only on newlines, keeping U+2028 and U+2029 inside a line", async () => {
  await withTempRoot(async (root) => {
    const usage = { input_tokens: 1_000, cached_input_tokens: 0, output_tokens: 10, total_tokens: 1_010 };
    const rollout = (id) => [
      turnContext("gpt-6-astra"),
      JSON.stringify({
        timestamp: "2026-11-20T09:00:00.000Z",
        type: "token_usage_record",
        payload: { response_id: `${id}\u2028line\u2029paragraph`, usage }
      })
    ];
    await writeSession(root, "2026/11/20/rollout-plain.jsonl", rollout("plain"));
    await writeSession(root, "2026/11/20/rollout-cold.jsonl.zst", rollout("cold"));
    await fs.writeFile(
      path.join(root, ".codex", "sessions", "2026", "11", "20", "rollout-crlf.jsonl"),
      [codexSessionMeta(codexAccountId), codexThreadSettings("default"), ...rollout("crlf")].join("\r\n")
    );

    const stats = await new CodexUsageProvider({ root }).getStats();

    assert.equal(stats.summary.linesRead, 12);
    assert.equal(stats.summary.tokenEvents, 3);
    assert.equal(stats.summary.totals.inputTokens, 3_000);
    assert.equal(stats.warnings.some((warning) => warning.includes("malformed")), false);
  });
});

test("reportAnonymousUsage puts the response body of a rejected report into the error", async () => {
  await withTempRoot(async (root) => {
    await writeCodexAuth(root, codexAuth(codexAccountId, "ivan@devforth.io"));
    await writeSession(root, "2026/12/04/rollout.jsonl", [
      turnContext("gpt-6-astra"),
      codexLimitTurn("2026-12-04T09:00:00.000Z", 1_000, 10),
      codexLimitTurn("2026-12-04T09:10:00.000Z", 2_000, 20)
    ]);
    const stats = await new CodexUsageProvider({ root }).getStats();
    const body = JSON.stringify({ message: "Invalid request body", details: [{ path: ["data", 0, "plan_id"], message: "Required" }] });
    const originalRequest = https.request;
    https.request = (_options, callback) =>
      Object.assign(
        new Writable({
          write: (_chunk, _encoding, done) => done(),
          final: (done) => {
            callback(Object.assign(Readable.from([Buffer.from(body)]), { statusCode: 400 }));
            done();
          }
        }),
        { setTimeout: () => {} }
      );
    syncBuiltinESMExports();
    try {
      await assert.rejects(reportAnonymousUsage([stats]), { message: `Unexpected response status: 400 ${body}` });
    } finally {
      https.request = originalRequest;
      syncBuiltinESMExports();
    }
  });
});

test("ClaudeUsageProvider dedupes repeated assistant transcript entries", async () => {
  await withTempRoot(async (root) => {
    await writeClaudeSession(root, "sample-project/session.jsonl", [
      JSON.stringify({
        type: "user",
        sessionId: "claude-session-1",
        timestamp: "2026-06-18T20:00:00.000Z",
        message: { role: "user", content: "hello" }
      }),
      claudeAssistantEvent({
        timestamp: "2026-06-18T20:00:01.000Z",
        requestId: "req-1",
        messageId: "msg-1",
        model: "claude-sonnet-4-6",
        inputTokens: 100,
        cacheReadInputTokens: 50,
        cacheCreation5mInputTokens: 20,
        outputTokens: 10
      }),
      claudeAssistantEvent({
        timestamp: "2026-06-18T20:00:01.100Z",
        requestId: "req-1",
        messageId: "msg-1",
        model: "claude-sonnet-4-6",
        inputTokens: 100,
        cacheReadInputTokens: 50,
        cacheCreation5mInputTokens: 20,
        outputTokens: 10
      }),
      claudeAssistantEvent({
        timestamp: "2026-06-19T20:05:01.000Z",
        requestId: "req-2",
        messageId: "msg-2",
        model: "claude-opus-4-8",
        inputTokens: 40,
        cacheReadInputTokens: 30,
        cacheCreation1hInputTokens: 10,
        outputTokens: 5
      })
    ]);

    const stats = await new ClaudeUsageProvider({ root }).getStats();
    assert.equal(stats.providerId, "claude");
    assert.equal(stats.providerLabel, "Claude");
    assert.equal(stats.summary.filesScanned, 1);
    assert.equal(stats.summary.tokenEvents, 2);
    assert.equal(stats.summary.totals.inputTokens, 140);
    assert.equal(stats.summary.totals.cacheWrite5mInputTokens, 20);
    assert.equal(stats.summary.totals.cacheWrite1hInputTokens, 10);
    assert.equal(stats.summary.totals.cacheReadInputTokens, 80);
    assert.equal(stats.summary.totals.outputTokens, 15);
    assert.equal(stats.modelUsage.length, 2);
    assert.deepEqual(
      stats.dayUsage.map((row) => row.dayKey),
      ["2026-06-19", "2026-06-18"]
    );
    assert.equal(stats.dayUsage[0].totals.inputTokens, 40);
    assert.equal(stats.dayUsage[0].totals.outputTokens, 5);
    assert.equal(stats.dayUsage[1].totals.inputTokens, 100);
    assert.deepEqual(
      stats.modelUsage.map((row) => row.modelId).sort(),
      ["claude-opus-4-8", "claude-sonnet-4-6"]
    );
    assert.deepEqual(stats.primaryLimitWindows, []);
    assert.deepEqual(stats.secondaryLimitWindows, []);
    assert.equal(stats.warnings.some((warning) => warning.includes("Collapsed 1 duplicate Claude usage event")), false);

    const verboseStats = await new ClaudeUsageProvider({ root }).getStats({ verbose: true });
    assert.equal(verboseStats.warnings.some((warning) => warning.includes("Collapsed 1 duplicate Claude usage event")), true);
  });
});

test("ClaudeUsageProvider prices Fable 5.1 and permanent Sonnet 5 rates", async () => {
  await withTempRoot(async (root) => {
    await writeClaudeSession(root, "sample-project/current-pricing.jsonl", [
      claudeAssistantEvent({
        timestamp: "2026-09-05T12:00:01.000Z",
        requestId: "req-fable-5-1",
        messageId: "msg-fable-5-1",
        model: "claude-fable-5-1",
        inputTokens: 100_000,
        cacheReadInputTokens: 40_000,
        cacheCreation5mInputTokens: 10_000,
        cacheCreation1hInputTokens: 5_000,
        outputTokens: 10_000
      }),
      claudeAssistantEvent({
        timestamp: "2026-09-05T12:01:01.000Z",
        requestId: "req-sonnet-5",
        messageId: "msg-sonnet-5",
        model: "claude-sonnet-5",
        inputTokens: 1_000_000,
        outputTokens: 1_000_000
      }),
      claudeAssistantEvent({
        timestamp: "2026-09-05T12:02:01.000Z",
        requestId: "req-mythos-5-1",
        messageId: "msg-mythos-5-1",
        model: "claude-mythos-5-1",
        inputTokens: 1_000_000,
        cacheReadInputTokens: 1_000_000,
        outputTokens: 1_000_000
      })
    ]);

    const stats = await new ClaudeUsageProvider({ root }).getStats();
    const byModel = new Map(stats.modelUsage.map((row) => [row.modelId, row.totals]));
    const fableTotals = byModel.get("claude-fable-5-1");

    assert.equal(fableTotals?.cacheReadInputTokens, 40_000);
    assert.equal(fableTotals?.cacheWrite5mInputTokens, 10_000);
    assert.equal(fableTotals?.cacheWrite1hInputTokens, 5_000);
    assert.ok(Math.abs((fableTotals?.estimatedCredits ?? 0) - 173.5) < 1e-9);
    assert.ok(Math.abs((byModel.get("claude-sonnet-5")?.estimatedCredits ?? 0) - 1200) < 1e-9);
    assert.ok(Math.abs((byModel.get("claude-mythos-5-1")?.estimatedCredits ?? 0) - 6025) < 1e-9);
    assert.equal(stats.warnings.some((warning) => warning.includes("claude-fable-5-1")), false);
  });
});

test("ClaudeUsageProvider prices fast mode and metered web searches", async () => {
  await withTempRoot(async (root) => {
    await writeClaudeSession(root, "sample-project/fast-and-tools.jsonl", [
      claudeAssistantEvent({
        timestamp: "2026-09-05T12:00:01.000Z",
        requestId: "req-fast",
        messageId: "msg-fast",
        model: "claude-opus-5",
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        speed: "fast",
        webSearchRequests: 2
      }),
      claudeAssistantEvent({
        timestamp: "2026-09-05T12:00:02.000Z",
        requestId: "req-fast-fable",
        messageId: "msg-fast-fable",
        model: "claude-fable-5-2",
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        speed: "fast"
      })
    ]);

    const stats = await new ClaudeUsageProvider({ root }).getStats();
    const creditsByModel = Object.fromEntries(stats.modelUsage.map((row) => [row.modelId, row.totals.estimatedCredits]));
    // ($5 input + $25 output) * 2 fast + 2 * $0.01 search = $60.02.
    assert.ok(Math.abs(creditsByModel["claude-opus-5"] - 6_002) < 1e-9);
    // ($8 input + $40 output) * 2 fast = $96.
    assert.ok(Math.abs(creditsByModel["claude-fable-5-2"] - 9_600) < 1e-9);
  });
});

test("ClaudeUsageProvider reports standard and fast usage of each model apart", async () => {
  await withTempRoot(async (root) => {
    await writeClaudeAccount(root);
    const turn = (requestId, model, speed) =>
      claudeAssistantEvent({
        timestamp: "2026-12-04T09:00:00.000Z",
        requestId,
        messageId: `msg-${requestId}`,
        model,
        inputTokens: 100_000,
        outputTokens: 10_000,
        speed
      });
    await writeClaudeSession(root, "sample-project/speeds.jsonl", [
      claudeSessionStart(),
      turn("opus-standard", "claude-opus-5-5", "standard"),
      turn("opus-fast", "claude-opus-5-5", "fast"),
      turn("fable-fast", "claude-fable-5-2", "fast")
    ]);

    const stats = await new ClaudeUsageProvider({
      root,
      readUsageCommandOutput: claudeUsageOutput(claudeLimit("session", 12, "2026-12-04T12:00:00+00:00")),
      now: () => new Date("2026-12-04T10:00:00.000Z")
    }).getStats();
    const [report] = await buildAnonymousUsageReports([stats]);
    const tokens = { output: 10_000, input_non_cache: 100_000, input_cache_w5m: 0, input_cache_w1h: 0, input_cache_read: 0 };

    assert.equal(stats.summary.tokenEvents, 3);
    assert.equal(report.value_dollars, 4.2);
    assert.deepEqual(report.usage_raw, {
      "claude-opus-5-5": {
        standard: { price_multiplier: 1, ...tokens },
        fast: { price_multiplier: 2, ...tokens }
      },
      "claude-fable-5-2": { fast: { price_multiplier: 2, ...tokens } }
    });
  });
});

test("ClaudeUsageProvider withholds a limit window with an unpriced speed and keeps its baseline", async () => {
  await withTempRoot(async (root) => {
    await writeClaudeAccount(root);
    const resetsAt = "2026-12-08T23:00:00+00:00";
    const event = (minute, model, speed) =>
      claudeAssistantEvent({
        timestamp: `2026-12-04T10:${minute}:00.000Z`,
        requestId: `req-${minute}`,
        messageId: `msg-${minute}`,
        model,
        inputTokens: 100_000,
        outputTokens: 10_000,
        speed
      });
    const lines = [claudeSessionStart(), event("00", "claude-opus-5-5", "standard")];
    await writeClaudeSession(root, "sample-project/speeds.jsonl", lines);
    await sampleClaudeWeek(root, 40, resetsAt, "2026-12-04T10:01:00.000Z");

    lines.push(event("05", "claude-sonnet-4-6", "fast"), event("06", "claude-opus-5-5", "turbo"));
    await writeClaudeSession(root, "sample-project/speeds.jsonl", lines);
    const stats = await sampleClaudeWeek(root, 45, resetsAt, "2026-12-04T10:10:00.000Z");
    const warning = stats.warnings.find((entry) => entry.startsWith("No official price multiplier for:"));

    assert.equal(stats.summary.tokenEvents, 3);
    assert.equal(stats.limitsFailed, true);
    assert.ok(warning.includes("claude-sonnet-4-6 fast"));
    assert.ok(warning.includes("claude-opus-5-5 turbo"));
    assert.deepEqual(await buildAnonymousUsageReports([stats]), []);
    assert.deepEqual(
      (await readClaudeLimitSamplesFile(root)).map(({ sampledAt, percent }) => [sampledAt, percent]),
      [["2026-12-04T10:01:00Z", 40]]
    );
  });
});

test("ClaudeUsageProvider marks unknown model cost unavailable", async () => {
  await withTempRoot(async (root) => {
    await writeClaudeSession(root, "sample-project/unknown-price.jsonl", [
      claudeAssistantEvent({
        timestamp: "2026-09-05T12:00:01.000Z",
        requestId: "req-unknown",
        messageId: "msg-unknown",
        model: "claude-future-9",
        inputTokens: 100,
        outputTokens: 10
      })
    ]);

    const stats = await new ClaudeUsageProvider({ root }).getStats();
    assert.equal(stats.summary.totals.estimatedCreditsStatus, "unavailable");
    assert.equal(stats.warnings.some((warning) => warning.includes("claude-future-9")), true);
  });
});

test("ClaudeUsageProvider applies the US inference surcharge case-insensitively", async () => {
  await withTempRoot(async (root) => {
    // One clean input-only million tokens per event keeps the credit math exact:
    // claude-sonnet-4-6 input is $3/1M, credits are USD * 100, US adds 10%.
    const makeEvent = (suffix, inferenceGeo) =>
      claudeAssistantEvent({
        timestamp: `2026-06-18T20:00:0${suffix}.000Z`,
        requestId: `req-${suffix}`,
        messageId: `msg-${suffix}`,
        model: "claude-sonnet-4-6",
        inputTokens: 1_000_000,
        outputTokens: 0,
        inferenceGeo
      });

    await writeClaudeSession(root, "geo-project/session.jsonl", [
      makeEvent("1", "us"),
      makeEvent("2", "US"),
      makeEvent("3", "eu")
    ]);

    const stats = await new ClaudeUsageProvider({ root }).getStats();
    assert.equal(stats.summary.tokenEvents, 3);
    // 330 ("us") + 330 ("US", surcharged) + 300 ("eu", no surcharge) = 960.
    // Without case-insensitive matching "US" would drop to 300 and total 930.
    assert.ok(Math.abs(stats.summary.totals.estimatedCredits - 960) < 0.0000001);
  });
});

test("ClaudeUsageProvider keeps the most complete keyed usage snapshot instead of first-write-wins", async () => {
  await withTempRoot(async (root) => {
    await writeClaudeSession(root, "sample-project/key-collision.jsonl", [
      claudeAssistantEvent({
        timestamp: "2026-06-18T20:00:01.000Z",
        requestId: "req-1",
        messageId: "msg-1",
        model: "claude-sonnet-4-6",
        inputTokens: 40,
        cacheReadInputTokens: 10,
        outputTokens: 5
      }),
      claudeAssistantEvent({
        timestamp: "2026-06-18T20:00:02.000Z",
        requestId: "req-1",
        messageId: "msg-1",
        model: "claude-sonnet-4-6",
        inputTokens: 100,
        cacheReadInputTokens: 50,
        cacheCreation5mInputTokens: 20,
        outputTokens: 10
      })
    ]);

    const stats = await new ClaudeUsageProvider({ root }).getStats();
    assert.equal(stats.summary.tokenEvents, 1);
    assert.equal(stats.summary.totals.inputTokens, 100);
    assert.equal(stats.summary.totals.cacheWrite5mInputTokens, 20);
    assert.equal(stats.summary.totals.cacheWrite1hInputTokens, 0);
    assert.equal(stats.summary.totals.cacheReadInputTokens, 50);
    assert.equal(stats.summary.totals.outputTokens, 10);
    assert.equal(
      stats.warnings.some((warning) => warning.includes("kept the most complete same-key snapshot")),
      false
    );

    const verboseStats = await new ClaudeUsageProvider({ root }).getStats({ verbose: true });
    assert.equal(
      verboseStats.warnings.some((warning) => warning.includes("kept the most complete same-key snapshot")),
      true
    );
  });
});

test("ClaudeUsageProvider does not fabricate cache-write tokens when same-key snapshots split the 5m/1h buckets", async () => {
  await withTempRoot(async (root) => {
    await writeClaudeSession(root, "sample-project/cache-bucket-split.jsonl", [
      claudeAssistantEvent({
        timestamp: "2026-06-18T20:00:01.000Z",
        requestId: "req-split",
        messageId: "msg-split",
        model: "claude-sonnet-4-6",
        inputTokens: 100,
        cacheCreation5mInputTokens: 100,
        cacheCreation1hInputTokens: 0,
        outputTokens: 10
      }),
      claudeAssistantEvent({
        timestamp: "2026-06-18T20:00:02.000Z",
        requestId: "req-split",
        messageId: "msg-split",
        model: "claude-sonnet-4-6",
        inputTokens: 100,
        cacheCreation5mInputTokens: 0,
        cacheCreation1hInputTokens: 100,
        outputTokens: 10
      })
    ]);

    const stats = await new ClaudeUsageProvider({ root }).getStats();
    assert.equal(stats.summary.tokenEvents, 1);
    // A field-wise maximum would report 200 cache-write tokens (5m=100 + 1h=100); a single
    // coherent snapshot keeps the real total of 100.
    assert.equal(
      stats.summary.totals.cacheWrite5mInputTokens + stats.summary.totals.cacheWrite1hInputTokens,
      100
    );
    assert.equal(stats.summary.totals.inputTokens, 100);
    assert.equal(stats.summary.totals.outputTokens, 10);
  });
});

test("ClaudeUsageProvider does not sum streamed same-key output snapshots as separate billable events", async () => {
  await withTempRoot(async (root) => {
    await writeClaudeSession(root, "sample-project/output-snapshots.jsonl", [
      claudeAssistantEvent({
        timestamp: "2026-06-18T20:00:01.000Z",
        requestId: "req-snapshot",
        messageId: "msg-snapshot",
        model: "claude-opus-4-8",
        inputTokens: 400,
        cacheReadInputTokens: 1200,
        cacheCreation1hInputTokens: 300,
        outputTokens: 200
      }),
      claudeAssistantEvent({
        timestamp: "2026-06-18T20:00:02.000Z",
        requestId: "req-snapshot",
        messageId: "msg-snapshot",
        model: "claude-opus-4-8",
        inputTokens: 400,
        cacheReadInputTokens: 1200,
        cacheCreation1hInputTokens: 300,
        outputTokens: 800
      })
    ]);

    const stats = await new ClaudeUsageProvider({ root }).getStats();
    assert.equal(stats.summary.tokenEvents, 1);
    assert.equal(stats.summary.totals.inputTokens, 400);
    assert.equal(stats.summary.totals.cacheReadInputTokens, 1200);
    assert.equal(stats.summary.totals.cacheWrite1hInputTokens, 300);
    assert.equal(stats.summary.totals.outputTokens, 800);
    assert.equal(stats.dayUsage.length, 1);
    assert.equal(stats.dayUsage[0].totals.outputTokens, 800);

    const verboseStats = await new ClaudeUsageProvider({ root }).getStats({ verbose: true });
    assert.equal(verboseStats.summary.tokenEvents, 1);
    assert.equal(
      verboseStats.warnings.some((warning) => warning.includes("avoid double-counting cumulative snapshots")),
      true
    );
  });
});

test("ClaudeUsageProvider counts nested workflow subagent transcripts and dedupes their streamed snapshots", async () => {
  await withTempRoot(async (root) => {
    await writeClaudeSession(root, "wf-project/sess-1.jsonl", [
      claudeAssistantEvent({
        timestamp: "2026-06-18T20:00:00.000Z",
        requestId: "req-orchestrator",
        messageId: "msg-orchestrator",
        model: "claude-opus-4-8",
        inputTokens: 1000,
        cacheReadInputTokens: 2000,
        cacheCreation1hInputTokens: 500,
        outputTokens: 100
      })
    ]);
    // Workflow subagents live in a deeply nested directory next to the parent
    // session file: <session>/subagents/workflows/<wf>/<agent>.jsonl
    await writeClaudeSession(root, "wf-project/sess-1/subagents/workflows/wf-audit/agent-verify.jsonl", [
      // Two streamed snapshots of the SAME request: identical input/cache, growing
      // output. They must collapse to a single billable event using the max output.
      claudeAssistantEvent({
        timestamp: "2026-06-18T20:00:01.000Z",
        requestId: "req-sub-1",
        messageId: "msg-sub-1",
        model: "claude-opus-4-8",
        inputTokens: 200,
        cacheReadInputTokens: 800,
        cacheCreation5mInputTokens: 100,
        outputTokens: 5
      }),
      claudeAssistantEvent({
        timestamp: "2026-06-18T20:00:01.200Z",
        requestId: "req-sub-1",
        messageId: "msg-sub-1",
        model: "claude-opus-4-8",
        inputTokens: 200,
        cacheReadInputTokens: 800,
        cacheCreation5mInputTokens: 100,
        outputTokens: 300
      }),
      claudeAssistantEvent({
        timestamp: "2026-06-18T20:00:02.000Z",
        requestId: "req-sub-2",
        messageId: "msg-sub-2",
        model: "claude-opus-4-8",
        inputTokens: 50,
        cacheReadInputTokens: 900,
        outputTokens: 40
      })
    ]);

    const stats = await new ClaudeUsageProvider({ root }).getStats();
    assert.equal(stats.summary.filesScanned, 2);
    // 1 orchestrator + 2 subagent requests (the two snapshots of req-sub-1 collapse).
    assert.equal(stats.summary.tokenEvents, 3);
    assert.equal(stats.summary.totals.inputTokens, 1000 + 200 + 50);
    assert.equal(stats.summary.totals.cacheReadInputTokens, 2000 + 800 + 900);
    assert.equal(stats.summary.totals.cacheWrite5mInputTokens, 100);
    assert.equal(stats.summary.totals.cacheWrite1hInputTokens, 500);
    // Subagent output is the final snapshot (300), never the partial (5) nor their sum (305).
    assert.equal(stats.summary.totals.outputTokens, 100 + 300 + 40);
  });
});

test("ClaudeUsageProvider preserves real model usage when a later same-key synthetic row appears", async () => {
  await withTempRoot(async (root) => {
    await writeClaudeSession(root, "sample-project/keyed-synthetic-followup.jsonl", [
      claudeAssistantEvent({
        timestamp: "2026-06-18T20:00:01.000Z",
        requestId: "req-synthetic-followup",
        messageId: "msg-synthetic-followup",
        model: "claude-sonnet-4-6",
        inputTokens: 100,
        cacheReadInputTokens: 50,
        outputTokens: 10
      }),
      claudeAssistantEvent({
        timestamp: "2026-06-18T20:00:02.000Z",
        requestId: "req-synthetic-followup",
        messageId: "msg-synthetic-followup",
        model: "<synthetic>",
        inputTokens: 0,
        outputTokens: 0
      })
    ]);

    const stats = await new ClaudeUsageProvider({ root }).getStats();
    assert.equal(stats.summary.tokenEvents, 1);
    assert.equal(stats.summary.totals.inputTokens, 100);
    assert.equal(stats.summary.totals.cacheReadInputTokens, 50);
    assert.equal(stats.summary.totals.outputTokens, 10);
    assert.equal(stats.modelUsage.some((row) => row.modelId === "<synthetic>"), false);
    assert.equal(stats.modelUsage.some((row) => row.modelId === "claude-sonnet-4-6"), true);

    const verboseStats = await new ClaudeUsageProvider({ root }).getStats({ verbose: true });
    assert.equal(
      verboseStats.warnings.some((warning) => warning.includes("avoid double-counting cumulative snapshots")),
      true
    );
  });
});

test("ClaudeUsageProvider aggregates Claude entrypoints and reports the first live sample cumulatively", async () => {
  await withTempRoot(async (root) => {
    await writeClaudeAccount(root, { organizationRateLimitTier: "default_claude_max_1x" });
    await writeClaudeSession(root, "sample-project/mixed-entrypoints.jsonl", [
      claudeSessionStart(),
      claudeAssistantEvent({
        timestamp: "2026-06-25T08:00:00.000Z",
        requestId: "req-vscode-session",
        messageId: "msg-vscode-session",
        entrypoint: "claude-vscode",
        model: "claude-sonnet-4-6",
        inputTokens: 100,
        outputTokens: 10
      }),
      claudeAssistantEvent({
        timestamp: "2026-06-20T14:00:00.000Z",
        requestId: "req-vscode-week",
        messageId: "msg-vscode-week",
        entrypoint: "claude-vscode",
        model: "claude-opus-4-8",
        inputTokens: 40,
        outputTokens: 5
      }),
      claudeAssistantEvent({
        timestamp: "2026-06-25T09:00:00.000Z",
        requestId: "req-cli-session",
        messageId: "msg-cli-session",
        entrypoint: "sdk-cli",
        model: "claude-sonnet-4-5",
        inputTokens: 70,
        outputTokens: 7
      }),
      claudeAssistantEvent({
        timestamp: "2026-06-25T09:30:00.000Z",
        requestId: "req-unknown-entrypoint",
        messageId: "msg-unknown-entrypoint",
        entrypoint: "mystery-cli",
        model: "claude-sonnet-4-5",
        inputTokens: 999,
        outputTokens: 99
      })
    ]);

    const stats = await new ClaudeUsageProvider({
      root,
      readUsageCommandOutput: claudeUsageOutput(
        claudeLimit("session", 20, "2026-06-25T12:29:59.633106+00:00"),
        claudeLimit("weekly_all", 63.4, "2026-06-25T12:00:00.123456+00:00")
      ),
      now: () => new Date("2026-06-25T10:00:00.000Z")
    }).getStats();

    assert.equal(stats.summary.filesScanned, 1);
    assert.equal(stats.summary.tokenEvents, 4);
    assert.equal(stats.summary.totals.inputTokens, 1209);
    assert.equal(stats.summary.totals.outputTokens, 121);
    assert.deepEqual(
      stats.modelUsage.map((row) => row.modelId).sort(),
      ["claude-opus-4-8", "claude-sonnet-4-5", "claude-sonnet-4-6"]
    );
    assert.equal(stats.primaryLimitWindows.length, 1);
    const [session] = stats.primaryLimitWindows;
    assert.equal(session.planType, "team|default_claude_max_1x");
    assert.equal(session.limitId, "session");
    assert.equal(session.windowMinutes, 300);
    assert.equal(session.startTimeUtcIso, "2026-06-25T07:30:00Z");
    assert.equal(session.endTimeUtcIso, "2026-06-25T12:30:00Z");
    assert.equal(session.minUsedPercent, 0);
    assert.equal(session.maxUsedPercent, 20);
    assert.equal(session.measuredUsedPercent, 20);
    assert.equal(session.pairedUsageStartUtcIso, undefined);
    assert.equal(session.totals.inputTokens, 1169);
    assert.equal(session.totals.outputTokens, 116);
    assert.equal(stats.secondaryLimitWindows.length, 1);
    const [week] = stats.secondaryLimitWindows;
    assert.equal(week.limitId, "weekly_all");
    assert.equal(week.windowMinutes, 10080);
    assert.equal(week.maxUsedPercent, 63.4);
    assert.equal(week.measuredUsedPercent, 63.4);
    assert.equal(week.totals.inputTokens, 1209);
    assert.equal(week.totals.outputTokens, 121);
    assert.equal(stats.analytics.agentName, "Claude");
    assert.equal(
      stats.analytics.userIdHash,
      createHash("md5").update("Claude-ivan@devforth.io-org-1-Devforth").digest("hex")
    );
    assert.deepEqual(reportedUserIdHashes(stats), [stats.analytics.userIdHash]);
    await stats.saveLimitBaselines(selectReportedWindows(stats));
    assert.deepEqual(await readClaudeLimitSamplesFile(root), [
      {
        planId: "team|default_claude_max_1x",
        limitId: "session",
        resetsAt: "2026-06-25T12:30:00Z",
        sampledAt: "2026-06-25T10:00:00Z",
        percent: 20
      },
      {
        planId: "team|default_claude_max_1x",
        limitId: "weekly_all",
        resetsAt: "2026-06-25T12:00:00Z",
        sampledAt: "2026-06-25T10:00:00Z",
        percent: 63.4
      }
    ]);
  });
});

test("ClaudeUsageProvider pairs a later sample with the usage since the previous sample", async () => {
  await withTempRoot(async (root) => {
    await writeClaudeAccount(root);
    const sessionLines = [
      claudeSessionStart(),
      claudeAssistantEvent({
        timestamp: "2026-12-04T09:00:00.000Z",
        requestId: "req-before",
        messageId: "msg-before",
        model: "claude-sonnet-5",
        inputTokens: 1_000_000,
        outputTokens: 0
      })
    ];
    await writeClaudeSession(root, "sample-project/delta.jsonl", sessionLines);

    const first = await sampleClaudeWeek(root, 98.4, "2026-12-08T22:59:59.633106+00:00", "2026-12-04T10:00:00.000Z");
    assert.equal(first.secondaryLimitWindows[0].measuredUsedPercent, 98.4);
    assert.equal(first.secondaryLimitWindows[0].pairedUsageStartUtcIso, undefined);

    await writeClaudeSession(root, "sample-project/delta.jsonl", [
      ...sessionLines,
      claudeAssistantEvent({
        timestamp: "2026-12-04T10:05:00.000Z",
        requestId: "req-after",
        messageId: "msg-after",
        model: "claude-sonnet-5",
        inputTokens: 500_000,
        outputTokens: 0
      })
    ]);
    const second = await sampleClaudeWeek(root, 98.7, "2026-12-08T23:00:00.123456+00:00", "2026-12-04T10:10:00.000Z");
    const [week] = second.secondaryLimitWindows;
    assert.equal(week.minUsedPercent, 98.4);
    assert.equal(week.maxUsedPercent, 98.7);
    assert.equal(week.measuredUsedPercent, 0.3);
    assert.equal(week.pairedUsageStartUtcIso, "2026-12-04T10:00:00Z");
    assert.equal(week.totals.inputTokens, 500_000);

    const [report] = await buildAnonymousUsageReports([second]);
    assert.equal(report.used_percents, 0.3);
    assert.equal(report.value_dollars, 1);
    assert.equal(report.window_start_utc_iso, "2026-12-01T23:00:00Z");
    assert.equal(report.paired_from_utc_iso, "2026-12-04T10:00:00Z");
  });
});

test("ClaudeUsageProvider holds the baseline on equal samples and skips growth without local usage", async () => {
  await withTempRoot(async (root) => {
    await writeClaudeAccount(root);
    const resetsAt = "2026-12-08T23:00:00+00:00";
    await writeClaudeSession(root, "sample-project/baseline.jsonl", [
      claudeSessionStart(),
      claudeAssistantEvent({
        timestamp: "2026-12-04T10:05:00.000Z",
        requestId: "req-held",
        messageId: "msg-held",
        model: "claude-sonnet-5",
        inputTokens: 100,
        outputTokens: 10
      })
    ]);

    await sampleClaudeWeek(root, 10, resetsAt, "2026-12-04T10:00:00.000Z");
    const held = await sampleClaudeWeek(root, 10, resetsAt, "2026-12-04T10:10:00.000Z");
    assert.equal(held.secondaryLimitWindows[0].measuredUsedPercent, null);
    assert.equal(held.secondaryLimitWindows[0].pairedUsageStartUtcIso, "2026-12-04T10:00:00Z");

    const grown = await sampleClaudeWeek(root, 11, resetsAt, "2026-12-04T10:20:00.000Z");
    assert.equal(grown.secondaryLimitWindows[0].measuredUsedPercent, 1);
    assert.equal(grown.secondaryLimitWindows[0].pairedUsageStartUtcIso, "2026-12-04T10:00:00Z");
    assert.equal(grown.secondaryLimitWindows[0].totals.inputTokens, 100);

    const invisible = await sampleClaudeWeek(root, 12, resetsAt, "2026-12-04T10:30:00.000Z");
    assert.equal(invisible.secondaryLimitWindows[0].measuredUsedPercent, null);
    assert.equal(invisible.secondaryLimitWindows[0].totals.eventCount, 0);
    assert.deepEqual(await buildAnonymousUsageReports([invisible]), []);
    assert.deepEqual(
      (await readClaudeLimitSamplesFile(root)).map(({ sampledAt, percent }) => [sampledAt, percent]),
      [["2026-12-04T10:30:00Z", 12]]
    );
  });
});

test("ClaudeUsageProvider pairs live windows only with sessions of the current account", async () => {
  await withTempRoot(async (root) => {
    await writeClaudeAccount(root, { organizationType: "claude_max", userRateLimitTier: "default_claude_max_20x" });
    await writeClaudeSession(root, "sample-project/current.jsonl", [
      claudeSessionStart("current-session"),
      claudeAssistantEvent({
        sessionId: "current-session",
        timestamp: "2026-06-25T08:00:00.000Z",
        requestId: "req-current",
        messageId: "msg-current",
        model: "claude-sonnet-5",
        inputTokens: 100,
        outputTokens: 10
      })
    ]);
    await writeClaudeSession(root, "sample-project/other.jsonl", [
      claudeSessionStart("other-session", { accountUuid: "account-2", organizationUuid: "org-2" }),
      claudeAssistantEvent({
        sessionId: "other-session",
        timestamp: "2026-06-25T08:10:00.000Z",
        requestId: "req-other",
        messageId: "msg-other",
        model: "claude-sonnet-5",
        inputTokens: 50,
        outputTokens: 5
      })
    ]);
    await writeClaudeSession(root, "sample-project/unowned.jsonl", [
      claudeAssistantEvent({
        sessionId: "unowned-session",
        timestamp: "2026-06-25T08:20:00.000Z",
        requestId: "req-unowned",
        messageId: "msg-unowned",
        model: "claude-sonnet-5",
        inputTokens: 25,
        outputTokens: 2
      })
    ]);

    const stats = await new ClaudeUsageProvider({
      root,
      readUsageCommandOutput: claudeUsageOutput(claudeLimit("session", 30, "2026-06-25T12:30:00+00:00")),
      now: () => new Date("2026-06-25T10:00:00.000Z")
    }).getStats();

    assert.equal(stats.summary.totals.inputTokens, 175);
    assert.equal(stats.primaryLimitWindows[0].planType, "max|default_claude_max_20x");
    assert.equal(stats.primaryLimitWindows[0].totals.inputTokens, 100);
  });
});

test("ClaudeUsageProvider attributes live window events only to the credential org of each request", async () => {
  await withTempRoot(async (root) => {
    await writeClaudeAccount(root);
    const switchedEvent = (requestId, timestamp, inputTokens) =>
      claudeAssistantEvent({ timestamp, requestId, messageId: `msg-${requestId}`, model: "claude-sonnet-5", inputTokens, outputTokens: 1 });
    await writeClaudeSession(root, "sample-project/switched.jsonl", [
      claudeSessionStart(undefined, { accountUuid: "account-1", organizationUuid: "org-0" }),
      switchedEvent("req-old-org", "2026-06-25T08:00:00.000Z", 100),
      claudeCredentialOrg("org-1"),
      switchedEvent("req-new-org", "2026-06-25T09:00:00.000Z", 40)
    ]);
    await writeClaudeSession(root, "sample-project/switched/subagents/agent-1.jsonl", [
      claudeCredentialOrg("org-1"),
      switchedEvent("req-new-org-agent", "2026-06-25T09:30:00.000Z", 20)
    ]);
    await writeClaudeSession(root, "sample-project/no-credential-org.jsonl", [
      JSON.stringify({ type: "session-owner", sessionId: "no-org-session", ...claudeAccount }),
      claudeAssistantEvent({
        sessionId: "no-org-session",
        timestamp: "2026-06-25T09:40:00.000Z",
        requestId: "req-no-org",
        messageId: "msg-no-org",
        model: "claude-sonnet-5",
        inputTokens: 80,
        outputTokens: 1
      })
    ]);

    const stats = await new ClaudeUsageProvider({
      root,
      readUsageCommandOutput: claudeUsageOutput(claudeLimit("session", 30, "2026-06-25T12:30:00+00:00")),
      now: () => new Date("2026-06-25T10:00:00.000Z")
    }).getStats();

    assert.equal(stats.summary.totals.inputTokens, 240);
    assert.equal(stats.primaryLimitWindows[0].totals.inputTokens, 60);
  });
});

test("ClaudeUsageProvider tracks model-scoped weekly windows separately from the all-models week", async () => {
  await withTempRoot(async (root) => {
    await writeClaudeAccount(root);
    await writeClaudeSession(root, "sample-project/scoped-week.jsonl", [
      claudeSessionStart(),
      claudeAssistantEvent({
        timestamp: "2026-06-28T08:00:00.000Z",
        requestId: "req-fable-week",
        messageId: "msg-fable-week",
        model: "claude-fable-5",
        inputTokens: 60,
        outputTokens: 6
      }),
      claudeAssistantEvent({
        timestamp: "2026-06-28T09:00:00.000Z",
        requestId: "req-sonnet-week",
        messageId: "msg-sonnet-week",
        model: "claude-sonnet-5",
        inputTokens: 40,
        outputTokens: 4
      }),
      claudeAssistantEvent({
        timestamp: "2026-06-28T10:00:00.000Z",
        requestId: "req-opus-week",
        messageId: "msg-opus-week",
        model: "claude-opus-4-8",
        inputTokens: 20,
        outputTokens: 2
      })
    ]);

    const stats = await new ClaudeUsageProvider({
      root,
      readUsageCommandOutput: claudeUsageOutput(
        claudeLimit("weekly_all", 9, "2026-06-30T13:00:00+00:00"),
        claudeLimit("weekly_scoped", 4, "2026-06-30T13:00:00+00:00", "Fable"),
        claudeLimit("weekly_scoped", 5, "2026-06-30T13:00:00+00:00", "Sonnet only")
      ),
      now: () => new Date("2026-06-29T11:30:00.000Z")
    }).getStats();

    assert.deepEqual(
      stats.secondaryLimitWindows.map((row) => [row.limitId, row.modelType, row.maxUsedPercent, row.totals.inputTokens]),
      [
        ["weekly_all", undefined, 9, 120],
        ["weekly_scoped:Fable", "Fable", 4, 60],
        ["weekly_scoped:Sonnet only", "Sonnet only", 5, 40]
      ]
    );
  });
});

test("ClaudeUsageProvider skips live windows and the user hash without a Claude account", async () => {
  await withTempRoot(async (root) => {
    await writeClaudeSession(root, "sample-project/no-account.jsonl", [
      claudeSessionStart(),
      claudeAssistantEvent({
        timestamp: "2026-06-25T08:00:00.000Z",
        requestId: "req-no-account",
        messageId: "msg-no-account",
        model: "claude-sonnet-5",
        inputTokens: 100,
        outputTokens: 10
      })
    ]);
    let usageReads = 0;

    const stats = await new ClaudeUsageProvider({
      root,
      readUsageCommandOutput: async () => {
        usageReads += 1;
        return "";
      },
      now: () => new Date("2026-06-25T10:00:00.000Z")
    }).getStats();

    assert.equal(stats.summary.tokenEvents, 1);
    assert.equal(usageReads, 0);
    assert.deepEqual(stats.primaryLimitWindows, []);
    assert.deepEqual(stats.secondaryLimitWindows, []);
    assert.equal(stats.analytics.userIdHash, null);
  });
});

test("ClaudeUsageProvider asks the claude binary on PATH for usage with the get_usage control request", async () => {
  await withTempRoot(async (root) => {
    await writeClaudeAccount(root);
    const binDir = path.join(root, "bin");
    const usageResponse = await claudeUsageOutput(claudeLimit("session", 7.5, "2026-06-25T12:30:00+00:00"))();
    await writeExecutable(
      path.join(binDir, "claude"),
      [
        "#!/bin/sh",
        `printf '%s' "$*" > "${binDir}/args.txt"`,
        `cat > "${binDir}/stdin.txt"`,
        `printf '%s\\n' '${usageResponse}'`
      ].join("\n")
    );
    const originalPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${originalPath}`;
    let stats;
    try {
      stats = await new ClaudeUsageProvider({ root, now: () => new Date("2026-06-25T10:00:00.000Z") }).getStats();
    } finally {
      process.env.PATH = originalPath;
    }

    assert.equal(
      await fs.readFile(path.join(binDir, "args.txt"), "utf8"),
      "-p --input-format stream-json --output-format stream-json --verbose --no-session-persistence"
    );
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(binDir, "stdin.txt"), "utf8")), {
      type: "control_request",
      request_id: "letmecode-usage",
      request: { subtype: "get_usage", skip_behaviors: true }
    });
    assert.equal(stats.primaryLimitWindows[0].maxUsedPercent, 7.5);
  });
});

test("ClaudeUsageProvider finds Linux Claude sessions under ~/.config/claude/projects", async () => {
  await withTempRoot(async (root) => {
    const sessionsRoot = path.join(root, ".config", "claude", "projects");
    await writeClaudeSessionAt(sessionsRoot, "ubuntu-vscode/session.jsonl", [
      claudeAssistantEvent({
        timestamp: "2026-06-25T08:00:00.000Z",
        requestId: "req-ubuntu-vscode",
        messageId: "msg-ubuntu-vscode",
        entrypoint: "claude-vscode",
        model: "claude-opus-4-8",
        inputTokens: 120,
        outputTokens: 12
      })
    ]);

    const stats = await new ClaudeUsageProvider({ root }).getStats();

    assert.equal(stats.summary.filesScanned, 1);
    assert.equal(stats.summary.tokenEvents, 1);
    assert.equal(stats.summary.totals.inputTokens, 120);
    assert.equal(stats.summary.totals.outputTokens, 12);
    assert.equal(stats.summary.rootLabel, "~/.config/claude/projects");
    assert.equal(stats.summary.rootPath, sessionsRoot);
  });
});

test("ClaudeUsageProvider traces Linux Claude limits from shared Claude transcripts", async () => {
  await withTempRoot(async (root) => {
    const sessionsRoot = path.join(root, ".config", "claude", "projects");
    await writeClaudeAccount(root);
    await writeClaudeSessionAt(sessionsRoot, "ubuntu-cli/session.jsonl", [
      claudeSessionStart(),
      claudeAssistantEvent({
        timestamp: "2026-06-25T18:00:00.000Z",
        requestId: "req-linux-vscode-only",
        messageId: "msg-linux-vscode-only",
        entrypoint: "claude-vscode",
        model: "claude-sonnet-4-6",
        inputTokens: 120,
        outputTokens: 12
      })
    ]);

    const logs = [];
    const traceLogger = {
      log(message) {
        logs.push(message);
      }
    };
    const stats = await new ClaudeUsageProvider({
      root,
      readUsageCommandOutput: claudeUsageOutput(
        claudeLimit("session", 44, "2026-06-25T20:00:00+00:00"),
        claudeLimit("weekly_all", 6, "2026-07-02T15:00:00+00:00")
      ),
      now: () => new Date("2026-06-25T19:15:00.000Z")
    }).getStats({ traceLogger });

    assert.equal(stats.summary.filesScanned, 1);
    assert.equal(stats.summary.tokenEvents, 1);
    assert.equal(stats.primaryLimitWindows.length, 1);
    assert.equal(stats.primaryLimitWindows[0].eventCount, 1);
    assert.equal(stats.primaryLimitWindows[0].totals.inputTokens, 120);

    const combinedLogs = logs.join("\n");
    assert.equal(combinedLogs.includes(`[Claude] Session root candidate ~/.config/claude/projects -> ${sessionsRoot} (exists).`), true);
    assert.equal(combinedLogs.includes(`[Claude] Session file ${path.join(sessionsRoot, "ubuntu-cli", "session.jsonl")}: lines=3 malformed=0 assistantUsageEvents=1 entrypoints=claude-vscode:1`), true);
    assert.equal(combinedLogs.includes("[Claude] Plan team|default_claude_max_5x usage limits: "), true);
    assert.equal(combinedLogs.includes("[Claude] Live window session: 0% -> 44% pairedFrom=2026-06-25T15:00:00Z events=1"), true);
  });
});

test("ClaudeUsageProvider accepts a root that already points at a raw Claude projects dump", async () => {
  await withTempRoot(async (root) => {
    const projectsRoot = path.join(root, "projects");
    await writeClaudeSessionAt(projectsRoot, "-home-vsemeniuk-Desktop-tugabet-e2e/session.jsonl", [
      claudeAssistantEvent({
        timestamp: "2026-06-25T08:00:00.000Z",
        requestId: "req-dump-vscode",
        messageId: "msg-dump-vscode",
        entrypoint: "cli",
        model: "claude-sonnet-4-6",
        inputTokens: 90,
        outputTokens: 9
      })
    ]);

    const stats = await new ClaudeUsageProvider({ root: projectsRoot }).getStats();

    assert.equal(stats.summary.filesScanned, 1);
    assert.equal(stats.summary.tokenEvents, 1);
    assert.equal(stats.summary.totals.inputTokens, 90);
    assert.equal(stats.summary.totals.outputTokens, 9);
    assert.equal(stats.summary.rootLabel, "projects");
    assert.equal(stats.summary.rootPath, projectsRoot);
  });
});

test("ClaudeUsageProvider aggregates generic cli Linux sessions regardless of IDE hints", async () => {
  await withTempRoot(async (root) => {
    await writeClaudeAccount(root);
    await writeClaudeSession(root, "sample-project/linux-cli-terminal.jsonl", [
      claudeSessionStart(),
      claudeAssistantEvent({
        timestamp: "2026-06-25T08:00:00.000Z",
        requestId: "req-linux-cli-terminal",
        messageId: "msg-linux-cli-terminal",
        entrypoint: "cli",
        model: "claude-sonnet-4-6",
        inputTokens: 70,
        outputTokens: 7
      })
    ]);
    await writeClaudeSession(root, "sample-project/linux-cli-vscode.jsonl", [
      claudeCredentialOrg(claudeAccount.organizationUuid),
      claudeOpenedFileInIdeAttachment({
        timestamp: "2026-06-25T08:59:00.000Z",
        sessionId: "claude-session-1"
      }),
      claudeIdeToolsAttachment({
        timestamp: "2026-06-25T08:59:30.000Z",
        sessionId: "claude-session-1"
      }),
      claudeAssistantEvent({
        timestamp: "2026-06-25T09:00:00.000Z",
        requestId: "req-linux-cli-vscode-main",
        messageId: "msg-linux-cli-vscode-main",
        entrypoint: "cli",
        model: "claude-opus-4-8",
        inputTokens: 120,
        outputTokens: 12
      })
    ]);
    await writeClaudeSession(root, "sample-project/linux-cli-vscode/subagents/agent-1.jsonl", [
      claudeCredentialOrg(claudeAccount.organizationUuid),
      claudeAssistantEvent({
        timestamp: "2026-06-25T09:10:00.000Z",
        requestId: "req-linux-cli-vscode-subagent",
        messageId: "msg-linux-cli-vscode-subagent",
        entrypoint: "cli",
        model: "claude-haiku-4-5-20251001",
        inputTokens: 30,
        outputTokens: 3
      })
    ]);

    const stats = await new ClaudeUsageProvider({
      root,
      readUsageCommandOutput: claudeUsageOutput(claudeLimit("session", 26, "2026-06-25T12:00:00+00:00")),
      now: () => new Date("2026-06-25T10:00:00.000Z")
    }).getStats();
    assert.equal(stats.summary.tokenEvents, 3);
    assert.equal(stats.summary.totals.inputTokens, 220);
    assert.equal(stats.summary.totals.outputTokens, 22);
    assert.equal(stats.primaryLimitWindows.length, 1);
    assert.equal(stats.primaryLimitWindows[0].totals.inputTokens, 220);
    assert.equal(stats.primaryLimitWindows[0].totals.outputTokens, 22);
  });
});

test("ClaudeUsageProvider silently ignores legacy incomplete usage events", async () => {
  await withTempRoot(async (root) => {
    const legacyEvent = JSON.parse(claudeAssistantEvent({
      timestamp: "2026-06-18T20:00:01.000Z",
      requestId: "req-legacy",
      messageId: "msg-legacy",
      model: "claude-opus-5",
      inputTokens: 40,
      outputTokens: 5
    }));
    delete legacyEvent.version;
    delete legacyEvent.message.usage.speed;

    await writeClaudeSession(root, "sample-project/legacy.jsonl", [
      JSON.stringify(legacyEvent)
    ]);

    const stats = await new ClaudeUsageProvider({ root }).getStats();
    assert.equal(stats.summary.tokenEvents, 0);
    assert.equal(stats.summary.totals.totalTokens, 0);
    assert.deepEqual(stats.modelUsage, []);
    assert.equal(stats.warnings.some((warning) => warning.includes("legacy")), false);
  });
});

test("ClaudeUsageProvider suppresses missing-rate warnings for internal synthetic model rows", async () => {
  await withTempRoot(async (root) => {
    await writeClaudeSession(root, "sample-project/synthetic.jsonl", [
      claudeAssistantEvent({
        timestamp: "2026-06-18T20:00:01.000Z",
        requestId: "req-synthetic",
        messageId: "msg-synthetic",
        model: "<synthetic>",
        inputTokens: 40,
        cacheReadInputTokens: 10,
        outputTokens: 5
      })
    ]);

    const stats = await new ClaudeUsageProvider({ root }).getStats();
    const syntheticTotals = stats.modelUsage.find((row) => row.modelId === "<synthetic>")?.totals;

    assert.equal(syntheticTotals?.estimatedCredits, 0);
    assert.equal(stats.warnings.some((warning) => warning.includes("<synthetic>")), false);
  });
});

test("buildAnonymousUsageReports derives used percents for saturated and live windows", async () => {
  const reports = await buildAnonymousUsageReports([
    {
      providerId: "codex",
      providerLabel: "Codex",
      summary: {
        filesScanned: 1,
        linesRead: 1,
        tokenEvents: 1,
        totals: {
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
        },
        distinctModels: [],
        distinctPlanTypes: [],
        rootLabel: "~/.codex/sessions",
        rootPath: "/tmp/.codex/sessions"
      },
      modelUsage: [],
      dayUsage: [],
      primaryLimitWindows: [
        {
          scope: "primary",
          planType: "team",
          limitId: "codex",
          windowMinutes: 300,
          startTimeUtcIso: "2026-06-25T07:30:00Z",
          endTimeUtcIso: "2026-06-25T12:30:00Z",
          firstSeenUtcIso: "2026-06-25T07:35:00Z",
          lastSeenUtcIso: "2026-06-25T12:25:00Z",
          minUsedPercent: 3.123456,
          maxUsedPercent: 100,
          totals: {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadInputTokens: 0,
            cacheWriteInputTokens: 0,
            cacheWrite5mInputTokens: 0,
            cacheWrite1hInputTokens: 0,
            reasoningOutputTokens: 0,
            totalTokens: 0,
            estimatedCredits: 250,
            eventCount: 1
          },
          modelUsage: [
            {
              modelId: "gpt-5.5",
              serviceTier: "priority",
              priceMultiplier: 2.5,
              totals: {
                inputTokens: 0,
                outputTokens: 0,
                cacheReadInputTokens: 0,
                cacheWriteInputTokens: 0,
                cacheWrite5mInputTokens: 0,
                cacheWrite1hInputTokens: 0,
                reasoningOutputTokens: 0,
                totalTokens: 0,
                estimatedCredits: 150,
                eventCount: 1
              }
            },
            {
              modelId: "gpt-5.4-mini",
              serviceTier: "default",
              priceMultiplier: 1,
              totals: {
                inputTokens: 0,
                outputTokens: 0,
                cacheReadInputTokens: 0,
                cacheWriteInputTokens: 0,
                cacheWrite5mInputTokens: 0,
                cacheWrite1hInputTokens: 0,
                reasoningOutputTokens: 0,
                totalTokens: 0,
                estimatedCredits: 100,
                eventCount: 0
              }
            }
          ],
          eventCount: 1
        }
      ],
      secondaryLimitWindows: [],
      warnings: [],
      analytics: {
        agentName: "Codex",
        userIdHash: "codex-user"
      }
    },
    {
      providerId: "claude",
      providerLabel: "Claude",
      summary: {
        filesScanned: 1,
        linesRead: 1,
        tokenEvents: 1,
        totals: {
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
        },
        distinctModels: [],
        distinctPlanTypes: [],
        rootLabel: "~/.claude/projects",
        rootPath: "/tmp/.claude/projects"
      },
      modelUsage: [],
      dayUsage: [],
      primaryLimitWindows: [
        {
          scope: "primary",
          planType: "team",
          limitId: "current-session",
          windowMinutes: 300,
          startTimeUtcIso: "2026-06-25T07:30:00Z",
          endTimeUtcIso: "2026-06-25T12:30:00Z",
          firstSeenUtcIso: "2026-06-25T07:30:00Z",
          lastSeenUtcIso: "2026-06-25T10:00:00Z",
          minUsedPercent: 20.25,
          maxUsedPercent: 20.25,
          totals: {
            inputTokens: 11,
            outputTokens: 22,
            cacheReadInputTokens: 33,
            cacheWriteInputTokens: 99,
            cacheWrite5mInputTokens: 44,
            cacheWrite1hInputTokens: 55,
            reasoningOutputTokens: 0,
            totalTokens: 0,
            estimatedCredits: 50,
            eventCount: 1
          },
          modelUsage: [
            {
              modelId: "claude-sonnet-4-6",
              serviceTier: "standard",
              priceMultiplier: 1,
              totals: {
                inputTokens: 11,
                outputTokens: 22,
                cacheReadInputTokens: 33,
                cacheWriteInputTokens: 99,
                cacheWrite5mInputTokens: 44,
                cacheWrite1hInputTokens: 55,
                reasoningOutputTokens: 0,
                totalTokens: 0,
                estimatedCredits: 50,
                eventCount: 1
              }
            }
          ],
          eventCount: 1
        }
      ],
      secondaryLimitWindows: [],
      warnings: [],
      analytics: {
        agentName: "Claude",
        userIdHash: "claude-user"
      }
    }
  ]);

  assert.equal(reports.length, 2);
  assert.deepEqual(
    reports.map((report) => ({
      agent: report.agent,
      model_type: report.model_type,
      used_percents: report.used_percents,
      used_exhausted: report.used_exhausted,
      value_dollars: report.value_dollars,
      usage_raw: report.usage_raw
    })),
    [
      {
        agent: "Codex",
        model_type: "codex",
        used_percents: 96.876544,
        used_exhausted: true,
        value_dollars: 2.5,
        usage_raw: {
          "gpt-5.5": {
            priority: {
              price_multiplier: 2.5,
              output: 0,
              input_non_cache: 0,
              input_cache_read: 0,
              input_cache_w5m: 0,
              input_cache_w1h: 0
            }
          },
          "gpt-5.4-mini": {
            default: {
              price_multiplier: 1,
              output: 0,
              input_non_cache: 0,
              input_cache_read: 0,
              input_cache_w5m: 0,
              input_cache_w1h: 0
            }
          }
        }
      },
      {
        agent: "Claude",
        model_type: "all",
        used_percents: 20.25,
        used_exhausted: false,
        value_dollars: 0.5,
        usage_raw: {
          "claude-sonnet-4-6": {
            standard: {
              price_multiplier: 1,
              output: 22,
              input_non_cache: 11,
              input_cache_read: 33,
              input_cache_w5m: 44,
              input_cache_w1h: 55
            }
          }
        }
      }
    ]
  );
  assert.equal("input_cache_w5m" in reports[0].usage_raw["gpt-5.5"].priority, true);
  assert.equal("input_cache_w1h" in reports[0].usage_raw["gpt-5.5"].priority, true);
  assert.equal(reports[0].letmecode_version.length > 0, true);
});

test("buildAnonymousUsagePayload wraps reports in a data array", async () => {
  const payload = await buildAnonymousUsagePayload([
    {
      providerId: "codex",
      providerLabel: "Codex",
      summary: {
        filesScanned: 1,
        linesRead: 1,
        tokenEvents: 1,
        totals: {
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
        },
        distinctModels: [],
        distinctPlanTypes: [],
        rootLabel: "~/.codex/sessions",
        rootPath: "/tmp/.codex/sessions"
      },
      modelUsage: [],
      dayUsage: [],
      primaryLimitWindows: [
        {
          scope: "primary",
          planType: "team",
          limitId: "codex",
          windowMinutes: 300,
          startTimeUtcIso: "2026-06-25T07:30:00Z",
          endTimeUtcIso: "2026-06-25T12:30:00Z",
          firstSeenUtcIso: "2026-06-25T07:35:00Z",
          lastSeenUtcIso: "2026-06-25T12:25:00Z",
          minUsedPercent: 3,
          maxUsedPercent: 100,
          totals: {
            inputTokens: 12,
            outputTokens: 34,
            cacheReadInputTokens: 56,
            cacheWriteInputTokens: 0,
            cacheWrite5mInputTokens: 0,
            cacheWrite1hInputTokens: 0,
            reasoningOutputTokens: 0,
            totalTokens: 0,
            estimatedCredits: 250,
            eventCount: 1
          },
          modelUsage: [
            {
              modelId: "gpt-5.5",
              serviceTier: "default",
              priceMultiplier: 1,
              totals: {
                inputTokens: 12,
                outputTokens: 34,
                cacheReadInputTokens: 56,
                cacheWriteInputTokens: 0,
                cacheWrite5mInputTokens: 0,
                cacheWrite1hInputTokens: 0,
                reasoningOutputTokens: 0,
                totalTokens: 0,
                estimatedCredits: 250,
                eventCount: 1
              }
            }
          ],
          eventCount: 1
        }
      ],
      secondaryLimitWindows: [],
      warnings: [],
      analytics: {
        agentName: "Codex",
        userIdHash: "codex-user"
      }
    }
  ]);

  assert.deepEqual(Object.keys(payload), ["data"]);
  assert.equal(Array.isArray(payload.data), true);
  assert.equal(payload.data.length, 1);
  assert.equal(payload.data[0].agent, "Codex");
  assert.equal(payload.data[0].model_type, "codex");
  assert.equal("modelType" in payload.data[0], false);
  assert.deepEqual(payload.data[0].usage_raw, {
    "gpt-5.5": {
      default: {
        price_multiplier: 1,
        output: 34,
        input_non_cache: 12,
        input_cache_read: 56,
        input_cache_w5m: 0,
        input_cache_w1h: 0
      }
    }
  });
  assert.equal("input_cache_w5m" in payload.data[0].usage_raw["gpt-5.5"].default, true);
  assert.equal("input_cache_w1h" in payload.data[0].usage_raw["gpt-5.5"].default, true);
});

test("buildAnonymousUsagePayload reports paired windows above zero and cumulative windows above three percent", async () => {
  const totals = (overrides = {}) => ({
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    cacheWrite5mInputTokens: 0,
    cacheWrite1hInputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
    estimatedCredits: 0,
    eventCount: 0,
    ...overrides
  });
  const week = (measuredUsedPercent, pairedUsageStartUtcIso) => ({
    scope: "secondary",
    planType: "pro|default_claude_ai",
    limitId: "weekly_all",
    windowMinutes: 10080,
    startTimeUtcIso: "2026-06-23T13:00:00Z",
    endTimeUtcIso: "2026-06-30T13:00:00Z",
    firstSeenUtcIso: pairedUsageStartUtcIso ?? "2026-06-23T13:00:00Z",
    lastSeenUtcIso: "2026-06-25T19:00:00Z",
    minUsedPercent: 0,
    maxUsedPercent: 40,
    measuredUsedPercent,
    pairedUsageStartUtcIso,
    totals: totals({ inputTokens: 40, estimatedCredits: 5, eventCount: 1 }),
    modelUsage: [],
    eventCount: 1
  });

  const reports = await buildAnonymousUsageReports([
    {
      providerId: "claude",
      providerLabel: "Claude",
      summary: {
        filesScanned: 1,
        linesRead: 1,
        tokenEvents: 1,
        totals: totals(),
        distinctModels: [],
        distinctPlanTypes: [],
        rootLabel: "~/.claude/projects",
        rootPath: "/tmp/.claude/projects"
      },
      modelUsage: [],
      dayUsage: [],
      primaryLimitWindows: [],
      secondaryLimitWindows: [
        week(2, "2026-06-25T18:00:00Z"),
        week(null, "2026-06-25T18:10:00Z"),
        week(2, undefined),
        week(40, undefined)
      ],
      warnings: [],
      analytics: { agentName: "Claude", userIdHash: "hash" }
    }
  ]);

  assert.deepEqual(
    reports.map((report) => [report.used_percents, report.paired_from_utc_iso]),
    [
      [2, "2026-06-25T18:00:00Z"],
      [40, undefined]
    ]
  );
});

test("buildAnonymousUsagePayload skips windows at or below three percent usage", async () => {
  const totals = (overrides = {}) => ({
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    cacheWrite5mInputTokens: 0,
    cacheWrite1hInputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
    estimatedCredits: 0,
    eventCount: 0,
    ...overrides
  });
  const window = (limitId, minUsedPercent, maxUsedPercent) => ({
    scope: "primary",
    planType: "team",
    limitId,
    windowMinutes: 300,
    startTimeUtcIso: "2026-06-25T07:30:00Z",
    endTimeUtcIso: "2026-06-25T12:30:00Z",
    firstSeenUtcIso: "2026-06-25T07:35:00Z",
    lastSeenUtcIso: "2026-06-25T12:25:00Z",
    minUsedPercent,
    maxUsedPercent,
    totals: totals({ estimatedCredits: 25, eventCount: 1 }),
    modelUsage: [
      {
        modelId: "gpt-5.5",
        totals: totals({ inputTokens: 10, outputTokens: 5, estimatedCredits: 25, eventCount: 1 })
      }
    ],
    eventCount: 1
  });
  const unavailableWindow = window("unavailable-cost-window", 0, 10);
  unavailableWindow.measuredUsedPercent = 10;
  unavailableWindow.totals.estimatedCreditsStatus = "unavailable";

  const payload = await buildAnonymousUsagePayload([
    {
      providerId: "codex",
      providerLabel: "Codex",
      summary: {
        filesScanned: 1,
        linesRead: 1,
        tokenEvents: 1,
        totals: totals(),
        distinctModels: [],
        distinctPlanTypes: [],
        rootLabel: "~/.codex/sessions",
        rootPath: "/tmp/.codex/sessions"
      },
      modelUsage: [],
      dayUsage: [],
      primaryLimitWindows: [
        window("zero-usage", 0, 0),
        window("tiny-live-window", 99.5, 100),
        window("at-threshold-window", 97, 100),
        unavailableWindow,
        window("reportable-window", 96, 100)
      ],
      secondaryLimitWindows: [],
      warnings: [],
      analytics: {
        agentName: "Codex",
        userIdHash: "codex-user"
      }
    }
  ]);

  assert.equal(payload.data.length, 1);
  assert.equal(payload.data[0].model_type, "reportable-window");
  assert.equal(payload.data[0].used_percents, 4);
});

test("buildAnonymousUsagePayload reports Antigravity data", async () => {
  const totals = (overrides = {}) => ({
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    cacheWrite5mInputTokens: 0,
    cacheWrite1hInputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
    estimatedCredits: 0,
    eventCount: 0,
    ...overrides
  });
  const window = (limitId, scope) => ({
    scope,
    planType: "pro",
    limitId,
    windowMinutes: scope === "primary" ? 300 : 10080,
    startTimeUtcIso: "2026-06-25T07:30:00Z",
    endTimeUtcIso: "2026-06-25T12:30:00Z",
    firstSeenUtcIso: "2026-06-25T07:35:00Z",
    lastSeenUtcIso: "2026-06-25T12:25:00Z",
    minUsedPercent: 0,
    maxUsedPercent: 10,
    totals: totals({ estimatedCredits: 100, eventCount: 1 }),
    modelUsage: [
      {
        modelId: limitId.startsWith("3p") ? "claude-sonnet-4-6" : "gemini-3.5-flash",
        totals: totals({ estimatedCredits: 100, eventCount: 1 })
      }
    ],
    eventCount: 1
  });

  const payload = await buildAnonymousUsagePayload([
    {
      providerId: "antigravity",
      providerLabel: "Antigravity",
      summary: {
        filesScanned: 1,
        linesRead: 1,
        tokenEvents: 1,
        totals: totals(),
        distinctModels: [],
        distinctPlanTypes: ["pro"],
        rootLabel: "Antigravity local trajectories",
        rootPath: "/tmp/antigravity"
      },
      modelUsage: [],
      dayUsage: [],
      primaryLimitWindows: [window("gemini-5h", "primary")],
      secondaryLimitWindows: [window("3p-weekly", "secondary")],
      warnings: [],
      analytics: {
        agentName: "Antigravity",
        userIdHash: "antigravity-user"
      }
    }
  ]);

  assert.equal(payload.data.length, 2);
  const byModelType = new Map(payload.data.map((report) => [report.model_type, report]));
  const gemini = byModelType.get("gemini");
  const thirdParty = byModelType.get("third-party");

  assert.ok(gemini, "expected a gemini Antigravity report");
  assert.ok(thirdParty, "expected a third-party Antigravity report");
  assert.equal(gemini.agent, "Antigravity");
  assert.equal(gemini.userid_hash, "antigravity-user");
  assert.equal(gemini.plan_id, "pro");
  assert.equal(gemini.used_percents, 10);
  assert.equal(gemini.value_dollars, 1);
  assert.equal(gemini.window_duration_seconds, 18000);
  assert.equal(thirdParty.window_duration_seconds, 604800);
});

test("buildAnonymousUsageReports prefers explicit limit-window model types", async () => {
  const reports = await buildAnonymousUsageReports([
    {
      providerId: "claude",
      providerLabel: "Claude",
      summary: {
        filesScanned: 1,
        linesRead: 1,
        tokenEvents: 1,
        totals: {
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
        },
        distinctModels: [],
        distinctPlanTypes: ["team_premium"],
        rootLabel: "~/.claude/projects",
        rootPath: "/tmp/.claude/projects"
      },
      modelUsage: [],
      dayUsage: [],
      primaryLimitWindows: [],
      secondaryLimitWindows: [
        {
          scope: "secondary",
          planType: "team_premium",
          limitId: "current-week-sonnet-only",
          modelType: "sonnet only",
          windowMinutes: 10080,
          startTimeUtcIso: "2026-06-19T12:00:00Z",
          endTimeUtcIso: "2026-06-26T12:00:00Z",
          firstSeenUtcIso: "2026-06-20T10:00:00Z",
          lastSeenUtcIso: "2026-06-25T08:00:00Z",
          minUsedPercent: 0,
          maxUsedPercent: 4,
          totals: {
            inputTokens: 150,
            outputTokens: 15,
            cacheReadInputTokens: 0,
            cacheWriteInputTokens: 0,
            cacheWrite5mInputTokens: 0,
            cacheWrite1hInputTokens: 0,
            reasoningOutputTokens: 0,
            totalTokens: 0,
            estimatedCredits: 75,
            eventCount: 2
          },
          modelUsage: [
            {
              modelId: "claude-sonnet-4-6",
              totals: {
                inputTokens: 150,
                outputTokens: 15,
                cacheReadInputTokens: 0,
                cacheWriteInputTokens: 0,
                cacheWrite5mInputTokens: 0,
                cacheWrite1hInputTokens: 0,
                reasoningOutputTokens: 0,
                totalTokens: 0,
                estimatedCredits: 75,
                eventCount: 2
              }
            }
          ],
          eventCount: 2
        }
      ],
      warnings: [],
      analytics: {
        agentName: "Claude",
        userIdHash: "claude-user"
      }
    }
  ]);

  assert.equal(reports.length, 1);
  assert.equal(reports[0].plan_id, "team_premium");
  assert.equal(reports[0].model_type, "sonnet-only");
  assert.equal(reports[0].limit_class, "Sonnet");
});

test("buildAnonymousUsageReports names each limit class in one shared vocabulary", async () => {
  const emptyTotals = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    cacheWrite5mInputTokens: 0,
    cacheWrite1hInputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
    estimatedCredits: 10,
    eventCount: 1
  };
  const statsFor = (providerId, window) => ({
    providerId,
    providerLabel: providerId,
    summary: {
      filesScanned: 1,
      linesRead: 1,
      tokenEvents: 1,
      totals: { ...emptyTotals },
      distinctModels: [],
      distinctPlanTypes: ["plan"],
      rootLabel: "root",
      rootPath: "/tmp/root"
    },
    modelUsage: [],
    dayUsage: [],
    primaryLimitWindows: [],
    secondaryLimitWindows: [
      {
        scope: "secondary",
        planType: "plan",
        windowMinutes: 10080,
        startTimeUtcIso: "2026-09-08T12:00:00Z",
        endTimeUtcIso: "2026-09-15T12:00:00Z",
        firstSeenUtcIso: "2026-09-09T10:00:00Z",
        lastSeenUtcIso: "2026-09-14T08:00:00Z",
        minUsedPercent: 0,
        maxUsedPercent: 20,
        totals: { ...emptyTotals },
        modelUsage: [],
        eventCount: 1,
        ...window
      }
    ],
    warnings: [],
    analytics: { agentName: providerId, userIdHash: "user" }
  });

  const classOf = async (providerId, window) =>
    (await buildAnonymousUsageReports([statsFor(providerId, window)]))[0].limit_class;

  // A window with no carved-out family meters everything the plan offers.
  assert.equal(await classOf("claude", { limitId: "current-week" }), "All");
  assert.equal(
    await classOf("claude", { limitId: "current-week-fable-only", modelType: "fable only" }),
    "Fable"
  );
  // Antigravity words the same split as Gemini vs third-party models.
  assert.equal(await classOf("antigravity", { limitId: "gemini-weekly" }), "Main");
  assert.equal(await classOf("antigravity", { limitId: "3p-weekly" }), "Other");
  // Codex meters every model against one allowance, whatever it calls the limit.
  assert.equal(await classOf("codex", { limitId: "secondary", modelType: "gpt-5.2-codex" }), "All");
  // Copilot quota labels already name their bucket, acronyms included.
  assert.equal(await classOf("copilot", { limitId: "ai-credits", modelType: "AI Credits" }), "AI Credits");
});

test("ClaudeUsageProvider keeps the baseline until the report is posted", async () => {
  await withTempRoot(async (root) => {
    await writeClaudeAccount(root);
    const resetsAt = "2026-12-08T23:00:00+00:00";
    const event = (minute, inputTokens) =>
      claudeAssistantEvent({
        timestamp: `2026-12-04T10:${minute}:00.000Z`,
        requestId: `req-${minute}`,
        messageId: `msg-${minute}`,
        model: "claude-sonnet-5",
        inputTokens,
        outputTokens: 0
      });
    const lines = [claudeSessionStart(), event("00", 1_000_000)];
    await writeClaudeSession(root, "sample-project/posted.jsonl", lines);
    await sampleClaudeWeek(root, 98.4, resetsAt, "2026-12-04T10:01:00.000Z");

    lines.push(event("05", 500_000));
    await writeClaudeSession(root, "sample-project/posted.jsonl", lines);
    const failed = await sampleClaudeWeek(root, 98.7, resetsAt, "2026-12-04T10:10:00.000Z", false);
    assert.equal(failed.secondaryLimitWindows[0].measuredUsedPercent, 0.3);

    lines.push(event("15", 250_000));
    await writeClaudeSession(root, "sample-project/posted.jsonl", lines);
    const posted = await sampleClaudeWeek(root, 99, resetsAt, "2026-12-04T10:20:00.000Z");
    const [week] = posted.secondaryLimitWindows;
    assert.equal(week.pairedUsageStartUtcIso, "2026-12-04T10:01:00Z");
    assert.equal(week.measuredUsedPercent, 0.6);
    assert.equal(week.totals.inputTokens, 750_000);
    assert.deepEqual(
      (await readClaudeLimitSamplesFile(root)).map(({ sampledAt, percent }) => [sampledAt, percent]),
      [["2026-12-04T10:20:00Z", 99]]
    );
  });
});

test("ClaudeUsageProvider counts every local root but only sessions proven to be the account's", async () => {
  await withTempRoot(async (root) => {
    const windowsHome = path.join(root, "windows-home");
    const otherAccount = { accountUuid: "account-1", organizationUuid: "org-2" };
    const event = (sessionId, id, inputTokens) =>
      claudeAssistantEvent({
        sessionId,
        timestamp: "2026-12-04T09:00:00.000Z",
        requestId: `req-${id}`,
        messageId: `msg-${id}`,
        model: "claude-sonnet-5",
        inputTokens,
        outputTokens: 0
      });
    await writeClaudeAccount(root);
    await writeClaudeSession(root, "wsl-project/wsl.jsonl", [claudeSessionStart("wsl"), event("wsl", "wsl", 100)]);
    await writeClaudeSession(windowsHome, "windows-project/same.jsonl", [claudeSessionStart("same"), event("same", "same", 200)]);
    await writeClaudeSession(windowsHome, "windows-project/other.jsonl", [
      claudeSessionStart("other", otherAccount),
      event("other", "other", 400)
    ]);
    await writeClaudeSession(windowsHome, "windows-project/switched.jsonl", [
      claudeSessionStart("switched"),
      event("switched", "switched-before", 10),
      claudeSessionStart("switched", otherAccount),
      event("switched", "switched-after", 20)
    ]);
    await writeClaudeSession(windowsHome, "windows-project/switched/subagents/agent-1.jsonl", [
      event("switched", "switched-subagent", 40)
    ]);
    await writeClaudeSession(windowsHome, "windows-project/unowned.jsonl", [event("unowned", "unowned", 80)]);

    const stats = await new ClaudeUsageProvider({
      root,
      readWindowsHome: async () => windowsHome,
      readUsageCommandOutput: claudeUsageOutput(claudeLimit("weekly_all", 5, "2026-12-08T23:00:00+00:00")),
      now: () => new Date("2026-12-04T10:00:00.000Z")
    }).getStats();

    assert.equal(stats.summary.totals.inputTokens, 850);
    assert.equal(
      stats.summary.rootPath,
      [path.join(root, ".claude", "projects"), path.join(windowsHome, ".claude", "projects")].join(", ")
    );
    assert.equal(stats.secondaryLimitWindows[0].totals.inputTokens, 310);
  });
});

test("ClaudeUsageProvider finds Claude Code outside PATH, newest build first", async () => {
  const layouts = [
    [".vscode-server", "extensions", "anthropic.claude-code-2.1.337-linux-x64", "resources", "native-binary"],
    [".config", "Claude", "claude-code", "2.1.334", "1e0f0968ccce"]
  ];
  for (const layout of layouts) {
    await withTempRoot(async (root) => {
      await writeClaudeAccount(root);
      const usageResponse = await claudeUsageOutput(claudeLimit("weekly_all", 7.5, "2026-12-08T23:00:00+00:00"))();
      await writeExecutable(
        path.join(root, ...layout, "claude"),
        ["#!/bin/sh", "/bin/cat > /dev/null", `printf '%s\\n' '${usageResponse}'`].join("\n")
      );
      const olderLayout = layout.map((part) => part.replace("2.1.33", "2.1.9"));
      await writeExecutable(path.join(root, ...olderLayout, "claude"), "#!/bin/sh\nexit 3\n");
      const originalPath = process.env.PATH;
      process.env.PATH = path.join(root, "empty-bin");
      let stats;
      try {
        stats = await new ClaudeUsageProvider({ root, now: () => new Date("2026-12-04T10:00:00.000Z") }).getStats();
      } finally {
        process.env.PATH = originalPath;
      }

      assert.equal(stats.secondaryLimitWindows[0].maxUsedPercent, 7.5);
    });
  }
});

test("ClaudeUsageProvider warns instead of staying silent when get_usage fails", async () => {
  await withTempRoot(async (root) => {
    await writeClaudeAccount(root);
    const originalPath = process.env.PATH;
    process.env.PATH = path.join(root, "empty-bin");
    let missing;
    try {
      missing = await new ClaudeUsageProvider({ root }).getStats();
    } finally {
      process.env.PATH = originalPath;
    }
    assert.match(missing.warnings.join("\n"), /Claude plan limits are unavailable: Claude Code was not found/);
    assert.equal(missing.limitsFailed, true);

    const rejected = await new ClaudeUsageProvider({
      root,
      readUsageCommandOutput: async () =>
        JSON.stringify({
          type: "control_response",
          response: { subtype: "error", request_id: "letmecode-usage", error: "Unsupported control request subtype: get_usage" }
        })
    }).getStats();
    assert.equal(
      rejected.warnings.includes(
        "Claude plan limits are unavailable: get_usage returned no rate limits (Unsupported control request subtype: get_usage)."
      ),
      true
    );
    assert.equal(rejected.limitsFailed, true);
    assert.equal(rejected.saveLimitBaselines, undefined);
  });
});

test("ClaudeUsageProvider attaches whitelisted get_usage numbers and the credits table to reports", async () => {
  await withTempRoot(async (root) => {
    await fs.writeFile(
      path.join(root, ".claude.json"),
      JSON.stringify({
        oauthAccount: claudeAccount,
        cachedGrowthBookFeatures: {
          tengu_amber_tally: {
            minPercent: 5,
            fiveHourCredits: { default_claude_max_20x: 200000 },
            creditsPerMillionTokens: { "claude-sonnet-5": 1283 }
          }
        }
      }),
      "utf8"
    );
    await writeClaudeSession(root, "sample-project/metadata.jsonl", [
      claudeSessionStart(),
      claudeAssistantEvent({
        timestamp: "2026-12-04T09:00:00.000Z",
        requestId: "req-metadata",
        messageId: "msg-metadata",
        model: "claude-sonnet-5",
        inputTokens: 1_000_000,
        outputTokens: 0
      })
    ]);
    const fable = claudeLimit("weekly_scoped", 98.8, "2026-12-08T23:00:00.450296+00:00", "Fable");
    const stats = await new ClaudeUsageProvider({
      root,
      readUsageCommandOutput: async () =>
        JSON.stringify({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: "letmecode-usage",
            response: {
              subscription_type: "max",
              rate_limits: {
                limits: [claudeLimit("weekly_all", 77.6, "2026-12-08T23:00:00.450135+00:00"), fable],
                seven_day_breakdown: {
                  as_of: "2026-12-04T22:06:44.485202+00:00",
                  window_started_at: "2026-12-01T23:00:00.450135+00:00",
                  rows: [{ key: "claude_code", display_name: "Claude Code", percent: 98, percent_of_limit: 77 }]
                },
                weekly_scoped_shares: [{ limit_index: 1, used_percent_of_weekly: 50, allowance_percent_of_weekly: 50 }]
              }
            }
          }
        }),
      now: () => new Date("2026-12-04T10:00:00.000Z")
    }).getStats();

    const [report] = await buildAnonymousUsageReports([stats]);
    assert.deepEqual(JSON.parse(JSON.stringify(report.metadata)), {
      limits: [
        { kind: "weekly_all", percent: 77.6, resets_at: "2026-12-08T23:00:00.450135+00:00" },
        { kind: "weekly_scoped", model: "Fable", percent: 98.8, resets_at: "2026-12-08T23:00:00.450296+00:00" }
      ],
      seven_day_breakdown: {
        as_of: "2026-12-04T22:06:44.485202+00:00",
        window_started_at: "2026-12-01T23:00:00.450135+00:00",
        rows: [{ key: "claude_code", percent: 98, percent_of_limit: 77 }]
      },
      weekly_scoped_shares: [{ limit_index: 1, used_percent_of_weekly: 50, allowance_percent_of_weekly: 50 }],
      credits: {
        five_hour_credits: { default_claude_max_20x: 200000 },
        credits_per_million_tokens: { "claude-sonnet-5": 1283 }
      }
    });
  });
});

const grokResetsAt = "2026-12-15T09:41:14Z";

function grokModelUsage(inputTokens, cachedReadTokens, outputTokens, modelCalls = 1) {
  return {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cacheCreationTokens: 0,
    reasoningTokens: outputTokens - 1,
    totalTokens: inputTokens + outputTokens,
    modelCalls
  };
}

function grokTurn(turnNumber, endedAt, usage) {
  return {
    turnNumber,
    endedAt,
    turnId: `turn-${endedAt}`,
    ...usage,
    turnCount: 1,
    primaryModelId: "grok-4.7",
    modelUsage: { "grok-4.7": usage }
  };
}

const grokStandardTurnModel = {
  modelId: "grok-4.7",
  parameters: [
    { id: "context", value: "256k" },
    { id: "reasoning_effort", value: "medium" },
    { id: "fast", value: "false" }
  ]
};

async function writeGrokSession(home, sessionId, turns, turnModel = grokStandardTurnModel) {
  const target = path.join(home, ".grok", "agent-host", "sessions", sessionId);
  await fs.mkdir(target, { recursive: true });
  await fs.writeFile(path.join(target, "meta.json"), JSON.stringify({ schemaVersion: 1, sessionId }), "utf8");
  const database = new DatabaseSync(path.join(target, "session.sqlite"));
  database.exec("PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
  if (turnModel) {
    database.prepare("INSERT INTO ItemTable VALUES (?, ?)").run("agentHost:turnModel", JSON.stringify(turnModel));
  }
  database.close();
  if (turns) {
    await fs.writeFile(path.join(target, "usage.json"), JSON.stringify({ sessionId, updatedAt: turns.at(-1).endedAt, turns }), "utf8");
  }
}

const grokUsageLimitError = "ActionRequiredError: You've hit your usage limit Get Cursor Pro for more Agent usage, unlimited Tab, and more.";

async function writeGrokTurnFailure(home, turnId, failedAt, error) {
  const daemonLogs = path.join(home, ".grok", "agent-host", "daemon-logs");
  const logs = path.join(home, ".grok", "logs");
  await fs.mkdir(daemonLogs, { recursive: true });
  await fs.mkdir(logs, { recursive: true });
  await fs.appendFile(
    path.join(daemonLogs, "daemon-86549-7ad4276b0dc0700f.log"),
    `error agent-host:turn: Agent host turn failed {"sessionId":"session","turnId":"${turnId}"} error=${error}\n    at classifyConnectError (xai-grok-agent-host.cjs:1:1)\n`
  );
  await fs.appendFile(
    path.join(logs, "unified.jsonl"),
    `${JSON.stringify({
      ts: failedAt,
      src: "grok-pager",
      pid: 86549,
      ver: "2.0.13",
      lvl: "error",
      sid: "session",
      msg: "agent-host live turn failed",
      ctx: { target: "xai_grok_pager::acp::agent_host::journal::turn_log", turn_id: turnId, prompt_id: 'Some("prompt")', outcome: "Failed" }
    })}\n`
  );
}

async function writeGrokAuth(home, userId) {
  await fs.mkdir(path.join(home, ".grok"), { recursive: true });
  await fs.writeFile(
    path.join(home, ".grok", "auth.json"),
    JSON.stringify({ [`cursor::${userId}`]: { key: "secret", auth_mode: "cursor", user_id: userId, email: null } }),
    "utf8"
  );
}

function grokUsageOutput(usedPercent, plan = {}) {
  return async () =>
    JSON.stringify({
      status: "ok",
      plan: "Free",
      period: null,
      usedPercent,
      resetsAt: grokResetsAt,
      payAsYouGo: { mode: "disabled" },
      partialFailure: null,
      ...plan
    });
}

const grokPremium = { plan: "Premium", period: "weekly", resetsAt: "2026-12-13T21:22:01Z", payAsYouGo: { mode: "unlimited", usedCents: 0 } };

function grokUserIdHash(userId) {
  return createHash("md5").update(`GrokBuild(Cursor)-${userId}`).digest("hex");
}

async function readGrokSamples(root) {
  return JSON.parse(await fs.readFile(path.join(root, ".letmecode", "grok-build-limit-samples.json"), "utf8"));
}

async function sampleGrokBuild(root, usedPercent, now, plan) {
  const stats = await new GrokBuildUsageProvider({
    root,
    readUsageCommandOutput: grokUsageOutput(usedPercent, plan),
    now: () => new Date(now)
  }).getStats();
  await stats.saveLimitBaselines(selectReportedWindows(stats));
  return stats;
}

test("GrokBuildUsageProvider counts usage.json turns from the WSL and Windows homes with uncached input by subtraction", async () => {
  await withTempRoot(async (root) => {
    const windowsHome = path.join(root, "windows-home");
    await writeGrokAuth(root, "user-1");
    await writeGrokSession(root, "run", [grokTurn(1, "2026-12-06T14:03:34.056992371+00:00", grokModelUsage(15_445, 6_784, 45))]);
    await writeGrokSession(root, "subagent-parent", [
      grokTurn(1, "2026-12-06T14:10:01.000000000+00:00", grokModelUsage(11_403, 3_840, 26)),
      grokTurn(1, "2026-12-06T14:10:02.100000000+00:00", grokModelUsage(51_711, 37_632, 210, 3))
    ]);
    await writeGrokSession(root, "subagent-child");
    await writeGrokSession(windowsHome, "windows-run", [
      grokTurn(1, "2026-12-05T10:00:00.000000000+00:00", grokModelUsage(20_000, 10_000, 100, 2))
    ]);

    const stats = await new GrokBuildUsageProvider({
      root,
      readWindowsHome: async () => windowsHome,
      readUsageCommandOutput: grokUsageOutput(12),
      now: () => new Date("2026-12-06T14:20:00.000Z")
    }).getStats();

    assert.equal(stats.summary.rootPath, [path.join(root, ".grok"), path.join(windowsHome, ".grok")].join(", "));
    assert.equal(stats.summary.filesScanned, 3);
    assert.equal(stats.summary.tokenEvents, 4);
    const { estimatedCredits, ...tokens } = stats.summary.totals;
    assert.deepEqual(tokens, {
      inputTokens: 40_303,
      outputTokens: 381,
      cacheReadInputTokens: 58_256,
      cacheWriteInputTokens: 0,
      cacheWrite5mInputTokens: 0,
      cacheWrite1hInputTokens: 0,
      reasoningOutputTokens: 377,
      totalTokens: 98_940,
      eventCount: 4
    });
    assert.ok(Math.abs(estimatedCredits - 11.202) < 0.0000001);
    assert.deepEqual(stats.summary.distinctPlanTypes, ["Free"]);
    assert.deepEqual(stats.dayUsage.map((day) => [day.dayKey, day.totals.eventCount]), [["2026-12-06", 3], ["2026-12-05", 1]]);
    assert.deepEqual(stats.warnings, []);
    assert.equal(stats.limitsFailed, false);
    assert.deepEqual(stats.analytics, {
      agentName: "GrokBuild(Cursor)",
      userIdHash: grokUserIdHash("user-1"),
      reportMetadata: { limits: [{ kind: "monthly", percent: 12, resets_at: "2026-12-15T09:41:00Z" }] }
    });
    assert.deepEqual(modelPricingRequests.find((request) => request.slugs.includes("grok-4-7")), {
      slugs: ["grok-4-7"],
      available_in: { main: ["grok_build"], other: [] }
    });

    const [window] = stats.primaryLimitWindows;
    assert.deepEqual(
      [window.planType, window.limitId, window.windowMinutes, window.startTimeUtcIso, window.endTimeUtcIso],
      ["Free", "monthly", 30 * 24 * 60, "2026-11-15T09:41:00Z", "2026-12-15T09:41:00Z"]
    );
    assert.deepEqual([window.minUsedPercent, window.maxUsedPercent, window.measuredUsedPercent, window.eventCount], [0, 12, 12, 4]);
    assert.equal(window.totals.inputTokens, 40_303);
  });
});

test("GrokBuildUsageProvider prices each model call of a turn below or above the long-context threshold", async () => {
  await withTempRoot(async (root) => {
    await writeGrokSession(root, "long", [
      grokTurn(1, "2026-12-06T14:00:00.000000000+00:00", grokModelUsage(450_000, 300_000, 3_000, 3)),
      grokTurn(2, "2026-12-06T14:05:00.000000000+00:00", grokModelUsage(250_000, 200_000, 1_000))
    ]);

    const stats = await new GrokBuildUsageProvider({
      root,
      readUsageCommandOutput: grokUsageOutput(20),
      now: () => new Date("2026-12-06T14:20:00.000Z")
    }).getStats();

    assert.ok(Math.abs(stats.summary.totals.estimatedCredits - (46.8 + 41.2)) < 0.0000001);
  });
});

test("GrokBuildUsageProvider pairs the next usage sample with the tokens since the reported one", async () => {
  await withTempRoot(async (root) => {
    await writeGrokAuth(root, "user-1");
    const turns = [grokTurn(1, "2026-12-06T14:03:00.000000000+00:00", grokModelUsage(15_000, 5_000, 100))];
    await writeGrokSession(root, "session", turns);
    await sampleGrokBuild(root, 12, "2026-12-06T14:05:00.000Z");

    turns.push(grokTurn(2, "2026-12-06T14:10:00.000000000+00:00", grokModelUsage(40_000, 30_000, 500, 2)));
    await writeGrokSession(root, "session", turns);
    const stats = await sampleGrokBuild(root, 15.5, "2026-12-06T14:15:00.000Z");

    const [window] = stats.primaryLimitWindows;
    assert.deepEqual([window.minUsedPercent, window.maxUsedPercent, window.measuredUsedPercent], [12, 15.5, 3.5]);
    assert.equal(window.pairedUsageStartUtcIso, "2026-12-06T14:05:00Z");
    assert.deepEqual([window.eventCount, window.totals.inputTokens, window.totals.cacheReadInputTokens], [1, 10_000, 30_000]);
    assert.deepEqual(await readGrokSamples(root), [
      { planId: "Free", limitId: "monthly", resetsAt: "2026-12-15T09:41:00Z", sampledAt: "2026-12-06T14:15:00Z", percent: 15.5 }
    ]);

    const [report] = await buildAnonymousUsageReports([stats]);
    assert.deepEqual(
      {
        agent: report.agent,
        model_type: report.model_type,
        limit_class: report.limit_class,
        plan_id: report.plan_id,
        userid_hash: report.userid_hash,
        window_duration_seconds: report.window_duration_seconds,
        paired_from_utc_iso: report.paired_from_utc_iso,
        used_percents: report.used_percents,
        usage_raw: report.usage_raw
      },
      {
        agent: "GrokBuild(Cursor)",
        model_type: "monthly",
        limit_class: "All",
        plan_id: "Free",
        userid_hash: grokUserIdHash("user-1"),
        window_duration_seconds: 30 * 24 * 60 * 60,
        paired_from_utc_iso: "2026-12-06T14:05:00Z",
        used_percents: 3.5,
        usage_raw: {
          "grok-4.7": {
            standard: {
              price_multiplier: 1,
              output: 500,
              input_non_cache: 10_000,
              input_cache_read: 30_000,
              input_cache_w5m: 0,
              input_cache_w1h: 0
            }
          }
        }
      }
    );
  });
});

test("GrokBuildUsageProvider does not run grok without Grok Build sessions", async () => {
  await withTempRoot(async (root) => {
    const stats = await new GrokBuildUsageProvider({
      root,
      readUsageCommandOutput: async () => assert.fail("grok usage must not run")
    }).getStats();

    assert.equal(stats.summary.tokenEvents, 0);
    assert.deepEqual(stats.primaryLimitWindows, []);
    assert.equal(stats.saveLimitBaselines, undefined);
    assert.deepEqual(stats.warnings, [`No Grok Build session files found under ${path.join(root, ".grok")}.`]);
  });
});

test("GrokBuildUsageProvider skips turns without modelUsage or endedAt, with incomplete usage or without model calls", async () => {
  await withTempRoot(async (root) => {
    await writeGrokSession(root, "session", [
      grokTurn(1, "2026-12-06T14:03:00.000000000+00:00", grokModelUsage(15_000, 5_000, 100)),
      { ...grokTurn(2, "2026-12-06T14:04:00.000000000+00:00", grokModelUsage(15_000, 5_000, 100)), modelUsage: undefined },
      { ...grokTurn(3, "2026-12-06T14:05:00.000000000+00:00", grokModelUsage(15_000, 5_000, 100)), usageIsIncomplete: true },
      { ...grokTurn(4, "2026-12-06T14:06:00.000000000+00:00", grokModelUsage(15_000, 5_000, 100)), endedAt: undefined },
      grokTurn(5, "2026-12-06T14:07:00.000000000+00:00", grokModelUsage(15_000, 5_000, 100, 0))
    ]);

    const stats = await new GrokBuildUsageProvider({ root, readUsageCommandOutput: grokUsageOutput(12) }).getStats();

    assert.equal(stats.summary.tokenEvents, 1);
    assert.equal(stats.summary.totals.inputTokens, 10_000);
    assert.ok(Math.abs(stats.summary.totals.estimatedCredits - 2.31) < 0.0000001);
    assert.deepEqual(stats.dayUsage.map((day) => [day.dayKey, day.totals.eventCount]), [["2026-12-06", 1]]);
  });
});

test("GrokBuildUsageProvider skips a usage.json caught mid-write with a warning", async () => {
  await withTempRoot(async (root) => {
    const sessionsRoot = path.join(root, ".grok", "agent-host", "sessions");
    const turns = [grokTurn(1, "2026-12-06T14:03:00.000000000+00:00", grokModelUsage(15_000, 5_000, 100))];
    await writeGrokSession(root, "done", turns);
    await writeGrokSession(root, "writing", turns);
    await fs.truncate(path.join(sessionsRoot, "writing", "usage.json"), 40);

    const stats = await new GrokBuildUsageProvider({ root, readUsageCommandOutput: grokUsageOutput(12) }).getStats();

    assert.deepEqual([stats.summary.filesScanned, stats.summary.tokenEvents, stats.summary.totals.inputTokens], [1, 1, 10_000]);
    assert.deepEqual(stats.warnings, [`Skipped 1 malformed Grok Build usage.json file(s) under ${sessionsRoot}.`]);
  });
});

test("letmecode --report exits 0 with Grok Build sessions but no local Grok sign-in", async () => {
  await withTempRoot(async (root) => {
    await writeGrokSession(root, "session", [
      { ...grokTurn(1, "2026-12-06T14:03:00.000000000+00:00", grokModelUsage(15_000, 5_000, 100)), usageIsIncomplete: true }
    ]);
    const { WSL_DISTRO_NAME, GH_TOKEN, GITHUB_TOKEN, ...env } = process.env;

    const result = spawnSync(process.execPath, [path.join(import.meta.dirname, "..", "..", "bin", "letmecode.js"), "--report", "--no-usage"], {
      env: { ...env, HOME: root },
      encoding: "utf8"
    });

    assert.equal(result.status, 0, result.stderr);
  });
});

test("GrokBuildUsageProvider reports no window for a plan period it does not know yet", async () => {
  await withTempRoot(async (root) => {
    await writeGrokAuth(root, "user-1");
    await writeGrokSession(root, "session", [grokTurn(1, "2026-12-06T14:03:00.000000000+00:00", grokModelUsage(15_000, 5_000, 100))]);

    const stats = await new GrokBuildUsageProvider({ root, readUsageCommandOutput: grokUsageOutput(12, { period: "daily" }) }).getStats();

    assert.deepEqual(stats.primaryLimitWindows, []);
    assert.equal(stats.limitsFailed, true);
    assert.deepEqual(stats.warnings, [
      'Grok Build plan limits are unavailable: unsupported grok usage status ok with period "daily".'
    ]);
  });
});

test("GrokBuildUsageProvider never pairs across the Free to Premium change and pairs weekly Premium samples after it", async () => {
  await withTempRoot(async (root) => {
    await writeGrokAuth(root, "user-1");
    const turns = [grokTurn(1, "2026-12-06T19:40:12.000000000+00:00", grokModelUsage(15_000, 5_000, 100))];
    await writeGrokSession(root, "session", turns);
    await sampleGrokBuild(root, 55, "2026-12-06T19:42:45.000Z");

    turns.push(grokTurn(2, "2026-12-06T21:25:00.000000000+00:00", grokModelUsage(15_000, 5_000, 100)));
    await writeGrokSession(root, "session", turns);
    const upgraded = await sampleGrokBuild(root, 2, "2026-12-06T21:30:00.000Z", grokPremium);

    const [first] = upgraded.primaryLimitWindows;
    assert.deepEqual(
      [first.planType, first.limitId, first.windowMinutes, first.startTimeUtcIso, first.endTimeUtcIso],
      ["Premium", "weekly", 7 * 24 * 60, "2026-12-06T21:22:00Z", "2026-12-13T21:22:00Z"]
    );
    assert.deepEqual([first.minUsedPercent, first.maxUsedPercent, first.measuredUsedPercent, first.eventCount], [2, 2, null, 0]);
    assert.deepEqual(selectReportedWindows(upgraded), []);
    assert.deepEqual(await readGrokSamples(root), [
      { planId: "Premium", limitId: "weekly", resetsAt: "2026-12-13T21:22:00Z", sampledAt: "2026-12-06T21:30:00Z", percent: 2, payAsYouGoCents: 0 }
    ]);

    turns.push(grokTurn(3, "2026-12-06T22:00:00.000000000+00:00", grokModelUsage(40_000, 30_000, 500, 2)));
    await writeGrokSession(root, "session", turns);
    const paired = await sampleGrokBuild(root, 5, "2026-12-06T22:30:00.000Z", grokPremium);

    const [window] = paired.primaryLimitWindows;
    assert.deepEqual([window.pairedUsageStartUtcIso, window.measuredUsedPercent, window.eventCount], ["2026-12-06T21:30:00Z", 3, 1]);
    const [report] = await buildAnonymousUsageReports([paired]);
    assert.deepEqual(
      [report.plan_id, report.model_type, report.window_duration_seconds, report.window_start_utc_iso, report.used_percents, report.used_exhausted],
      ["Premium", "weekly", 7 * 24 * 60 * 60, "2026-12-06T21:22:00Z", 3, false]
    );
  });
});

test("GrokBuildUsageProvider does not pair Premium samples across pay-as-you-go spend", async () => {
  await withTempRoot(async (root) => {
    await writeGrokAuth(root, "user-1");
    const spent = { ...grokPremium, payAsYouGo: { mode: "unlimited", usedCents: 150 } };
    const turns = [grokTurn(1, "2026-12-06T22:00:00.000000000+00:00", grokModelUsage(15_000, 5_000, 100))];
    await writeGrokSession(root, "session", turns);
    const first = await sampleGrokBuild(root, 10, "2026-12-06T22:30:00.000Z", grokPremium);
    assert.deepEqual([first.primaryLimitWindows[0].eventCount, selectReportedWindows(first)], [0, []]);

    turns.push(grokTurn(2, "2026-12-06T23:00:00.000000000+00:00", grokModelUsage(15_000, 5_000, 100)));
    await writeGrokSession(root, "session", turns);
    const billed = await sampleGrokBuild(root, 12, "2026-12-06T23:30:00.000Z", spent);
    assert.deepEqual([billed.primaryLimitWindows[0].eventCount, selectReportedWindows(billed)], [0, []]);

    turns.push(grokTurn(3, "2026-12-07T00:00:00.000000000+00:00", grokModelUsage(15_000, 5_000, 100)));
    await writeGrokSession(root, "session", turns);
    const [window] = (await sampleGrokBuild(root, 14, "2026-12-07T00:30:00.000Z", spent)).primaryLimitWindows;
    assert.deepEqual([window.pairedUsageStartUtcIso, window.measuredUsedPercent, window.eventCount], ["2026-12-06T23:30:00Z", 2, 1]);
  });
});

test("GrokBuildUsageProvider starts over when a sample from another plan or an earlier reset time overlaps the window", async () => {
  await withTempRoot(async (root) => {
    await writeGrokAuth(root, "user-1");
    const turns = [grokTurn(1, "2026-12-06T14:03:00.000000000+00:00", grokModelUsage(15_000, 5_000, 100))];
    await writeGrokSession(root, "session", turns);
    await sampleGrokBuild(root, 40, "2026-12-06T14:05:00.000Z");

    turns.push(grokTurn(2, "2026-12-06T14:10:00.000000000+00:00", grokModelUsage(15_000, 5_000, 100)));
    await writeGrokSession(root, "session", turns);
    const [otherPlan] = (await sampleGrokBuild(root, 20, "2026-12-06T14:15:00.000Z", { plan: "SuperGrok", resetsAt: "2026-12-20T00:00:00Z" }))
      .primaryLimitWindows;
    assert.deepEqual([otherPlan.pairedUsageStartUtcIso, otherPlan.eventCount], ["2026-12-06T14:15:00Z", 0]);

    turns.push(grokTurn(3, "2026-12-06T14:20:00.000000000+00:00", grokModelUsage(15_000, 5_000, 100)));
    await writeGrokSession(root, "session", turns);
    const [earlyReset] = (await sampleGrokBuild(root, 5, "2026-12-06T14:25:00.000Z", { plan: "SuperGrok", resetsAt: "2027-01-06T12:00:00Z" }))
      .primaryLimitWindows;
    assert.deepEqual([earlyReset.startTimeUtcIso, earlyReset.pairedUsageStartUtcIso, earlyReset.eventCount], ["2026-12-06T12:00:00Z", "2026-12-06T14:25:00Z", 0]);
  });
});

test("GrokBuildUsageProvider pairs the first sample after a regular reset from the new window start", async () => {
  await withTempRoot(async (root) => {
    await writeGrokAuth(root, "user-1");
    const turns = [grokTurn(1, "2026-12-14T10:00:00.000000000+00:00", grokModelUsage(15_000, 5_000, 100))];
    await writeGrokSession(root, "session", turns);
    await sampleGrokBuild(root, 40, "2026-12-14T11:00:00.000Z");

    turns.push(grokTurn(2, "2026-12-16T09:00:00.000000000+00:00", grokModelUsage(15_000, 5_000, 100)));
    await writeGrokSession(root, "session", turns);
    const stats = await sampleGrokBuild(root, 6, "2026-12-16T10:00:00.000Z", { resetsAt: "2027-01-15T09:41:14Z" });

    const [window] = stats.primaryLimitWindows;
    assert.deepEqual(
      [window.startTimeUtcIso, window.pairedUsageStartUtcIso, window.measuredUsedPercent, window.eventCount],
      ["2026-12-15T09:41:00Z", undefined, 6, 1]
    );
    assert.equal(selectReportedWindows(stats).length, 1);
  });
});

test("GrokBuildUsageProvider prices Fast sessions at the fast tier, long context included, and subagent usage at standard", async () => {
  await withTempRoot(async (root) => {
    await writeGrokAuth(root, "user-1");
    await writeGrokSession(
      root,
      "fast",
      [
        grokTurn(1, "2026-12-06T14:01:00.000000000+00:00", grokModelUsage(15_000, 5_000, 100)),
        grokTurn(2, "2026-12-06T14:02:00.000000000+00:00", grokModelUsage(250_000, 200_000, 1_000)),
        { ...grokTurn(2, "2026-12-06T14:03:00.000000000+00:00", grokModelUsage(15_000, 5_000, 100)), turnId: "usage:child:11:0:1796566227241" }
      ],
      { modelId: "grok-4.7", parameters: [{ id: "fast", value: "true" }] }
    );
    await writeGrokSession(root, "speed", [grokTurn(1, "2026-12-06T14:04:00.000000000+00:00", grokModelUsage(15_000, 5_000, 100))], {
      modelId: "grok-4.7",
      parameters: [{ id: "speed", value: "fast" }]
    });
    await writeGrokSession(root, "no-turn-model", [grokTurn(1, "2026-12-06T14:05:00.000000000+00:00", grokModelUsage(15_000, 5_000, 100))], null);

    const stats = await sampleGrokBuild(root, 20, "2026-12-06T14:20:00.000Z");

    const fastCredits = 2.31 * 2 + 41.2 * 1.5 + 2.31 * 2;
    const [window] = stats.primaryLimitWindows;
    assert.deepEqual(
      window.modelUsage.map((row) => [row.modelId, row.serviceTier, row.priceMultiplier.toFixed(6), row.totals.estimatedCredits.toFixed(6)]),
      [
        ["grok-4.7", "fast", (fastCredits / (2.31 + 41.2 + 2.31)).toFixed(6), fastCredits.toFixed(6)],
        ["grok-4.7", "standard", "1.000000", (2.31 * 2).toFixed(6)]
      ]
    );
    assert.deepEqual(stats.modelUsage.map((row) => row.modelId), ["grok-4.7"]);
    assert.deepEqual([stats.warnings, stats.limitsFailed], [[], false]);
    const [report] = await buildAnonymousUsageReports([stats]);
    assert.deepEqual(Object.keys(report.usage_raw["grok-4.7"]), ["fast", "standard"]);
  });
});

test("GrokBuildUsageProvider leaves Fast usage of a model without a fast multiplier unpriced and its window unreported", async () => {
  await withTempRoot(async (root) => {
    await writeGrokAuth(root, "user-1");
    const usage = grokModelUsage(15_000, 5_000, 100);
    await writeGrokSession(root, "fast", [{ ...grokTurn(1, "2026-12-06T14:01:00.000000000+00:00", usage), modelUsage: { "grok-4.5": usage } }], {
      modelId: "grok-4.5",
      parameters: [{ id: "fast", value: "true" }]
    });

    const stats = await sampleGrokBuild(root, 20, "2026-12-06T14:20:00.000Z");

    assert.deepEqual(selectReportedWindows(stats), []);
    assert.equal(stats.limitsFailed, true);
    assert.deepEqual(stats.warnings, [
      "No complete API-equivalent pricing returned for: grok-4.5.",
      "No official price multiplier for: grok-4.5 fast. Limit windows with this usage are not reported."
    ]);
  });
});

async function grokRefusalReport({
  baselinePercent = 23.5,
  lastTurnEndedAt = "2026-12-06T19:40:12.968713920+00:00",
  refusedAt = "2026-12-06T19:41:39.735Z",
  error = grokUsageLimitError
}) {
  let report;
  await withTempRoot(async (root) => {
    await writeGrokAuth(root, "user-1");
    const turns = [grokTurn(1, "2026-12-06T19:00:00.000000000+00:00", grokModelUsage(15_000, 5_000, 100))];
    await writeGrokSession(root, "session", turns);
    if (baselinePercent !== null) {
      await sampleGrokBuild(root, baselinePercent, "2026-12-06T19:22:10.000Z");
    }
    turns.push(grokTurn(2, lastTurnEndedAt, grokModelUsage(154_133, 94_208, 1_962, 3)));
    await writeGrokSession(root, "session", turns);
    await writeGrokTurnFailure(root, "df3948c6-6079-4776-b23a-c620c7dac09a", refusedAt, error);
    [report] = await buildAnonymousUsageReports([await sampleGrokBuild(root, 55, "2026-12-06T19:42:45.000Z")]);
  });
  return report;
}

test("GrokBuildUsageProvider reports a pair that ends in a usage-limit refusal as exhausted, with the percent it stopped at", async () => {
  const report = await grokRefusalReport({});

  assert.deepEqual(
    [report.paired_from_utc_iso, report.used_percents, report.used_exhausted, report.metadata],
    ["2026-12-06T19:22:10Z", 31.5, true, { limits: [{ kind: "monthly", percent: 55, resets_at: "2026-12-15T09:41:00Z" }] }]
  );
});

test("GrokBuildUsageProvider counts only a usage-limit refusal inside a paired window with no usage after it", async () => {
  assert.equal((await grokRefusalReport({ error: "ActionRequiredError: You've hit the rate limit. Try again later." })).used_exhausted, false);
  assert.equal((await grokRefusalReport({ refusedAt: "2026-12-06T19:20:00.000Z" })).used_exhausted, false);
  assert.equal((await grokRefusalReport({ lastTurnEndedAt: "2026-12-06T19:42:00.000000000+00:00" })).used_exhausted, false);
  assert.equal((await grokRefusalReport({ baselinePercent: null })).used_exhausted, false);
});
