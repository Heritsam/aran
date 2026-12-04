import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { z } from "zod";
import { listAgentNames, resolveAgent } from "./app/agents/registry.js";
import { scoreDemoSubmissionRows } from "./app/evals/demo-scorer.js";
import {
  datasetFingerprint,
  expectedRowIds,
  loadProblems,
  selectProblems,
  workspaceProfileId,
} from "./competition/problems.js";
import type { Problem } from "./competition/problems.js";
import {
  buildSubmissionRows,
  evaluateSavedTask,
  readRunCsv,
  saveRunArtifacts,
} from "./competition/submission.js";
import type { ProblemExecutionOutcome } from "./competition/submission.js";
import { GiuliaWorkspaceClient } from "./competition/workspace.js";
import { loadRuntimeConfig } from "./config/env.js";
import type { RuntimeConfig } from "./config/env.js";
import { combineAbortSignals } from "./utils/async.js";
import { atomicWriteFile } from "./utils/fs.js";
import { errorMessage } from "./utils/guards.js";

const DEFAULT_DEMO_PROBLEMS = "data/upstream/demo_problem.json";
const DEFAULT_CHALLENGE_PROBLEMS = "data/upstream/problems.json";
const DEFAULT_TIMEOUT_SECONDS = 3600;

const RunMetadataSchema = z.object({
  demo: z.boolean(),
  problemsPath: z.string(),
  datasetSha256: z.string(),
  selection: z.array(z.string()),
  agent: z.string(),
  modelId: z.string(),
  modelBaseUrl: z.string(),
  timeoutSeconds: z.number().int().positive(),
  seed: z.number().int(),
  temperature: z.number(),
  maxSteps: z.number().int().positive(),
  createdAt: z.string(),
});

type RunMetadata = z.infer<typeof RunMetadataSchema>;

export interface RunCommandOptions {
  readonly demo: boolean;
  readonly problemsPath?: string;
  readonly selection?: readonly string[];
  readonly outputPath?: string;
  readonly resume: boolean;
  readonly force: boolean;
  readonly timeoutSeconds?: number;
  readonly agentName?: string;
  readonly modelId?: string;
  readonly modelBaseUrl?: string;
}

export interface RunSummary {
  readonly outputCsvPath: string;
  readonly runDir: string;
  readonly executed: number;
  readonly skipped: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly interrupted: boolean;
}

function runDirectoryForCsv(outputCsvPath: string): string {
  const dir = dirname(outputCsvPath);
  const ext = extname(outputCsvPath);
  const stem = basename(outputCsvPath, ext);
  return join(dir, `${stem}_run`);
}

function printHelp(): void {
  console.log(
    [
      "Usage: bun src/run.ts [options]",
      "",
      "Options:",
      "  --demo                 Run the official demo problem (ran_challenge_demo)",
      "  --problems <C01 ...>   Run specific challenge problem codes in order",
      "  --dataset <path>       Override problems JSON path",
      "  --output <path>        Output CSV path (default: runs/submission.csv or runs/demo_submission.csv)",
      "  --resume               Resume an existing run from its CSV and run.json",
      "  --force                Delete any open Giulia workspaces before starting",
      "  --timeout <seconds>    Per-problem timeout in seconds (default: 3600)",
      `  --agent <name>         Agent implementation (available: ${listAgentNames().join(", ")})`,
      "  --model <id>           Override model ID (default: qwen/qwen3.6-35b-a3b)",
      "  --model-url <url>      Override model API base URL",
      "  -h, --help             Show this help message",
    ].join("\n"),
  );
}

