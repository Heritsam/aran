import { randomUUID } from "node:crypto";
import {
    mkdirSync,
    openSync,
    fsyncSync,
    closeSync,
    writeSync,
    renameSync,
    unlinkSync,
    readFileSync,
} from "node:fs";
import { dirname, join, basename } from "node:path";
import { expectedRowIds, optionalFieldsForProblem, type Problem } from "./problems.js";
import {
    strictJsonParse,
    validateTrace,
    type AgentRunStatus,
    type TraceEnvelope,
    type ValidationReport,
} from "../app/evals/trace.js";

export interface ProblemExecutionOutcome {
    readonly id: string;
    readonly agentStatus: AgentRunStatus;
    readonly agentError?: string;
    readonly finalAnswer: string | null;
    readonly trace: TraceEnvelope;
}

export type AnswerDiagnosticStatus =
    | "answered"
    | "not_solvable"
    | "unanswered"
    | "serialization_error";

export interface SubmissionDiagnostic {
    readonly id: string;
    readonly submissionId: string;
    readonly status: AnswerDiagnosticStatus;
    readonly error?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatScalarAnswer(value: unknown): string {
    if (typeof value === "string") {
        if (value.trim().length === 0) {
            throw new Error("Answer values must not be blank");
        }
        return value;
    }
    if (typeof value === "number") {
        if (!Number.isFinite(value)) {
            throw new Error("Answer values must be finite");
        }
        return JSON.stringify(value);
    }
    throw new Error("Answer values must be scalar strings or finite numbers");
}

function scanBalancedJsonObjects(text: string): readonly string[] {
    const slices: string[] = [];
    for (let start = 0; start < text.length; start += 1) {
        if (text[start] !== "{") {
            continue;
        }
        let depth = 0;
        let inString = false;
        let escaped = false;
        for (let end = start; end < text.length; end += 1) {
            const ch = text[end];
            if (inString) {
                if (escaped) {
                    escaped = false;
                } else if (ch === "\\") {
                    escaped = true;
                } else if (ch === '"') {
                    inString = false;
                }
                continue;
            }
            if (ch === '"') {
                inString = true;
            } else if (ch === "{") {
                depth += 1;
            } else if (ch === "}") {
                depth -= 1;
                if (depth === 0) {
                    slices.push(text.slice(start, end + 1));
                    break;
                }
            }
        }
    }
    return slices;
}

export function extractAnswerObject(
    text: string | null | undefined,
): Record<string, unknown> | null {
    if (typeof text !== "string" || text.trim().length === 0) {
        return null;
    }
    const candidates: string[] = [text.trim()];
    for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
        if (match[1]) {
            candidates.push(match[1].trim());
        }
    }
    for (const candidate of candidates) {
        try {
            const parsed = strictJsonParse(candidate);
            if (isPlainObject(parsed)) {
                return parsed;
            }
        } catch {
            continue;
        }
    }
    for (const candidate of scanBalancedJsonObjects(text)) {
        try {
            const parsed = strictJsonParse(candidate);
            if (isPlainObject(parsed)) {
                return parsed;
            }
        } catch {
            continue;
        }
    }
    return null;
}

