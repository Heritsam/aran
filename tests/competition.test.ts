import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    createBudgetState,
    getBudgetAvailability,
    recordTokenUsage,
    recordToolCall,
    reserveSimulation,
    toRunMetrics,
} from "../src/app/tools/budget.js";
import {
    redactSecrets,
    strictJsonParse,
    validateAgentResult,
    validateConversation,
    validateCsvTraceRows,
    validateTrace,
} from "../src/app/evals/trace.js";
import { DEMO_REFERENCE_ANSWER, scoreDemoSubmissionRows } from "../src/app/evals/demo-scorer.js";
import {
    expectedRowIds,
    optionalFieldsForProblem,
    selectProblems,
    validateProblems,
    workspaceProfileId,
    type Problem,
} from "../src/competition/problems.js";
import {
    buildSubmissionRows,
    evaluateSavedTask,
    extractAnswerObject,
    parseSubmissionCsv,
    readRunCsv,
    saveRunArtifacts,
    serializeSubmissionCsv,
} from "../src/competition/submission.js";

function makeDemoProblem(): Problem {
    const problems = validateProblems(
        [
            {
                id: "ran_challenge_demo",
                submission_id: "DEMO",
                question: "Compare baseline with -3 dB and -6 dB.",
                max_runs: 3,
                output_fields: [
                    "baseline_mean_throughput_Mbps",
                    "minus_3dB_mean_throughput_Mbps",
                    "minus_6dB_mean_throughput_Mbps",
                    "minus_3dB_change_Mbps",
                    "minus_6dB_change_Mbps",
                ],
            },
        ],
        { demo: true },
    );
    const first = problems[0];
    if (!first) {
        throw new Error("Expected demo problem");
    }
    return first;
}

function makeChallengeProblems(): readonly Problem[] {
    const raw = Array.from({ length: 20 }, (_, index) => {
        const code = `C${String(index + 1).padStart(2, "0")}`;
        return {
            id: `ran_challenge_c${String(index + 1).padStart(2, "0")}`,
            submission_id: code,
            question: `Solve ${code}.`,
            max_runs: 4,
            output_fields:
                code === "C19"
                    ? [
                          "change_1_site_id",
                          "change_2_site_id",
                          "change_2_parameter",
                          "change_2_delta",
                          "power_kw",
                      ]
                    : ["site_id", "gain"],
        };
    });
    return validateProblems(raw, { demo: false });
}

describe("budget state machine", () => {
    test("enforces hard simulation limit and tracks tool and token counters", () => {
        let state = createBudgetState(2);
        expect(getBudgetAvailability(state)).toEqual({ kind: "available", remaining: 2 });

        const r1 = reserveSimulation(state);
        expect(r1.ok).toBe(true);
        state = r1.state;

        const r2 = reserveSimulation(state);
        expect(r2.ok).toBe(true);
        state = r2.state;
        expect(getBudgetAvailability(state)).toEqual({ kind: "exhausted" });

        const r3 = reserveSimulation(state);
        expect(r3.ok).toBe(false);
        expect(r3.state.simulationsUsed).toBe(2);

        state = recordToolCall(recordToolCall(state));
        state = recordTokenUsage(state, { inputTokens: 120, outputTokens: 45 });
        expect(toRunMetrics(state)).toEqual({
            simulationsUsed: 2,
            simulationLimit: 2,
            toolCalls: 2,
            inputTokens: 120,
            outputTokens: 45,
        });
    });
});

describe("trace contract parity", () => {
    test("rejects duplicate JSON keys and accepts valid OpenAI-format conversations", () => {
        expect(() => strictJsonParse('{"a": 1, "a": 2}')).toThrow(/Duplicate JSON field/);
        expect(strictJsonParse('{"a": {"b": 1}, "c": [1, 2]}')).toEqual({ a: { b: 1 }, c: [1, 2] });

        const conversation = [
            { role: "user", content: "Solve demo" },
            {
                role: "assistant",
                content: null,
                tool_calls: [
                    {
                        id: "call_1",
                        type: "function",
                        function: { name: "run_simulation", arguments: '{"sim_id":"s1"}' },
                    },
                ],
            },
            { role: "tool", tool_call_id: "call_1", content: '{"status":"completed"}' },
            { role: "assistant", content: '{"site_id": 1}' },
        ];
        expect(validateConversation(conversation)).toEqual({ status: "valid", errors: [] });
        expect(
            validateTrace(
                { id: "ran_challenge_demo", conversation },
                { expectedId: "ran_challenge_demo" },
            ),
        ).toEqual({ status: "valid", errors: [] });
        expect(
            validateAgentResult({
                status: "completed",
                final_answer: '{"site_id": 1}',
                conversation,
            }),
        ).toEqual({ status: "valid", errors: [] });
    });

    test("rejects null content on non-assistant messages and non-string tool arguments", () => {
        const report = validateConversation([
            { role: "user", content: null },
            {
                role: "assistant",
                content: null,
                tool_calls: [
                    { id: "c1", type: "function", function: { name: "f", arguments: { x: 1 } } },
                ],
            },
        ]);
        expect(report.status).toBe("invalid");
        expect(report.errors.some((e) => e.includes("null is only allowed"))).toBe(true);
        expect(report.errors.some((e) => e.includes("expected a JSON-encoded string"))).toBe(true);
    });

    test("redacts API keys recursively and converts non-finite numbers to null", () => {
        const cleaned = redactSecrets(
            {
                msg: "Failed with key sk-secret-123 and g-key-999",
                nested: ["sk-secret-123", Number.NaN, Number.POSITIVE_INFINITY],
            },
            ["sk-secret-123", "g-key-999"],
        );
        expect(cleaned).toEqual({
            msg: "Failed with key [redacted] and [redacted]",
            nested: ["[redacted]", null, null],
        });
    });
});