export function parseRunArgs(argv: readonly string[]): RunCommandOptions | { readonly help: true } {
  let demo = false;
  let problemsPath: string | undefined;
  const selection: string[] = [];
  let outputPath: string | undefined;
  let resume = false;
  let force = false;
  let timeoutSeconds: number | undefined;
  let agentName: string | undefined;
  let modelId: string | undefined;
  let modelBaseUrl: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      return { help: true };
    }
    if (arg === "--demo") {
      demo = true;
    } else if (arg === "--resume") {
      resume = true;
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--problems") {
      while (i + 1 < argv.length) {
        const next = argv[i + 1];
        if (!next || next.startsWith("-")) {
          break;
        }
        selection.push(next);
        i += 1;
      }
      if (selection.length === 0) {
        throw new Error("--problems requires at least one problem code such as C01");
      }
    } else if (arg === "--dataset") {
      const value = argv[++i];
      if (!value) throw new Error("--dataset requires a file path");
      problemsPath = value;
    } else if (arg === "--output") {
      const value = argv[++i];
      if (!value) throw new Error("--output requires a file path");
      outputPath = value;
    } else if (arg === "--timeout") {
      const value = argv[++i];
      const parsed = Number(value);
      if (!value || !Number.isInteger(parsed) || parsed <= 0) {
        throw new Error("--timeout requires a positive integer number of seconds");
      }
      timeoutSeconds = parsed;
    } else if (arg === "--agent") {
      const value = argv[++i];
      if (!value) throw new Error("--agent requires an agent name");
      agentName = value;
    } else if (arg === "--model") {
      const value = argv[++i];
      if (!value) throw new Error("--model requires a model ID");
      modelId = value;
    } else if (arg === "--model-url") {
      const value = argv[++i];
      if (!value) throw new Error("--model-url requires a URL");
      modelBaseUrl = value;
    } else {
      throw new Error(`Unknown option "${arg}". Pass --help for usage.`);
    }
  }

  if (demo && selection.length > 0) {
    throw new Error("--demo and --problems cannot be combined");
  }
  if (
    resume &&
    (demo ||
      selection.length > 0 ||
      problemsPath !== undefined ||
      timeoutSeconds !== undefined ||
      agentName !== undefined ||
      modelId !== undefined ||
      modelBaseUrl !== undefined)
  ) {
    throw new Error(
      "--resume restores settings from run.json and can only be combined with --output and --force",
    );
  }

  return {
    demo,
    resume,
    force,
    ...(problemsPath !== undefined ? { problemsPath } : {}),
    ...(selection.length > 0 ? { selection } : {}),
    ...(outputPath !== undefined ? { outputPath } : {}),
    ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
    ...(agentName !== undefined ? { agentName } : {}),
    ...(modelId !== undefined ? { modelId } : {}),
    ...(modelBaseUrl !== undefined ? { modelBaseUrl } : {}),
  };
}

function emptyRowsForProblems(problems: readonly Problem[]): Record<string, string> {
  const rows: Record<string, string> = {};
  for (const id of expectedRowIds(problems)) {
    rows[id] = "";
  }
  for (const problem of problems) {
    rows[`${problem.submission_id}_trace`] = JSON.stringify({
      id: problem.id,
      conversation: [],
    });
  }
  return rows;
}

