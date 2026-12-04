import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEMO_REFERENCE_ANSWER } from "../src/app/evals/demo-scorer.js";
import { expectedRowIds, loadProblems } from "../src/competition/problems.js";
import { buildSubmissionRows, saveRunArtifacts } from "../src/competition/submission.js";
import { parseCsvRows } from "../src/utils/csv.js";
import { DEFAULT_MODEL_ID } from "../src/config/env.js";

const PURE_MODULES = [
  "src/competition/problems.ts",
  "src/competition/submission.ts",
  "src/app/tools/budget.ts",
  "src/app/evals/trace.ts",
  "src/app/evals/demo-scorer.ts",
] as const;

const UPSTREAM_PROBLEMS = resolve("data/upstream/problems.json");
const UPSTREAM_DEMO = resolve("data/upstream/demo_problem.json");
const UPSTREAM_SAMPLE_CSV = resolve("data/upstream/sample_submission.csv");
const UPSTREAM_TRACE_CONTRACT = resolve("data/upstream/trace_contract.py");
const HAS_UPSTREAM_DATA =
  existsSync(UPSTREAM_PROBLEMS) && existsSync(UPSTREAM_DEMO) && existsSync(UPSTREAM_SAMPLE_CSV);
const HAS_UPSTREAM_CONTRACT = existsSync(UPSTREAM_DEMO) && existsSync(UPSTREAM_TRACE_CONTRACT);

describe("executable architecture contracts", () => {
  test("defaults to the base model the competition mandates", () => {
    const mandated = "qwen/qwen3.6-35b-a3b";
    expect(DEFAULT_MODEL_ID).toBe(mandated);
    expect(readFileSync(resolve(".env.example"), "utf8")).toContain(`MODEL_ID=${mandated}\n`);
  });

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

  test("src/utils modules stay domain-agnostic with no app, competition, config, or AI SDK imports", () => {
    const utilsDir = resolve("src/utils");
    const forbidden = [
      /from\s+["'](?:\.\.\/)+(?:app|competition|config)\//,
      /from\s+["']ai["']/,
      /from\s+["']@ai-sdk\//,
      /from\s+["']@openrouter\//,
      /from\s+["']zod["']/,
    ];

    for (const fileName of readdirSync(utilsDir)) {
      if (!fileName.endsWith(".ts")) {
        continue;
      }
      const source = readFileSync(join(utilsDir, fileName), "utf8");
      for (const pattern of forbidden) {
        expect(pattern.test(source)).toBe(false);
      }
    }
  });

  test.skipIf(!HAS_UPSTREAM_DATA)(
    "upstream competition dataset and sample_submission.csv match exact row order",
    () => {
      const challengeProblems = loadProblems(UPSTREAM_PROBLEMS, { demo: false });
      expect(challengeProblems).toHaveLength(20);

      const demoProblems = loadProblems(UPSTREAM_DEMO, { demo: true });
      expect(demoProblems).toHaveLength(1);

      const sampleRows = parseCsvRows(readFileSync(UPSTREAM_SAMPLE_CSV, "utf8"));
      const expectedIds = expectedRowIds(challengeProblems);
      expect(Object.keys(sampleRows)).toEqual([...expectedIds]);
      expect(expectedIds).toHaveLength(144);
    },
  );

  test.skipIf(!HAS_UPSTREAM_CONTRACT)(
    "generated demo CSV passes upstream trace_contract.py parity check",
    () => {
      const demoProblems = loadProblems(UPSTREAM_DEMO, { demo: true });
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

        const proc = Bun.spawnSync(["python3", UPSTREAM_TRACE_CONTRACT, csvPath, "--demo"], {
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(proc.exitCode).toBe(0);
        const parsed = JSON.parse(new TextDecoder().decode(proc.stdout)) as {
          readonly DEMO_trace?: { readonly status?: string };
        };
        expect(parsed.DEMO_trace?.status).toBe("valid");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
