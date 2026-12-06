import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const GROK_BINARY_NAME = process.platform === "win32" ? "grok.exe" : "grok";

export type GrokPlanUsage = {
  status: string;
  plan: string;
  period: unknown;
  usedPercent: number;
  resetsAt: string;
};

type GrokAuthEntry = {
  user_id: string;
};

export async function runGrokUsageCommand(home: string): Promise<string> {
  const { stdout } = await execFileAsync(path.join(home, ".grok", "bin", GROK_BINARY_NAME), ["usage", "--json"], {
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true
  });
  return stdout;
}

export function parseGrokPlanUsage(output: string): GrokPlanUsage {
  const usage = JSON.parse(output) as GrokPlanUsage;
  if (usage.status !== "ok" || usage.period !== null) {
    throw new Error(`unsupported grok usage status ${usage.status} with period ${JSON.stringify(usage.period)}`);
  }
  return usage;
}

export async function readGrokUserId(home: string): Promise<string | undefined> {
  return fs.promises.readFile(path.join(home, ".grok", "auth.json"), "utf8").then(
    (text) => Object.values(JSON.parse(text) as Record<string, GrokAuthEntry>)[0]?.user_id,
    () => undefined
  );
}
