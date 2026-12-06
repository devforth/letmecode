import fs from "node:fs";
import path from "node:path";

const USAGE_LIMIT_REFUSAL_LINE =
  /^error agent-host:turn: Agent host turn failed \{.*?"turnId":"([^"]+)"\} error=ActionRequiredError: You've hit your usage limit/gm;
const FAILED_TURN_LINE = /^\{"ts":"([^"]+)".*?"msg":"agent-host live turn failed","ctx":\{.*?"turn_id":"([^"]+)"/gm;

export async function readUsageLimitRefusalsMs(grokRoot: string): Promise<number[]> {
  const daemonLogsRoot = path.join(grokRoot, "agent-host", "daemon-logs");
  const logNames = await fs.promises.readdir(daemonLogsRoot).catch(() => []);
  const logs = await Promise.all(logNames.map((logName) => fs.promises.readFile(path.join(daemonLogsRoot, logName), "utf8")));
  const refusedTurnIds = new Set(logs.flatMap((log) => [...log.matchAll(USAGE_LIMIT_REFUSAL_LINE)].map(([, turnId]) => turnId)));
  if (refusedTurnIds.size === 0) {
    return [];
  }

  const unifiedLog = await fs.promises.readFile(path.join(grokRoot, "logs", "unified.jsonl"), "utf8").catch(() => "");
  return [...unifiedLog.matchAll(FAILED_TURN_LINE)]
    .filter(([, , turnId]) => refusedTurnIds.has(turnId))
    .map(([, failedAt]) => Date.parse(failedAt));
}
