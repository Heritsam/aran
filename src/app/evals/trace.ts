export type TraceRole = "system" | "user" | "assistant" | "tool";
export type AgentRunStatus = "completed" | "failed" | "timeout" | "killed";

export interface TraceToolCall {
    readonly id: string;
    readonly type: "function";
    readonly function: {
        readonly name: string;
        readonly arguments: string;
    };
}

export interface SystemTraceMessage {
    readonly role: "system";
    readonly content: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface UserTraceMessage {
    readonly role: "user";
    readonly content: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface AssistantTraceMessage {
    readonly role: "assistant";
    readonly content: string | null;
    readonly tool_calls?: readonly [TraceToolCall, ...TraceToolCall[]];
    readonly reasoning_content?: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ToolTraceMessage {
    readonly role: "tool";
    readonly tool_call_id: string;
    readonly content: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
}

export type TraceMessage =
    | SystemTraceMessage
    | UserTraceMessage
    | AssistantTraceMessage
    | ToolTraceMessage;

export interface TraceEnvelope {
    readonly id: string;
    readonly conversation: readonly TraceMessage[];
}

export type TraceValidationStatus = "valid" | "missing" | "invalid";

export interface ValidationReport {
    readonly status: TraceValidationStatus;
    readonly errors: readonly string[];
}

const VALID_ROLES = new Set<string>(["system", "user", "assistant", "tool"]);
const VALID_STATUSES = new Set<string>(["completed", "failed", "timeout", "killed"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

function isFiniteJsonValue(value: unknown): boolean {
    if (value === null || typeof value === "string" || typeof value === "boolean") {
        return true;
    }
    if (typeof value === "number") {
        return Number.isFinite(value);
    }
    if (Array.isArray(value)) {
        return value.every(isFiniteJsonValue);
    }
    if (isPlainObject(value)) {
        return Object.values(value).every(isFiniteJsonValue);
    }
    return false;
}

function assertUniqueJsonKeys(text: string): void {
    let i = 0;
    const len = text.length;

    const skipWhitespace = (): void => {
        while (
            i < len &&
            (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")
        ) {
            i += 1;
        }
    };

    const parseString = (): string => {
        const start = i;
        i += 1;
        while (i < len) {
            const ch = text[i];
            if (ch === "\\") {
                i += 2;
                continue;
            }
            if (ch === '"') {
                i += 1;
                const parsed: unknown = JSON.parse(text.slice(start, i));
                if (typeof parsed !== "string") {
                    throw new SyntaxError("Invalid JSON string");
                }
                return parsed;
            }
            i += 1;
        }
        throw new SyntaxError("Unterminated JSON string");
    };

    const parseValue = (): void => {
        skipWhitespace();
        const ch = text[i];
        if (ch === "{") {
            i += 1;
            skipWhitespace();
            const keys = new Set<string>();
            if (text[i] === "}") {
                i += 1;
                return;
            }
            while (i < len) {
                skipWhitespace();
                if (text[i] !== '"') {
                    throw new SyntaxError("Expected string key");
                }
                const key = parseString();
                if (keys.has(key)) {
                    throw new SyntaxError(`Duplicate JSON field: ${key}`);
                }
                keys.add(key);
                skipWhitespace();
                if (text[i] !== ":") {
                    throw new SyntaxError("Expected colon");
                }
                i += 1;
                parseValue();
                skipWhitespace();
                if (text[i] === ",") {
                    i += 1;
                    continue;
                }
                if (text[i] === "}") {
                    i += 1;
                    return;
                }
                throw new SyntaxError("Expected comma or closing brace");
            }
            throw new SyntaxError("Unterminated JSON object");
        }
        if (ch === "[") {
            i += 1;
            skipWhitespace();
            if (text[i] === "]") {
                i += 1;
                return;
            }
            while (i < len) {
                parseValue();
                skipWhitespace();
                if (text[i] === ",") {
                    i += 1;
                    continue;
                }
                if (text[i] === "]") {
                    i += 1;
                    return;
                }
                throw new SyntaxError("Expected comma or closing bracket");
            }
            throw new SyntaxError("Unterminated JSON array");
        }
        if (ch === '"') {
            parseString();
            return;
        }
        while (
            i < len &&
            text[i] !== "," &&
            text[i] !== "}" &&
            text[i] !== "]" &&
            text[i] !== " " &&
            text[i] !== "\t" &&
            text[i] !== "\n" &&
            text[i] !== "\r"
        ) {
            i += 1;
        }
    };

    parseValue();
}

export function strictJsonParse(text: string): unknown {
    const parsed: unknown = JSON.parse(text);
    assertUniqueJsonKeys(text);
    if (!isFiniteJsonValue(parsed)) {
        throw new SyntaxError("Non-finite JSON number");
    }
    return parsed;
}

function pushFormatError(errors: string[], path: string, reason: string): void {
    errors.push(`invalid trace format: ${path}: ${reason}`);
}

function validateCalls(calls: readonly unknown[], path: string, errors: string[]): void {
    calls.forEach((call, index) => {
        const callPath = `${path}.tool_calls[${index}]`;
        if (!isPlainObject(call)) {
            pushFormatError(errors, callPath, "expected an object");
            return;
        }
        if (!isNonEmptyString(call["id"])) {
            pushFormatError(errors, `${callPath}.id`, "expected a nonempty string");
        }
        if (call["type"] !== "function") {
            pushFormatError(errors, `${callPath}.type`, "expected function");
        }
        const fn = call["function"];
        if (!isPlainObject(fn)) {
            pushFormatError(errors, `${callPath}.function`, "expected an object");
            return;
        }
        if (!isNonEmptyString(fn["name"])) {
            pushFormatError(errors, `${callPath}.function.name`, "expected a nonempty string");
        }
        if (typeof fn["arguments"] !== "string") {
            pushFormatError(
                errors,
                `${callPath}.function.arguments`,
                "expected a JSON-encoded string",
            );
        }
    });
}

function validateMessage(message: Record<string, unknown>, path: string, errors: string[]): void {
    const role = message["role"];
    if (typeof role !== "string" || !VALID_ROLES.has(role)) {
        pushFormatError(errors, `${path}.role`, "expected system, user, assistant or tool");
    }
    const hasContent = Object.prototype.hasOwnProperty.call(message, "content");
    const content = message["content"];
    if (!hasContent || !(content === null || typeof content === "string")) {
        pushFormatError(errors, `${path}.content`, "expected a string or null");
    } else if (content === null && role !== "assistant") {
        pushFormatError(errors, `${path}.content`, "null is only allowed for assistant messages");
    }

    if (
        Object.prototype.hasOwnProperty.call(message, "metadata") &&
        !isPlainObject(message["metadata"])
    ) {
        pushFormatError(errors, `${path}.metadata`, "expected an object");
    }
    if (
        Object.prototype.hasOwnProperty.call(message, "reasoning_content") &&
        typeof message["reasoning_content"] !== "string"
    ) {
        pushFormatError(errors, `${path}.reasoning_content`, "expected a string");
    }

    if (role === "tool") {
        if (!isNonEmptyString(message["tool_call_id"])) {
            pushFormatError(errors, `${path}.tool_call_id`, "expected a nonempty string");
        }
        if (typeof content !== "string") {
            pushFormatError(errors, `${path}.content`, "tool responses must be strings");
        }
    } else if (Object.prototype.hasOwnProperty.call(message, "tool_call_id")) {
        pushFormatError(errors, `${path}.tool_call_id`, "only allowed on tool messages");
    }

    if (Object.prototype.hasOwnProperty.call(message, "tool_calls")) {
        const calls = message["tool_calls"];
        if (role !== "assistant" || !Array.isArray(calls) || calls.length === 0) {
            pushFormatError(
                errors,
                `${path}.tool_calls`,
                "expected a nonempty array on an assistant message",
            );
        } else {
            validateCalls(calls, path, errors);
        }
    }
}

export function validateConversation(messages: unknown): ValidationReport {
    if (
        messages === null ||
        messages === undefined ||
        (Array.isArray(messages) && messages.length === 0)
    ) {
        return { status: "missing", errors: ["trace not included"] };
    }
    if (!Array.isArray(messages)) {
        return {
            status: "invalid",
            errors: ["invalid trace format: conversation: expected an array"],
        };
    }
    const errors: string[] = [];
    messages.forEach((message, index) => {
        const path = `conversation[${index}]`;
        if (isPlainObject(message)) {
            validateMessage(message, path, errors);
        } else {
            pushFormatError(errors, path, "expected an object");
        }
    });
    if (!isFiniteJsonValue(messages)) {
        pushFormatError(
            errors,
            "conversation",
            "all fields must be finite JSON-serializable values",
        );
    }
    return { status: errors.length === 0 ? "valid" : "invalid", errors };
}

export function validateTrace(
    trace: unknown,
    options?: { readonly expectedId?: string },
): ValidationReport {
    if (!isPlainObject(trace)) {
        return {
            status: "invalid",
            errors: ["invalid trace format: expected an object with id and conversation"],
        };
    }
    const base = validateConversation(trace["conversation"]);
    const errors = [...base.errors];
    const id = trace["id"];
    let status: TraceValidationStatus = base.status;
    if (!isNonEmptyString(id) || (options?.expectedId !== undefined && id !== options.expectedId)) {
        status = "invalid";
        pushFormatError(errors, "id", "missing or incorrect problem ID");
    }
    return { status, errors };
}

export function validateAgentResult(result: unknown): ValidationReport {
    if (!isPlainObject(result)) {
        return { status: "invalid", errors: ["invalid result: expected an object"] };
    }
    const base = validateConversation(result["conversation"]);
    const errors = [...base.errors];
    const status = Object.prototype.hasOwnProperty.call(result, "status")
        ? result["status"]
        : "completed";
    if (typeof status !== "string" || !VALID_STATUSES.has(status)) {
        errors.push("invalid result: status: expected completed, failed, timeout or killed");
    }
    const finalAnswer = result["final_answer"];
    if (
        Object.prototype.hasOwnProperty.call(result, "final_answer") &&
        finalAnswer !== null &&
        typeof finalAnswer !== "string"
    ) {
        errors.push("invalid result: final_answer: incorrect type");
    }
    if (
        Object.prototype.hasOwnProperty.call(result, "metrics") &&
        !isPlainObject(result["metrics"])
    ) {
        errors.push("invalid result: metrics: incorrect type");
    }
    const errField = result["error"];
    if (
        Object.prototype.hasOwnProperty.call(result, "error") &&
        errField !== null &&
        typeof errField !== "string"
    ) {
        errors.push("invalid result: error: incorrect type");
    }
    if (status === "completed" && typeof finalAnswer !== "string") {
        errors.push("invalid result: completed agents must return a string final_answer");
    }
    const hasResultError = errors.some((entry) => entry.startsWith("invalid result:"));
    return {
        status: hasResultError ? "invalid" : base.status,
        errors,
    };
}

export function expectedChallengeTraces(): Readonly<Record<string, string>> {
    const map: Record<string, string> = {};
    for (let n = 1; n <= 20; n += 1) {
        const suffix = String(n).padStart(2, "0");
        map[`C${suffix}_trace`] = `ran_challenge_c${suffix}`;
    }
    return map;
}

export function validateCsvTraceRows(
    rows: Readonly<Record<string, string>>,
    options: { readonly demo: boolean },
): Readonly<Record<string, ValidationReport>> {
    const expected: Readonly<Record<string, string>> = options.demo
        ? { DEMO_trace: "ran_challenge_demo" }
        : expectedChallengeTraces();

    for (const key of Object.keys(rows)) {
        if (key.endsWith("_trace") && !Object.prototype.hasOwnProperty.call(expected, key)) {
            throw new Error(`Unknown trace row ID: ${key}`);
        }
    }

    const reports: Record<string, ValidationReport> = {};
    for (const [key, identifier] of Object.entries(expected)) {
        const text = (rows[key] ?? "").trim();
        if (text.length === 0) {
            reports[key] = { status: "missing", errors: ["trace not included"] };
            continue;
        }
        try {
            const parsed = strictJsonParse(text);
            reports[key] = validateTrace(parsed, { expectedId: identifier });
        } catch {
            reports[key] = { status: "invalid", errors: ["invalid trace JSON"] };
        }
    }
    return reports;
}

export function redactSecrets(value: unknown, secrets: readonly (string | undefined)[]): unknown {
    const active = secrets.filter((secret): secret is string =>
        Boolean(secret && secret.length > 0),
    );
    if (typeof value === "string") {
        let redacted = value;
        for (const secret of active) {
            redacted = redacted.split(secret).join("[redacted]");
        }
        return redacted;
    }
    if (typeof value === "number") {
        return Number.isFinite(value) ? value : null;
    }
    if (Array.isArray(value)) {
        return value.map((item) => redactSecrets(item, active));
    }
    if (isPlainObject(value)) {
        const output: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(value)) {
            const cleanKey = String(redactSecrets(key, active));
            output[cleanKey] = redactSecrets(item, active);
        }
        return output;
    }
    return value;
}
