import fs from "node:fs";
import path from "node:path";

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
    endedAt?: string;
    usageIsIncomplete?: boolean;
    modelUsage?: Record<string, GrokModelUsage>;
  }>;
};

export type GrokTurnUsage = {
  timestampMs: number;
  modelId: string;
  usage: GrokModelUsage;
};

export async function readGrokUsageFiles(grokRoot: string, warnings: string[]): Promise<GrokUsageFile[]> {
  const sessionsRoot = path.join(grokRoot, "agent-host", "sessions");
  const sessionIds = await fs.promises.readdir(sessionsRoot).catch(() => []);
  const texts = (
    await Promise.all(
      sessionIds.map((sessionId) =>
        fs.promises.readFile(path.join(sessionsRoot, sessionId, "usage.json"), "utf8").then(
          (text) => [text],
          () => []
        )
      )
    )
  ).flat();
  const files = texts.flatMap(parseGrokUsageFile);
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

export function grokTurnUsages(file: GrokUsageFile): GrokTurnUsage[] {
  return file.turns.flatMap(({ endedAt, usageIsIncomplete, modelUsage }) =>
    endedAt && modelUsage && !usageIsIncomplete
      ? Object.entries(modelUsage)
          .filter(([, usage]) => usage.modelCalls > 0)
          .map(([modelId, usage]) => ({ timestampMs: Date.parse(endedAt), modelId, usage }))
      : []
  );
}