export function buildSubmissionRows(
    outcomes: readonly ProblemExecutionOutcome[],
    problems: readonly Problem[],
): {
    readonly rows: Record<string, string>;
    readonly diagnostics: readonly SubmissionDiagnostic[];
} {
    const known = new Set<string>(problems.map((problem) => problem.id));
    const indexed = new Map<string, ProblemExecutionOutcome>();
    for (const outcome of outcomes) {
        if (!known.has(outcome.id)) {
            throw new Error(`Unknown result problem ID: ${outcome.id}`);
        }
        if (indexed.has(outcome.id)) {
            throw new Error(`Duplicate result problem ID: ${outcome.id}`);
        }
        indexed.set(outcome.id, outcome);
    }

    const rows: Record<string, string> = {};
    const diagnostics: SubmissionDiagnostic[] = [];

    for (const problem of problems) {
        const code = problem.submission_id;
        const values: Record<string, string> = { status: "" };
        for (const field of problem.output_fields) {
            values[field] = "";
        }

        const outcome = indexed.get(problem.id);
        let diagStatus: AnswerDiagnosticStatus = "unanswered";
        let diagError: string | undefined;

        if (outcome && outcome.agentStatus !== "completed") {
            diagError = outcome.agentError ?? "The agent did not complete the task";
        } else if (outcome) {
            const answer = extractAnswerObject(outcome.finalAnswer);
            if (answer === null) {
                if (outcome.finalAnswer !== null && outcome.finalAnswer.trim().length > 0) {
                    diagStatus = "serialization_error";
                    diagError = "Could not parse a valid JSON object from final answer";
                }
            } else {
                try {
                    if (Object.prototype.hasOwnProperty.call(answer, "status")) {
                        const keys = Object.keys(answer);
                        if (keys.length !== 1 || answer["status"] !== "NOT_SOLVABLE") {
                            throw new Error(
                                'A status answer must be exactly {"status":"NOT_SOLVABLE"}',
                            );
                        }
                        values["status"] = "NOT_SOLVABLE";
                        diagStatus = "not_solvable";
                    } else {
                        const expectedFields = new Set(problem.output_fields);
                        const optionalFields = optionalFieldsForProblem(problem);
                        const answerKeys = new Set(Object.keys(answer));

                        const missing = problem.output_fields.filter(
                            (field) => !optionalFields.has(field) && !answerKeys.has(field),
                        );
                        const extra = [...answerKeys].filter((key) => !expectedFields.has(key));
                        if (missing.length > 0 || extra.length > 0) {
                            throw new Error(
                                `Answer fields disagree: missing=${JSON.stringify(missing.toSorted())}, extra=${JSON.stringify(extra.toSorted())}`,
                            );
                        }

                        const suppliedOptional = [...optionalFields].filter((field) =>
                            answerKeys.has(field),
                        );
                        if (
                            suppliedOptional.length > 0 &&
                            suppliedOptional.length !== optionalFields.size
                        ) {
                            throw new Error(
                                "The optional second change must be complete or omitted",
                            );
                        }

                        for (const [field, value] of Object.entries(answer)) {
                            values[field] = formatScalarAnswer(value);
                        }
                        values["status"] = "ANSWERED";
                        diagStatus = "answered";
                    }
                } catch (error) {
                    for (const key of Object.keys(values)) {
                        values[key] = "";
                    }
                    diagStatus = "serialization_error";
                    diagError = error instanceof Error ? error.message : String(error);
                }
            }
        }

        rows[`${code}_status`] = values["status"] ?? "";
        for (const field of problem.output_fields) {
            rows[`${code}_${field}`] = values[field] ?? "";
        }
        diagnostics.push({
            id: problem.id,
            submissionId: code,
            status: diagStatus,
            ...(diagError !== undefined ? { error: diagError } : {}),
        });
    }

    for (const problem of problems) {
        const outcome = indexed.get(problem.id);
        const traceEnvelope: TraceEnvelope = outcome?.trace ?? { id: problem.id, conversation: [] };
        rows[`${problem.submission_id}_trace`] = JSON.stringify(traceEnvelope);
    }

    return { rows, diagnostics };
}

