import { isPlainObject } from "./guards.js";

export function isFiniteJsonValue(value: unknown): boolean {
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

export function extractJsonObject(text: string | null | undefined): Record<string, unknown> | null {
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

export function safeJsonStringify(value: unknown, fallback: string = "null"): string {
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value ?? null);
  } catch {
    return fallback === "string" ? String(value) : fallback;
  }
}
