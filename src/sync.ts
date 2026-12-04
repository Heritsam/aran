import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadHfToken } from "./config/env.js";
import { atomicWriteFile } from "./utils/fs.js";
import { errorMessage } from "./utils/guards.js";

const HF_DATASET_REPO = "netop/AI-Agents-for-RAN-Challenge";
const UPSTREAM_FILES = [
  "README.md",
  "demo_problem.json",
  "problems.json",
  "sample_submission.csv",
  "trace_contract.py",
] as const;

export async function syncUpstreamDataset(options?: {
  readonly outputDir?: string;
  readonly token?: string;
}): Promise<void> {
  const token = options?.token ?? loadHfToken();
  if (!token) {
    throw new Error(
      `HF_TOKEN is required to download gated dataset ${HF_DATASET_REPO}. Accept the gate on https://huggingface.co/datasets/${HF_DATASET_REPO} and set HF_TOKEN in .env.`,
    );
  }

  const outDir = resolve(options?.outputDir ?? "data/upstream");
  mkdirSync(outDir, { recursive: true });

  for (const filename of UPSTREAM_FILES) {
    const url = `https://huggingface.co/datasets/${HF_DATASET_REPO}/resolve/main/${filename}`;
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new Error(
        `Failed to download ${filename} (HTTP ${response.status}). Verify your HF_TOKEN and dataset gate approval.`,
      );
    }
    const text = await response.text();
    atomicWriteFile(join(outDir, filename), text);
    console.log(`Synced ${filename} (${text.length} bytes)`);
  }
}

if (import.meta.main) {
  try {
    await syncUpstreamDataset();
  } catch (error) {
    console.error(errorMessage(error));
    process.exit(1);
  }
}