export async function executeRun(
  options: RunCommandOptions,
  runtimeConfig: RuntimeConfig = loadRuntimeConfig(),
  externalSignal?: AbortSignal,
): Promise<RunSummary> {
  const defaultOutput = options.demo ? "runs/demo_submission.csv" : "runs/submission.csv";
  const outputCsvPath = resolve(options.outputPath ?? defaultOutput);
  const runDir = runDirectoryForCsv(outputCsvPath);
  const runJsonPath = join(runDir, "run.json");
  const conversationsPath = join(runDir, "conversations.jsonl");

  let metadata: RunMetadata;
  let allProblems: readonly Problem[];
  let selectedProblems: readonly Problem[];
  let rows: Record<string, string>;

  const agentNames = new Set(listAgentNames());

  if (options.resume) {
    if (!existsSync(runJsonPath) || !existsSync(outputCsvPath)) {
      throw new Error(
        `Cannot resume: missing ${runJsonPath} or ${outputCsvPath}. Start a fresh run first.`,
      );
    }
    metadata = RunMetadataSchema.parse(JSON.parse(readFileSync(runJsonPath, "utf8")));
    if (!agentNames.has(metadata.agent)) {
      throw new Error(
        `Unknown agent "${metadata.agent}" in ${runJsonPath}. Available agents: ${listAgentNames().join(", ")}`,
      );
    }
    if (!existsSync(metadata.problemsPath)) {
      throw new Error(`Dataset file missing: ${metadata.problemsPath}`);
    }
    const currentHash = datasetFingerprint(metadata.problemsPath);
    if (currentHash !== metadata.datasetSha256) {
      throw new Error("Dataset file changed since the run started; cannot resume safely.");
    }
    allProblems = loadProblems(metadata.problemsPath, { demo: metadata.demo });
    selectedProblems = selectProblems(allProblems, metadata.selection);
    rows = readRunCsv(outputCsvPath, allProblems);
  } else {
    if (existsSync(outputCsvPath) || existsSync(runDir)) {
      throw new Error(
        `Output already exists (${outputCsvPath} or ${runDir}). Pass --resume to continue it or choose a new --output path.`,
      );
    }
    const requestedAgent = options.agentName ?? "ran";
    if (!agentNames.has(requestedAgent)) {
      throw new Error(
        `Unknown agent "${requestedAgent}". Available agents: ${listAgentNames().join(", ")}`,
      );
    }
    const resolvedDataset = resolve(
      options.problemsPath ?? (options.demo ? DEFAULT_DEMO_PROBLEMS : DEFAULT_CHALLENGE_PROBLEMS),
    );
    if (!existsSync(resolvedDataset)) {
      throw new Error(
        `Dataset not found at ${resolvedDataset}. Run "bun run sync" with HF_TOKEN set first.`,
      );
    }
    allProblems = loadProblems(resolvedDataset, { demo: options.demo });
    selectedProblems = selectProblems(allProblems, options.selection);

    metadata = {
      demo: options.demo,
      problemsPath: resolvedDataset,
      datasetSha256: datasetFingerprint(resolvedDataset),
      selection: selectedProblems.map((problem) => problem.submission_id),
      agent: requestedAgent,
      modelId: options.modelId ?? runtimeConfig.modelId,
      modelBaseUrl: options.modelBaseUrl ?? runtimeConfig.modelBaseUrl,
      timeoutSeconds: options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
      seed: runtimeConfig.agentSeed,
      temperature: runtimeConfig.agentTemperature,
      maxSteps: runtimeConfig.agentMaxSteps,
      createdAt: new Date().toISOString(),
    };

    rows = emptyRowsForProblems(allProblems);
  }

  const pendingProblems = options.resume
    ? selectedProblems.filter((problem) => !evaluateSavedTask(problem, rows).complete)
    : selectedProblems;

  const workspaceClient = new GiuliaWorkspaceClient({
    baseUrl: runtimeConfig.giuliaBaseUrl,
    apiKey: runtimeConfig.giuliaApiKey,
  });

  if (pendingProblems.length > 0) {
    const quota = await workspaceClient.fetchQuota();
    if (quota?.simulation_quota) {
      const { used, limit, remaining, unit, day } = quota.simulation_quota;
      console.log(
        `Giulia quota (${day ?? "UTC"}): used=${used ?? "?"} remaining=${remaining ?? "unlimited"} limit=${limit ?? "unlimited"} ${unit ?? "steps"}`,
      );
    }

    const deletedStale = await workspaceClient.prepare({ force: options.force });
    if (deletedStale > 0) {
      console.log(`Closed ${deletedStale} existing Giulia workspace(s).`);
    }
  }

  if (!options.resume) {
    atomicWriteFile(runJsonPath, `${JSON.stringify(metadata, null, 2)}\n`);
    saveRunArtifacts({ outputCsvPath, conversationsPath, problems: allProblems, rows });
  }

  const { signal: runSignal, cleanup: cleanupSignal } = combineAbortSignals(
    externalSignal ? { external: externalSignal } : {},
  );
  const runSignalController = new AbortController();
  const onRunSignalAbort = (): void => runSignalController.abort(runSignal.reason);
  if (runSignal.aborted) {
    runSignalController.abort(runSignal.reason);
  } else {
    runSignal.addEventListener("abort", onRunSignalAbort, { once: true });
  }

  const onSigInt = (): void => {
    console.error("\nInterrupt received. Stopping active task and saving partial trace...");
    runSignalController.abort(new Error("SIGINT"));
  };
  process.on("SIGINT", onSigInt);

  let executed = 0;
  let skipped = 0;
  let succeeded = 0;
  let failed = 0;

  try {
    for (const problem of selectedProblems) {
      if (runSignalController.signal.aborted) {
        break;
      }

      const saved = evaluateSavedTask(problem, rows);
      if (options.resume && saved.complete) {
        skipped += 1;
        succeeded += 1;
        console.log(`[${problem.submission_id}] skipped (already complete)`);
        continue;
      }

      executed += 1;
      console.log(
        `[${problem.submission_id}] starting (budget=${problem.max_runs}, agent=${metadata.agent}, model=${metadata.modelId})`,
      );

      const workspaceId = await workspaceClient.createWorkspace({
        maxRuns: problem.max_runs,
        profileId: workspaceProfileId(problem),
      });

      let outcome: ProblemExecutionOutcome;
      let metricsSummary = "";
      try {
        const agent = resolveAgent(metadata.agent, {
          modelId: metadata.modelId,
          modelBaseUrl: metadata.modelBaseUrl,
          ...(runtimeConfig.modelApiKey !== undefined
            ? { modelApiKey: runtimeConfig.modelApiKey }
            : {}),
          seed: metadata.seed,
          temperature: metadata.temperature,
          maxSteps: metadata.maxSteps,
        });

        const result = await agent.run(
          {
            problem,
            timeoutSeconds: metadata.timeoutSeconds,
            giulia: {
              baseUrl: runtimeConfig.giuliaBaseUrl,
              apiKey: runtimeConfig.giuliaApiKey,
              workspaceId,
            },
          },
          runSignalController.signal,
        );

        metricsSummary = `sims=${result.metrics.simulationsUsed}/${result.metrics.simulationLimit} tools=${result.metrics.toolCalls} tokens=${result.metrics.inputTokens + result.metrics.outputTokens}`;
        outcome = {
          id: problem.id,
          agentStatus: result.status,
          ...(result.error !== undefined ? { agentError: result.error } : {}),
          finalAnswer: result.finalAnswer,
          trace: { id: problem.id, conversation: result.conversation },
        };

        const perProblemPath = join(runDir, "problems", `${problem.submission_id}.json`);
        atomicWriteFile(
          perProblemPath,
          `${JSON.stringify(
            {
              id: problem.id,
              submission_id: problem.submission_id,
              status: result.status,
              metrics: result.metrics,
              error: result.error ?? null,
              final_answer: result.finalAnswer,
              updatedAt: new Date().toISOString(),
            },
            null,
            2,
          )}\n`,
        );
      } finally {
        const deleted = await workspaceClient.deleteWorkspace(workspaceId);
        if (!deleted) {
          console.error(
            `[${problem.submission_id}] warning: failed to delete Giulia workspace ${workspaceId}`,
          );
        }
      }

      const { rows: updatedProblemRows, diagnostics } = buildSubmissionRows([outcome], [problem]);
      for (const [key, value] of Object.entries(updatedProblemRows)) {
        rows[key] = value;
      }

      saveRunArtifacts({ outputCsvPath, conversationsPath, problems: allProblems, rows });

      const diag = diagnostics[0];
      const postCheck = evaluateSavedTask(problem, rows);
      if (postCheck.complete) {
        succeeded += 1;
        console.log(`[${problem.submission_id}] ${diag?.status ?? "answered"} (${metricsSummary})`);
      } else {
        failed += 1;
        const validationText = postCheck.validation.errors.join("; ");
        const reason = diag?.error || validationText || "incomplete";
        console.error(`[${problem.submission_id}] FAILED (${metricsSummary}): ${reason}`);
      }
    }
  } finally {
    process.off("SIGINT", onSigInt);
    runSignal.removeEventListener("abort", onRunSignalAbort);
    cleanupSignal();
  }

  const interrupted = runSignalController.signal.aborted;

  if (metadata.demo) {
    const score = scoreDemoSubmissionRows(rows);
    console.log(
      `Demo reference check: ${score.passed ? "PASS" : "FAIL"} (tolerance=${score.tolerance} Mbps)`,
    );
  }

  console.log(
    `Saved ${outputCsvPath} (executed=${executed}, skipped=${skipped}, succeeded=${succeeded}, failed=${failed}${interrupted ? ", interrupted=true" : ""})`,
  );

  return {
    outputCsvPath,
    runDir,
    executed,
    skipped,
    succeeded,
    failed,
    interrupted,
  };
}

if (import.meta.main) {
  try {
    const parsed = parseRunArgs(process.argv.slice(2));
    if ("help" in parsed) {
      printHelp();
      process.exit(0);
    }
    const summary = await executeRun(parsed);
    process.exit(summary.failed === 0 && !summary.interrupted ? 0 : 1);
  } catch (error) {
    console.error(errorMessage(error));
    process.exit(1);
  }
}
