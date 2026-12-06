import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { STANDARD_SERVICE_TIER } from "../contract.js";

const GROK_FAST_SERVICE_TIER = "fast";
const GROK_TURN_MODEL_KEY = "agentHost:turnModel";
const GROK_FAST_PARAMETERS = new Set(["fast=true", "fast=fast", "speed=fast"]);
const GROK_SUBAGENT_TURN_PREFIX = "usage:";

export type GrokModelUsage = {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  modelCalls: number;
};

type GrokUsageFile = {
  turns: Array<{
    turnId: string;
    endedAt?: string;
    usageIsIncomplete?: boolean;
    modelUsage?: Record<string, GrokModelUsage>;
  }>;
};

type GrokTurnModel = {
  parameters?: Array<{ id: string; value: string }>;
};

export type GrokSessionUsage = {
  file: GrokUsageFile;
  fast: boolean;
};

export type GrokTurnUsage = {
  timestampMs: number;
  modelId: string;
  serviceTier: string;
  usage: GrokModelUsage;
};

export async function readGrokUsageFiles(grokRoot: string, warnings: string[]): Promise<GrokSessionUsage[]> {
  const sessionsRoot = path.join(grokRoot, "agent-host", "sessions");
  const sessionIds = await fs.promises.readdir(sessionsRoot).catch(() => []);
  const texts = (
    await Promise.all(
      sessionIds.map((sessionId) =>
        fs.promises.readFile(path.join(sessionsRoot, sessionId, "usage.json"), "utf8").then(
          (text) => [{ sessionDir: path.join(sessionsRoot, sessionId), text }],
          () => []
        )
      )
    )
  ).flat();
  const files = texts.flatMap(({ sessionDir, text }) =>
    parseGrokUsageFile(text).map((file) => ({ file, fast: isFastSession(sessionDir) }))
  );
  if (files.length < texts.length) {
    warnings.push(`Skipped ${texts.length - files.length} malformed Grok Build usage.json file(s) under ${sessionsRoot}.`);
  }
  return files;
}

function parseGrokUsageFile(text: string): GrokUsageFile[] {
  try {
    return [JSON.parse(text) as GrokUsageFile];
  } catch {
    return [];
  }
}

function isFastSession(sessionDir: string): boolean {
  const database = new DatabaseSync(path.join(sessionDir, "session.sqlite"), { readOnly: true });
  try {
    const row = database.prepare("SELECT value FROM ItemTable WHERE key = ?").get(GROK_TURN_MODEL_KEY) as { value: string } | undefined;
    const parameters = row ? ((JSON.parse(row.value) as GrokTurnModel).parameters ?? []) : [];
    return parameters.some(({ id, value }) => GROK_FAST_PARAMETERS.has(`${id}=${value}`));
  } finally {
    database.close();
  }
}

export function grokTurnUsages({ file, fast }: GrokSessionUsage): GrokTurnUsage[] {
  return file.turns.flatMap(({ turnId, endedAt, usageIsIncomplete, modelUsage }) =>
    endedAt && modelUsage && !usageIsIncomplete
      ? Object.entries(modelUsage)
          .filter(([, usage]) => usage.modelCalls > 0)
          .map(([modelId, usage]) => ({
            timestampMs: Date.parse(endedAt),
            modelId,
            serviceTier: fast && !turnId.startsWith(GROK_SUBAGENT_TURN_PREFIX) ? GROK_FAST_SERVICE_TIER : STANDARD_SERVICE_TIER,
            usage
          }))
      : []
  );
}
