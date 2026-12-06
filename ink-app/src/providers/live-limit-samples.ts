import fs from "node:fs";
import path from "node:path";

export type LimitSample = {
  planId: string;
  limitId: string;
  resetsAt: string;
  sampledAt: string;
  percent: number;
  payAsYouGoCents?: number;
};

function limitSamplesPath(root: string, providerId: string): string {
  return path.join(root, ".letmecode", `${providerId}-limit-samples.json`);
}

export async function readLimitSamples(root: string, providerId: string): Promise<LimitSample[]> {
  return fs.promises.readFile(limitSamplesPath(root, providerId), "utf8").then(
    (text) => JSON.parse(text) as LimitSample[],
    () => []
  );
}

export async function writeLimitSamples(root: string, providerId: string, samples: LimitSample[]): Promise<void> {
  const samplesPath = limitSamplesPath(root, providerId);
  const temporaryPath = `${samplesPath}.${process.pid}.tmp`;
  await fs.promises.mkdir(path.dirname(samplesPath), { recursive: true });
  await fs.promises.writeFile(temporaryPath, JSON.stringify(samples, null, 2), "utf8");
  await fs.promises.rename(temporaryPath, samplesPath);
}
