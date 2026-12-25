import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { installModelPricingMock } from "./model-pricing.mock.mjs";
import { ClaudeUsageProvider } from "../dist/providers/claude.js";
import { CodexUsageProvider } from "../dist/providers/codex.js";
import { configureModelPricingTransport } from "../dist/providers/pricing.js";
import { getUsage } from "../dist/usage.js";

delete process.env.WSL_DISTRO_NAME;

const ALL_TIME = { from: new Date(0), to: new Date("2100-01-01T00:00:00Z") };
const USAGE_BIN = path.join(import.meta.dirname, "..", "..", "bin", "letmecode-usage.js");

function claudeRequest(id, timestamp, { model = "claude-opus-4-8", speed = "standard", geo = "global", outputTokens = 10 } = {}) {
  return {
    type: "assistant",
    version: "2.1.260",
    sessionId: "session-1",
    timestamp,
    requestId: `req-${id}`,
    message: {
      id: `msg-${id}`,
      model,
      usage: {
        input_tokens: 100,
        cache_read_input_tokens: 5_000,
        cache_creation_input_tokens: 300,
        cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 },
        output_tokens: outputTokens,
        server_tool_use: { web_search_requests: 1 },
        service_tier: "standard",
        inference_geo: geo,
        speed
      }
    }
  };
}

function codexEvent(timestamp, payload, type = "event_msg") {
  return { timestamp, type, payload };
}

function codexRequest(timestamp, inputTokens) {
  return [
    codexEvent(timestamp, { usage: { input_tokens: inputTokens, cached_input_tokens: 400, output_tokens: 50, total_tokens: inputTokens + 50 } }, "token_usage_record"),
    codexEvent(timestamp, { type: "token_count", rate_limits: { plan_type: "team" } })
  ];
}

function codexSession(serviceTier, model, ...events) {
  const startedAt = "2026-12-20T08:00:00.000Z";
  return [
    codexEvent(startedAt, { account_scoped: true, creator_account_id: "account-1" }, "session_meta"),
    codexEvent(startedAt, { type: "thread_settings_applied", thread_settings: { service_tier: serviceTier } }),
    codexEvent(startedAt, { model }, "turn_context"),
    ...events.flat()
  ];
}

