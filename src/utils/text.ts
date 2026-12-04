import { isPlainObject } from "./guards.js";

export function stripBom(text: string): string {
  return text.replace(/^\uFEFF/, "");
}

export function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}

export function redactString(text: string, secrets: readonly (string | undefined)[]): string {
  let redacted = text;
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      redacted = redacted.split(secret).join("[redacted]");
    }
  }
  return redacted;
}

export function redactSecrets(value: unknown, secrets: readonly (string | undefined)[]): unknown {
  const active = secrets.filter((secret): secret is string => Boolean(secret && secret.length > 0));
  if (typeof value === "string") {
    return redactString(value, active);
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
      const cleanKey = redactString(key, active);
      output[cleanKey] = redactSecrets(item, active);
    }
    return output;
  }
  return value;
}
