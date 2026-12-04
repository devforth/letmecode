import fs from "node:fs";
import path from "node:path";

export type ClaudeLimitSample = {
  planId: string;
  limitId: string;
  resetsAt: string;
  sampledAt: string;
  percent: number;
};

function claudeLimitSamplesPath(root: string): string {
  return path.join(root, ".letmecode", "claude-limit-samples.json");
}

export async function readClaudeLimitSamples(root: string): Promise<ClaudeLimitSample[]> {
  return fs.promises.readFile(claudeLimitSamplesPath(root), "utf8").then(
    (text) => JSON.parse(text) as ClaudeLimitSample[],
    () => []
  );
}

export async function writeClaudeLimitSamples(root: string, samples: ClaudeLimitSample[]): Promise<void> {
  const samplesPath = claudeLimitSamplesPath(root);
  const temporaryPath = `${samplesPath}.${process.pid}.tmp`;
  await fs.promises.mkdir(path.dirname(samplesPath), { recursive: true });
  await fs.promises.writeFile(temporaryPath, JSON.stringify(samples, null, 2), "utf8");
  await fs.promises.rename(temporaryPath, samplesPath);
}
