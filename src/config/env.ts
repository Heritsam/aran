import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

export const DEFAULT_GIULIA_BASE_URL = "https://platform.giuliaapi.com";
export const DEFAULT_MODEL_BASE_URL = "https://openrouter.ai/api/v1";
export const DEFAULT_MODEL_ID = "qwen/qwen3.6-35b-a3b";

const RuntimeEnvSchema = z.object({
    giuliaApiKey: z.string().min(1, "GIULIA_API_KEY is required"),
    giuliaBaseUrl: z.url().default(DEFAULT_GIULIA_BASE_URL),
    modelApiKey: z.string().optional(),
    modelBaseUrl: z.url().default(DEFAULT_MODEL_BASE_URL),
    modelId: z.string().min(1).default(DEFAULT_MODEL_ID),
    agentSeed: z.coerce.number().int().default(42),
    agentTemperature: z.coerce.number().min(0).max(2).default(0),
    agentMaxSteps: z.coerce.number().int().positive().default(30),
});

export type RuntimeConfig = z.infer<typeof RuntimeEnvSchema>;

const GiuliaEnvSchema = z.object({
    giuliaApiKey: z.string().min(1, "GIULIA_API_KEY is required"),
    giuliaBaseUrl: z.url().default(DEFAULT_GIULIA_BASE_URL),
});

export type GiuliaConfig = z.infer<typeof GiuliaEnvSchema>;

export function loadDotEnv(cwd: string = process.cwd()): Record<string, string> {
    const loaded: Record<string, string> = {};
    for (const filename of [".env", ".env.local"]) {
        let content: string;
        try {
            content = readFileSync(resolve(cwd, filename), "utf8");
        } catch {
            continue;
        }
        for (const rawLine of content.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (line.length === 0 || line.startsWith("#")) {
                continue;
            }
            const eq = line.indexOf("=");
            if (eq <= 0) {
                continue;
            }
            const key = line.slice(0, eq).trim();
            let value = line.slice(eq + 1).trim();
            if (
                (value.startsWith('"') && value.endsWith('"')) ||
                (value.startsWith("'") && value.endsWith("'"))
            ) {
                value = value.slice(1, -1);
            }
            loaded[key] = value;
        }
    }
    return loaded;
}

function mergeEnv(
    env: Readonly<Record<string, string | undefined>>,
    cwd?: string,
): Record<string, string | undefined> {
    return { ...loadDotEnv(cwd), ...env };
}

function optionalNonEmpty(value: string | undefined): string | undefined {
    if (value === undefined) {
        return undefined;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

export function loadRuntimeConfig(
    env: Readonly<Record<string, string | undefined>> = process.env,
    cwd?: string,
): RuntimeConfig {
    const merged = mergeEnv(env, cwd);
    const modelBaseUrl =
        optionalNonEmpty(merged["MODEL_BASE_URL"]) ?? optionalNonEmpty(merged["OPENAI_BASE_URL"]);
    const modelApiKey =
        optionalNonEmpty(merged["MODEL_API_KEY"]) ?? optionalNonEmpty(merged["OPENROUTER_API_KEY"]);

    return RuntimeEnvSchema.parse({
        giuliaApiKey: optionalNonEmpty(merged["GIULIA_API_KEY"]),
        giuliaBaseUrl: optionalNonEmpty(merged["GIULIA_BASE_URL"]),
        modelApiKey,
        modelBaseUrl,
        modelId: optionalNonEmpty(merged["MODEL_ID"]),
        agentSeed: optionalNonEmpty(merged["AGENT_SEED"]),
        agentTemperature: optionalNonEmpty(merged["AGENT_TEMPERATURE"]),
        agentMaxSteps: optionalNonEmpty(merged["AGENT_MAX_STEPS"]),
    });
}

export function loadGiuliaConfig(
    env: Readonly<Record<string, string | undefined>> = process.env,
    cwd?: string,
): GiuliaConfig {
    const merged = mergeEnv(env, cwd);
    return GiuliaEnvSchema.parse({
        giuliaApiKey: optionalNonEmpty(merged["GIULIA_API_KEY"]),
        giuliaBaseUrl: optionalNonEmpty(merged["GIULIA_BASE_URL"]),
    });
}

export function loadHfToken(
    env: Readonly<Record<string, string | undefined>> = process.env,
    cwd?: string,
): string | undefined {
    const merged = mergeEnv(env, cwd);
    return optionalNonEmpty(merged["HF_TOKEN"]);
}