function escapeCsvCell(value: string): string {
    if (/[",\r\n]/.test(value)) {
        return `"${value.replaceAll('"', '""')}"`;
    }
    return value;
}

export function serializeSubmissionCsv(
    rows: Readonly<Record<string, string>>,
    orderedIds?: readonly string[],
): string {
    const keys = orderedIds ?? Object.keys(rows);
    const lines = ["ID,Value"];
    for (const key of keys) {
        const value = rows[key] ?? "";
        lines.push(`${escapeCsvCell(key)},${escapeCsvCell(value)}`);
    }
    return `${lines.join("\n")}\n`;
}

export function parseSubmissionCsv(text: string): Record<string, string> {
    const normalized = text.replace(/^\uFEFF/, "");
    const records: string[][] = [];
    let row: string[] = [];
    let cell = "";
    let inQuotes = false;

    for (let i = 0; i < normalized.length; i += 1) {
        const ch = normalized[i];
        if (inQuotes) {
            if (ch === '"') {
                if (normalized[i + 1] === '"') {
                    cell += '"';
                    i += 1;
                } else {
                    inQuotes = false;
                }
            } else {
                cell += ch;
            }
            continue;
        }
        if (ch === '"') {
            if (cell.length !== 0) {
                throw new Error("Unexpected quote inside unquoted CSV field");
            }
            inQuotes = true;
        } else if (ch === ",") {
            row.push(cell);
            cell = "";
        } else if (ch === "\n" || ch === "\r") {
            if (ch === "\r" && normalized[i + 1] === "\n") {
                i += 1;
            }
            row.push(cell);
            cell = "";
            records.push(row);
            row = [];
        } else {
            cell += ch;
        }
    }

    if (inQuotes) {
        throw new Error("Unterminated quoted CSV field");
    }
    if (cell.length > 0 || row.length > 0) {
        row.push(cell);
        records.push(row);
    }

    const header = records[0];
    if (!header || header.length !== 2 || header[0] !== "ID" || header[1] !== "Value") {
        throw new Error("Expected CSV columns ID,Value");
    }

    const result: Record<string, string> = {};
    for (let idx = 1; idx < records.length; idx += 1) {
        const record = records[idx];
        if (!record || record.length !== 2) {
            throw new Error(`Invalid CSV row at line ${idx + 1}`);
        }
        const id = record[0];
        const value = record[1];
        if (
            id === undefined ||
            value === undefined ||
            Object.prototype.hasOwnProperty.call(result, id)
        ) {
            throw new Error(`Invalid or duplicate CSV row ID at line ${idx + 1}`);
        }
        result[id] = value;
    }
    return result;
}

export function readRunCsv(filePath: string, problems: readonly Problem[]): Record<string, string> {
    const rows = parseSubmissionCsv(readFileSync(filePath, "utf8"));
    const expected = expectedRowIds(problems);
    const actualKeys = Object.keys(rows);
    if (
        actualKeys.length !== expected.length ||
        expected.some((key) => !Object.prototype.hasOwnProperty.call(rows, key))
    ) {
        throw new Error("CSV rows do not match the problem dataset");
    }
    const ordered: Record<string, string> = {};
    for (const key of expected) {
        ordered[key] = rows[key] ?? "";
    }
    return ordered;
}

export function evaluateSavedTask(
    problem: Problem,
    rows: Readonly<Record<string, string>>,
): {
    readonly complete: boolean;
    readonly trace: unknown;
    readonly validation: ValidationReport;
} {
    const code = problem.submission_id;
    const status = rows[`${code}_status`] ?? "";
    const optional = optionalFieldsForProblem(problem);
    const fields: Record<string, string> = {};
    for (const name of problem.output_fields) {
        fields[name] = (rows[`${code}_${name}`] ?? "").trim();
    }

    const anyFieldPresent = Object.values(fields).some((value) => value.length > 0);
    const requiredComplete = problem.output_fields
        .filter((name) => !optional.has(name))
        .every((name) => (fields[name] ?? "").length > 0);
    const optionalValues = [...optional].map((name) => (fields[name] ?? "").length > 0);
    const optionalValid =
        optional.size === 0 ||
        optionalValues.every(Boolean) ||
        optionalValues.every((present) => !present);

    const answerValid =
        (status === "NOT_SOLVABLE" && !anyFieldPresent) ||
        (status === "ANSWERED" && requiredComplete && optionalValid);

    let trace: unknown = null;
    try {
        trace = strictJsonParse(rows[`${code}_trace`] ?? "");
    } catch {
        trace = null;
    }
    const validation = validateTrace(trace, { expectedId: problem.id });
    return {
        complete: answerValid && validation.status === "valid",
        trace,
        validation,
    };
}

export function atomicWriteFile(filePath: string, text: string): void {
    mkdirSync(dirname(filePath), { recursive: true });
    const tempPath = join(dirname(filePath), `${basename(filePath)}.${randomUUID()}.tmp`);
    try {
        const fd = openSync(tempPath, "w");
        try {
            writeSync(fd, text, undefined, "utf8");
            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }
        renameSync(tempPath, filePath);
    } finally {
        try {
            unlinkSync(tempPath);
        } catch {
            // File already renamed into place.
        }
    }
}

export function saveRunArtifacts(params: {
    readonly outputCsvPath: string;
    readonly conversationsPath: string;
    readonly problems: readonly Problem[];
    readonly rows: Readonly<Record<string, string>>;
}): void {
    const orderedIds = expectedRowIds(params.problems);
    atomicWriteFile(params.outputCsvPath, serializeSubmissionCsv(params.rows, orderedIds));

    const lines: string[] = [];
    for (const problem of params.problems) {
        const { trace } = evaluateSavedTask(problem, params.rows);
        if (
            isPlainObject(trace) &&
            Array.isArray(trace["conversation"]) &&
            trace["conversation"].length > 0
        ) {
            lines.push(JSON.stringify(trace));
        }
    }
    atomicWriteFile(params.conversationsPath, lines.length > 0 ? `${lines.join("\n")}\n` : "");
}
