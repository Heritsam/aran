import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { strictJsonParse } from "../app/evals/trace.js";

const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const ProblemIdSchema = z.string().trim().regex(SAFE_ID_PATTERN).brand<"ProblemId">();
export type ProblemId = z.infer<typeof ProblemIdSchema>;

export const SubmissionIdSchema = z
    .string()
    .trim()
    .regex(/^(?:DEMO|C(?:0[1-9]|1[0-9]|20))$/)
    .brand<"SubmissionId">();
export type SubmissionId = z.infer<typeof SubmissionIdSchema>;

export const ProblemSchema = z
    .object({
        id: ProblemIdSchema,
        submission_id: SubmissionIdSchema,
        question: z.string().trim().min(1),
        max_runs: z.number().int().positive(),
        output_fields: z.array(z.string().trim().min(1)).min(1),
    })
    .strict();

export type Problem = z.infer<typeof ProblemSchema>;

export const CHALLENGE_PROBLEM_COUNT = 20;
export const DEMO_PROBLEM_ID = "ran_challenge_demo";

export function validateProblems(
    raw: unknown,
    options: { readonly demo: boolean },
): readonly Problem[] {
    const problems = z.array(ProblemSchema).min(1).parse(raw);

    const seenIds = new Set<string>();
    const seenSubmissionIds = new Set<string>();
    for (const problem of problems) {
        if (seenIds.has(problem.id)) {
            throw new Error(`Duplicate problem id "${problem.id}"`);
        }
        seenIds.add(problem.id);

        if (seenSubmissionIds.has(problem.submission_id)) {
            throw new Error(`Duplicate submission_id "${problem.submission_id}"`);
        }
        seenSubmissionIds.add(problem.submission_id);

        const seenFields = new Set<string>();
        for (const field of problem.output_fields) {
            if (field === "status" || field === "trace") {
                throw new Error(
                    `Reserved output field "${field}" in problem "${problem.submission_id}"`,
                );
            }
            if (seenFields.has(field)) {
                throw new Error(
                    `Duplicate output field "${field}" in problem "${problem.submission_id}"`,
                );
            }
            seenFields.add(field);
        }
    }

    if (options.demo) {
        const first = problems[0];
        if (
            problems.length !== 1 ||
            !first ||
            first.id !== DEMO_PROBLEM_ID ||
            first.submission_id !== "DEMO"
        ) {
            throw new Error(
                "Demo dataset must contain exactly one problem with id ran_challenge_demo and submission_id DEMO",
            );
        }
    } else if (problems.length !== CHALLENGE_PROBLEM_COUNT) {
        throw new Error(
            `Challenge dataset must contain ${CHALLENGE_PROBLEM_COUNT} problems, found ${problems.length}`,
        );
    }

    return problems;
}

export function loadProblems(
    filePath: string,
    options: { readonly demo: boolean },
): readonly Problem[] {
    const text = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    return validateProblems(strictJsonParse(text), options);
}

export function datasetFingerprint(filePath: string): string {
    const bytes = readFileSync(filePath);
    return createHash("sha256").update(bytes).digest("hex");
}

export function workspaceProfileId(problem: Problem): string | null {
    return problem.id === DEMO_PROBLEM_ID ? null : problem.id;
}

export function optionalFieldsForProblem(problem: Problem): ReadonlySet<string> {
    if (problem.submission_id !== "C19") {
        return new Set();
    }
    return new Set(problem.output_fields.filter((field) => field.startsWith("change_2_")));
}

export function requiredRowIds(problems: readonly Problem[]): readonly string[] {
    const ids: string[] = [];
    for (const problem of problems) {
        ids.push(`${problem.submission_id}_status`);
        for (const field of problem.output_fields) {
            ids.push(`${problem.submission_id}_${field}`);
        }
    }
    return ids;
}

export function expectedRowIds(problems: readonly Problem[]): readonly string[] {
    return [...requiredRowIds(problems), ...problems.map((p) => `${p.submission_id}_trace`)];
}

export function selectProblems(
    problems: readonly Problem[],
    selection?: readonly string[],
): readonly Problem[] {
    if (!selection || selection.length === 0) {
        return problems;
    }
    const byCode = new Map<string, Problem>(
        problems.map((problem) => [problem.submission_id, problem]),
    );
    const seen = new Set<string>();
    const selected: Problem[] = [];
    for (const code of selection) {
        const found = byCode.get(code);
        if (!found || seen.has(code)) {
            throw new Error(
                `Select unique problem IDs from: ${Array.from(byCode.keys()).join(", ")}`,
            );
        }
        seen.add(code);
        selected.push(found);
    }
    return selected;
}