describe("problem loader and submission CSV", () => {
    test("computes workspace profile_id and handles C19 optional change_2 fields", () => {
        const demo = makeDemoProblem();
        expect(workspaceProfileId(demo)).toBeNull();

        const problems = makeChallengeProblems();
        const c19 = selectProblems(problems, ["C19"])[0];
        if (!c19) {
            throw new Error("Expected C19");
        }
        expect(workspaceProfileId(c19)).toBe("ran_challenge_c19");
        expect([...optionalFieldsForProblem(c19)].toSorted()).toEqual([
            "change_2_delta",
            "change_2_parameter",
            "change_2_site_id",
        ]);

        const okSingle = buildSubmissionRows(
            [
                {
                    id: c19.id,
                    agentStatus: "completed",
                    finalAnswer: JSON.stringify({ change_1_site_id: 2, power_kw: 14.5 }),
                    trace: { id: c19.id, conversation: [{ role: "user", content: "q" }] },
                },
            ],
            problems,
        );
        expect(okSingle.rows["C19_status"]).toBe("ANSWERED");
        expect(okSingle.rows["C19_change_1_site_id"]).toBe("2");
        expect(okSingle.rows["C19_change_2_site_id"]).toBe("");

        const partialOptional = buildSubmissionRows(
            [
                {
                    id: c19.id,
                    agentStatus: "completed",
                    finalAnswer: JSON.stringify({
                        change_1_site_id: 2,
                        change_2_site_id: 5,
                        power_kw: 14.5,
                    }),
                    trace: { id: c19.id, conversation: [{ role: "user", content: "q" }] },
                },
            ],
            problems,
        );
        expect(partialOptional.rows["C19_status"]).toBe("");
        const c19Diag = partialOptional.diagnostics.find((d) => d.submissionId === "C19");
        expect(c19Diag?.status).toBe("serialization_error");
    });

    test("extracts JSON from markdown fences, supports NOT_SOLVABLE, and round-trips CSV atomically", () => {
        expect(extractAnswerObject('Here is the result:\n```json\n{"a": 1.25}\n```')).toEqual({
            a: 1.25,
        });
        expect(extractAnswerObject('Done: {"a": 1, "a": 2}')).toBeNull();

        const demo = makeDemoProblem();
        const { rows } = buildSubmissionRows(
            [
                {
                    id: demo.id,
                    agentStatus: "completed",
                    finalAnswer: JSON.stringify(DEMO_REFERENCE_ANSWER),
                    trace: {
                        id: demo.id,
                        conversation: [
                            { role: "user", content: demo.question },
                            { role: "assistant", content: JSON.stringify(DEMO_REFERENCE_ANSWER) },
                        ],
                    },
                },
            ],
            [demo],
        );

        const score = scoreDemoSubmissionRows(rows);
        expect(score.passed).toBe(true);

        const csv = serializeSubmissionCsv(rows, expectedRowIds([demo]));
        const parsed = parseSubmissionCsv(csv);
        expect(parsed).toEqual(rows);
        expect(validateCsvTraceRows(parsed, { demo: true })["DEMO_trace"]?.status).toBe("valid");

        const dir = mkdtempSync(join(tmpdir(), "aran-sub-"));
        try {
            const outputCsvPath = join(dir, "demo.csv");
            const conversationsPath = join(dir, "demo_run", "conversations.jsonl");
            saveRunArtifacts({ outputCsvPath, conversationsPath, problems: [demo], rows });
            const reloaded = readRunCsv(outputCsvPath, [demo]);
            expect(evaluateSavedTask(demo, reloaded).complete).toBe(true);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