async function withHome(files, run) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "letmecode-usage-"));
  try {
    for (const [file, lines] of Object.entries(files)) {
      const target = path.join(root, file);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, lines.map((line) => JSON.stringify(line)).join("\n"));
    }
    await run(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

function sumEvents(events) {
  const sum = (key) => events.reduce((total, event) => total + event[key], 0);
  return {
    requests: events.length,
    inputTokens: sum("inputTokens"),
    outputTokens: sum("outputTokens"),
    cacheReadTokens: sum("cacheReadTokens"),
    cacheWriteTokens: sum("cacheWriteTokens"),
    costUsd: sum("costUsd").toFixed(9)
  };
}

function sumStats({ summary: { totals } }) {
  return {
    requests: totals.eventCount,
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    cacheReadTokens: totals.cacheReadInputTokens,
    cacheWriteTokens: totals.cacheWriteInputTokens,
    costUsd: (totals.estimatedCredits / 100).toFixed(9)
  };
}

test("getUsage returns the requests from `from` up to, but not including, `to` in time order", async () => {
  await withHome({
    ".claude/projects/app/session.jsonl": [
      claudeRequest("before", "2026-12-24T09:59:59.999Z"),
      claudeRequest("last", "2026-12-24T10:59:59.999Z"),
      claudeRequest("first", "2026-12-24T10:00:00.000Z"),
      claudeRequest("after", "2026-12-24T11:00:00.000Z")
    ],
    ".codex/sessions/rollout.jsonl": codexSession("default", "gpt-6-astra",
      codexRequest("2026-12-24T09:00:00.000Z", 1_000),
      codexRequest("2026-12-24T10:30:00.000Z", 2_000))
  }, async (root) => {
    const { events, warnings } = await getUsage({ root, from: new Date("2026-12-24T10:00:00Z"), to: new Date("2026-12-24T11:00:00Z") });

    assert.deepEqual(warnings, []);
    assert.deepEqual(events.map(({ time, agent }) => [time, agent]), [
      ["2026-12-24T10:00:00.000Z", "claude"],
      ["2026-12-24T10:30:00.000Z", "codex"],
      ["2026-12-24T10:59:59.999Z", "claude"]
    ]);
    assert.deepEqual(events[1], {
      time: "2026-12-24T10:30:00.000Z",
      agent: "codex",
      model: "gpt-6-astra",
      inputTokens: 1_600,
      outputTokens: 50,
      cacheReadTokens: 400,
      cacheWriteTokens: 0,
      costUsd: 0.0189
    });
  });
});

test("getUsage counts a request repeated in the logs once, with its most complete usage", async () => {
  await withHome({
    ".claude/projects/app/session.jsonl": [
      claudeRequest("1", "2026-12-24T10:00:00.000Z", { outputTokens: 1 }),
      claudeRequest("1", "2026-12-24T10:00:02.000Z", { outputTokens: 40 })
    ],
    ".claude/projects/app/session-1/subagents/agent.jsonl": [
      claudeRequest("1", "2026-12-24T10:00:02.000Z", { outputTokens: 40 })
    ]
  }, async (root) => {
    const { events } = await getUsage({ root, ...ALL_TIME });

    assert.deepEqual(events.map(({ time, outputTokens }) => [time, outputTokens]), [["2026-12-24T10:00:02.000Z", 40]]);
  });
});

test("getUsage adds up to the dashboard totals", async () => {
  await withHome({
    ".claude/projects/app/session.jsonl": [
      claudeRequest("1", "2026-12-23T10:00:00.000Z"),
      claudeRequest("1", "2026-12-23T10:00:01.000Z", { outputTokens: 70 }),
      claudeRequest("2", "2026-12-24T10:00:00.000Z", { speed: "fast" }),
      claudeRequest("3", "2026-12-24T11:00:00.000Z", { model: "claude-sonnet-4-6", geo: "us" })
    ],
    ".codex/sessions/rollout-1.jsonl": codexSession("priority", "gpt-6-astra",
      codexRequest("2026-12-24T09:00:00.000Z", 1_000)),
    ".codex/archived_sessions/rollout-1.jsonl": codexSession("priority", "gpt-6-astra",
      codexRequest("2026-12-24T09:00:00.000Z", 1_000),
      codexEvent("2026-12-24T09:01:00.000Z", { type: "web_search_end" }),
      codexRequest("2026-12-24T09:02:00.000Z", 300_000)),
    ".codex/archived_sessions/rollout-2.jsonl": codexSession("default", "gpt-5.6",
      codexRequest("2026-12-22T09:00:00.000Z", 3_000),
      codexEvent("2026-12-22T09:01:00.000Z", { type: "web_search_end" }))
  }, async (root) => {
    const { events } = await getUsage({ root, ...ALL_TIME });
    const claude = await new ClaudeUsageProvider({ root }).getStats();
    const codex = await new CodexUsageProvider({ root }).getStats();

    assert.equal(claude.summary.totals.eventCount, 3);
    assert.equal(codex.summary.totals.eventCount, 4);
    assert.deepEqual(sumEvents(events.filter(({ agent }) => agent === "claude")), sumStats(claude));
    assert.deepEqual(sumEvents(events.filter(({ agent }) => agent === "codex")), sumStats(codex));
  });
});

test("getUsage answers a null cost for a model without a price and when the pricing API is unavailable", async (t) => {
  t.after(() => installModelPricingMock());
  await withHome({
    ".claude/projects/app/session.jsonl": [
      claudeRequest("1", "2026-12-24T10:00:00.000Z", { model: "claude-unknown" }),
      claudeRequest("2", "2026-12-24T11:00:00.000Z")
    ]
  }, async (root) => {
    const priced = await getUsage({ root, ...ALL_TIME });
    assert.deepEqual(priced.events.map(({ costUsd }) => costUsd === null), [true, false]);

    configureModelPricingTransport(async () => {
      throw new Error("offline");
    });
    const unpriced = await getUsage({ root, ...ALL_TIME });
    assert.deepEqual(unpriced.events.map(({ inputTokens, costUsd }) => [inputTokens, costUsd]), [[100, null], [100, null]]);
    assert.deepEqual(unpriced.warnings, ["Model pricing API is unavailable: offline."]);
  });
});

test("letmecode-usage prints only JSON to stdout and leaves the home folder as it was", async () => {
  await withHome({
    ".claude/projects/app/session.jsonl": [claudeRequest("1", "2026-12-24T10:00:00.000Z")]
  }, async (root) => {
    const run = (...args) => spawnSync(process.execPath, [USAGE_BIN, ...args], {
      env: { ...process.env, HOME: root, USERPROFILE: root, LETMECODE_MODEL_PRICING_ENDPOINT: "http://127.0.0.1:1" },
      encoding: "utf8"
    });

    const result = run("--from", "2026-12-24T00:00:00Z", "--to", "2026-12-25T00:00:00Z");
    assert.equal(result.status, 1);
    assert.deepEqual(JSON.parse(result.stdout).map(({ time, costUsd }) => [time, costUsd]), [["2026-12-24T10:00:00.000Z", null]]);
    assert.match(result.stderr, /Model pricing API is unavailable/);
    assert.deepEqual(await fs.readdir(root), [".claude"]);

    const withoutRequests = run("--from", "2026-12-25T00:00:00Z", "--to", "2026-12-26T00:00:00Z");
    assert.equal(withoutRequests.status, 0, withoutRequests.stderr);
    assert.equal(withoutRequests.stdout, "[]\n");

    const withoutTo = run("--from", "2026-12-24T00:00:00Z");
    assert.equal(withoutTo.status, 1);
    assert.equal(withoutTo.stdout, "");
    assert.match(withoutTo.stderr, /Expected an ISO time after --to/);
  });
});
