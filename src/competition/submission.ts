import { readFileSync } from "node:fs";
import { validateTrace } from "../app/evals/trace.js";
import type { AgentRunStatus, TraceEnvelope, ValidationReport } from "../app/evals/trace.js";
import { parseCsvRows, serializeCsvRows } from "../utils/csv.js";
import { atomicWriteFile } from "../utils/fs.js";
import { errorMessage, hasOwn, isPlainObject } from "../utils/guards.js";
import { extractJsonObject, strictJsonParse } from "../utils/json.js";
import { expectedRowIds, optionalFieldsForProblem } from "./problems.js";
import type { Problem } from "./problems.js";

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
      const answer = extractJsonObject(outcome.finalAnswer);
      if (answer === null) {
        if (outcome.finalAnswer !== null && outcome.finalAnswer.trim().length > 0) {
          diagStatus = "serialization_error";
          diagError = "Could not parse a valid JSON object from final answer";
        }
      } else {
        try {
          if (hasOwn(answer, "status")) {
            const keys = Object.keys(answer);
            if (keys.length !== 1 || answer["status"] !== "NOT_SOLVABLE") {
              throw new Error('A status answer must be exactly {"status":"NOT_SOLVABLE"}');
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

            const suppliedOptional = [...optionalFields].filter((field) => answerKeys.has(field));
            if (suppliedOptional.length > 0 && suppliedOptional.length !== optionalFields.size) {
              throw new Error("The optional second change must be complete or omitted");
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
          diagError = errorMessage(error);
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

export function readRunCsv(filePath: string, problems: readonly Problem[]): Record<string, string> {
  const rows = parseCsvRows(readFileSync(filePath, "utf8"));
  const expected = expectedRowIds(problems);
  const actualKeys = Object.keys(rows);
  if (actualKeys.length !== expected.length || expected.some((key) => !hasOwn(rows, key))) {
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

export function saveRunArtifacts(params: {
  readonly outputCsvPath: string;
  readonly conversationsPath: string;
  readonly problems: readonly Problem[];
  readonly rows: Readonly<Record<string, string>>;
}): void {
  const orderedIds = expectedRowIds(params.problems);
  atomicWriteFile(params.outputCsvPath, serializeCsvRows(params.rows, orderedIds));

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
