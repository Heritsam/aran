import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { scoreDemoSubmissionRows } from "./app/evals/demo-scorer.js";
import { strictJsonParse, validateCsvTraceRows } from "./app/evals/trace.js";
import { parseSubmissionCsv } from "./competition/submission.js";
import { GiuliaWorkspaceClient } from "./competition/workspace.js";
import { loadGiuliaConfig } from "./config/env.js";

function printHelp(): void {
  console.log(
    [
      "Usage: bun src/inspect.ts <command> [args]",
      "",
      "Commands:",
      "  quota                       Show remaining GiuliaAPI daily step quota and open workspaces",
      "  validate <csv> [--demo]     Validate all traces in a submission CSV against trace_contract",
      "  score-demo <csv>            Compare a demo submission CSV against the official reference answer",
      "  trace <csv> <C01|DEMO>      Inspect saved answer fields and tool call summary for one problem",
    ].join("\n"),
  );
}

function previewContent(message: object): string {
  const content: unknown = "content" in message ? message.content : null;
  if (content === null || content === undefined) {
    return "";
  }
  return (typeof content === "string" ? content : JSON.stringify(content)).slice(0, 120);
}

async function runQuota(): Promise<number> {
  const config = loadGiuliaConfig();
  const client = new GiuliaWorkspaceClient({
    baseUrl: config.giuliaBaseUrl,
    apiKey: config.giuliaApiKey,
  });

  const quota = await client.fetchQuota();
  if (!quota?.authenticated || !quota.simulation_quota) {
    console.error("Could not authenticate with GiuliaAPI /me. Check GIULIA_API_KEY.");
    return 1;
  }

  const { used, limit, remaining, unit, day } = quota.simulation_quota;
  console.log(`Quota day (UTC): ${day ?? "unknown"}`);
  console.log(`Used:            ${used ?? 0} ${unit ?? "steps"}`);
  console.log(`Limit:           ${limit ?? "unlimited"}`);
  console.log(`Remaining:       ${remaining ?? "unlimited"}`);

  const workspaces = await client.listWorkspaces();
  console.log(`Open workspaces: ${workspaces.length}`);
  for (const ws of workspaces) {
    console.log(`  - ${ws.workspace_id}`);
  }
  return 0;
}

function runValidate(csvPath: string, demo: boolean): number {
  const rows = parseSubmissionCsv(readFileSync(resolve(csvPath), "utf8"));
  const reports = validateCsvTraceRows(rows, { demo });
  console.log(JSON.stringify(reports, null, 2));
  const allValid = Object.values(reports).every((report) => report.status === "valid");
  return allValid ? 0 : 1;
}

function runScoreDemo(csvPath: string): number {
  const rows = parseSubmissionCsv(readFileSync(resolve(csvPath), "utf8"));
  const report = scoreDemoSubmissionRows(rows);
  for (const field of report.fields) {
    const errText = field.absError === null ? "missing" : field.absError.toFixed(4);
    console.log(
      `${field.passed ? "PASS" : "FAIL"} ${field.field}: expected=${field.expected} actual=${field.actual ?? "blank"} absErr=${errText}`,
    );
  }
  console.log(`Overall: ${report.passed ? "PASS" : "FAIL"} (tolerance=${report.tolerance} Mbps)`);
  return report.passed ? 0 : 1;
}

function runTraceInspect(csvPath: string, code: string): number {
  const rows = parseSubmissionCsv(readFileSync(resolve(csvPath), "utf8"));
  const status = rows[`${code}_status`];
  const traceRaw = rows[`${code}_trace`];
  if (status === undefined || traceRaw === undefined) {
    console.error(`Problem "${code}" not found in ${csvPath}`);
    return 1;
  }

  console.log(`Problem: ${code}`);
  console.log(`Status:  ${status || "(blank)"}`);
  for (const [key, value] of Object.entries(rows)) {
    if (key.startsWith(`${code}_`) && key !== `${code}_status` && key !== `${code}_trace`) {
      console.log(`  ${key.slice(code.length + 1)}: ${value || "(blank)"}`);
    }
  }

  const parsed = strictJsonParse(traceRaw);
  if (typeof parsed !== "object" || parsed === null || !("conversation" in parsed)) {
    console.log("Trace:   empty or invalid");
    return 1;
  }
  const conversation: readonly unknown[] = Array.isArray(parsed.conversation)
    ? parsed.conversation
    : [];
  console.log(`Messages: ${conversation.length}`);
  for (const [index, message] of conversation.entries()) {
    if (typeof message !== "object" || message === null) {
      continue;
    }
    const role = "role" in message ? String(message.role) : "unknown";
    if (role === "assistant" && "tool_calls" in message && Array.isArray(message.tool_calls)) {
      const names = message.tool_calls
        .map((call: unknown) =>
          typeof call === "object" &&
          call !== null &&
          "function" in call &&
          typeof call.function === "object" &&
          call.function !== null &&
          "name" in call.function
            ? String(call.function.name)
            : "?",
        )
        .join(", ");
      console.log(`  [${index}] assistant -> tools: ${names}`);
    } else if (role === "tool") {
      const id = "tool_call_id" in message ? String(message.tool_call_id) : "?";
      console.log(`  [${index}] tool (${id}): ${previewContent(message)}`);
    } else {
      console.log(`  [${index}] ${role}: ${previewContent(message)}`);
    }
  }
  return 0;
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  try {
    if (!command || command === "-h" || command === "--help") {
      printHelp();
      process.exit(0);
    }
    if (command === "quota") {
      process.exit(await runQuota());
    }
    if (command === "validate") {
      const csvPath = rest.find((arg) => !arg.startsWith("-"));
      const demo = rest.includes("--demo");
      if (!csvPath) {
        throw new Error("Usage: bun src/inspect.ts validate <csv> [--demo]");
      }
      process.exit(runValidate(csvPath, demo));
    }
    if (command === "score-demo") {
      const csvPath = rest[0];
      if (!csvPath) {
        throw new Error("Usage: bun src/inspect.ts score-demo <csv>");
      }
      process.exit(runScoreDemo(csvPath));
    }
    if (command === "trace") {
      const [csvPath, code] = rest;
      if (!csvPath || !code) {
        throw new Error("Usage: bun src/inspect.ts trace <csv> <C01|DEMO>");
      }
      process.exit(runTraceInspect(csvPath, code));
    }
    throw new Error(`Unknown inspect command "${command}". Pass --help for usage.`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
