import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEMO_REFERENCE_ANSWER } from "../src/app/evals/demo-scorer.js";
import { expectedRowIds, loadProblems } from "../src/competition/problems.js";
import {
  buildSubmissionRows,
  parseSubmissionCsv,
  saveRunArtifacts,
} from "../src/competition/submission.js";

const PURE_MODULES = [
  "src/competition/problems.ts",
  "src/competition/submission.ts",
  "src/app/tools/budget.ts",
  "src/app/evals/trace.ts",
  "src/app/evals/demo-scorer.ts",
] as const;

describe("executable architecture contracts", () => {
  test("pure competition and eval modules have zero network or AI SDK imports", () => {
    const forbidden = [
      /from\s+["']ai["']/,
      /from\s+["']@ai-sdk\//,
      /from\s+["']@openrouter\//,
      /\bfetch\s*\(/,
    ];

    for (const relPath of PURE_MODULES) {
      const source = readFileSync(resolve(relPath), "utf8");
      for (const pattern of forbidden) {
        expect(pattern.test(source)).toBe(false);
      }
    }
  });

  test("upstream competition dataset and sample_submission.csv match exact row order", () => {
    const problemsPath = resolve("data/upstream/problems.json");
    const demoPath = resolve("data/upstream/demo_problem.json");
    const sampleCsvPath = resolve("data/upstream/sample_submission.csv");
    if (!existsSync(problemsPath) || !existsSync(demoPath) || !existsSync(sampleCsvPath)) {
      return;
    }

    const challengeProblems = loadProblems(problemsPath, { demo: false });
    expect(challengeProblems).toHaveLength(20);

    const demoProblems = loadProblems(demoPath, { demo: true });
    expect(demoProblems).toHaveLength(1);

    const sampleRows = parseSubmissionCsv(readFileSync(sampleCsvPath, "utf8"));
    const expectedIds = expectedRowIds(challengeProblems);
    expect(Object.keys(sampleRows)).toEqual([...expectedIds]);
    expect(expectedIds).toHaveLength(144);
  });

  test("generated demo CSV passes upstream trace_contract.py parity check", () => {
    const demoPath = resolve("data/upstream/demo_problem.json");
    const traceContractPath = resolve("data/upstream/trace_contract.py");
    if (!existsSync(demoPath) || !existsSync(traceContractPath)) {
      return;
    }

    const demoProblems = loadProblems(demoPath, { demo: true });
    const demo = demoProblems[0];
    if (!demo) {
      throw new Error("Expected demo problem");
    }

    const { rows } = buildSubmissionRows(
      [
        {
          id: demo.id,
          agentStatus: "completed",
          finalAnswer: JSON.stringify(DEMO_REFERENCE_ANSWER),
          trace: {
            id: demo.id,
            conversation: [
              { role: "system", content: "You are a RAN agent." },
              { role: "user", content: demo.question },
              {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: {
                      name: "run_simulation",
                      arguments: '{"sim_id":"sim_1"}',
                    },
                  },
                ],
              },
              { role: "tool", tool_call_id: "call_1", content: '{"status":"completed"}' },
              { role: "assistant", content: JSON.stringify(DEMO_REFERENCE_ANSWER) },
            ],
          },
        },
      ],
      demoProblems,
    );

    const dir = mkdtempSync(join(tmpdir(), "aran-parity-"));
    try {
      const csvPath = join(dir, "demo_submission.csv");
      const jsonlPath = join(dir, "demo_submission_run", "conversations.jsonl");
      saveRunArtifacts({
        outputCsvPath: csvPath,
        conversationsPath: jsonlPath,
        problems: demoProblems,
        rows,
      });

      const proc = Bun.spawnSync(["python3", traceContractPath, csvPath, "--demo"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(proc.exitCode).toBe(0);
      const parsed = JSON.parse(new TextDecoder().decode(proc.stdout)) as {
        DEMO_trace?: { status?: string };
      };
      expect(parsed.DEMO_trace?.status).toBe("valid");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
