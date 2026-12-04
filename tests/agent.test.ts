import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAgent } from "../src/app/agents/registry.js";
import { validateAgentResult, validateConversation } from "../src/app/evals/trace.js";
import { validateProblems, workspaceProfileId } from "../src/competition/problems.js";
import type { Problem } from "../src/competition/problems.js";
import { GiuliaWorkspaceClient } from "../src/competition/workspace.js";
import { executeRun } from "../src/run.js";

interface ActiveServer {
  stop(closeActiveConnections?: boolean): void;
}

const servers: ActiveServer[] = [];

afterEach(() => {
  while (servers.length > 0) {
    servers.pop()?.stop(true);
  }
});

function makeDemoProblem(maxRuns: number = 1): Problem {
  const list = validateProblems(
    [
      {
        id: "ran_challenge_demo",
        submission_id: "DEMO",
        question: "Run baseline and return throughput.",
        max_runs: maxRuns,
        output_fields: ["baseline_mean_throughput_Mbps"],
      },
    ],
    { demo: true },
  );
  const first = list[0];
  if (!first) {
    throw new Error("Expected demo problem");
  }
  return first;
}

interface WorkspaceRecord {
  readonly max_runs: number;
  readonly profile_id: string | null;
}

interface McpCall {
  readonly method: string;
  readonly toolName?: string;
  readonly workspaceHeader: string | null;
}

interface SeenRequest {
  readonly model: string;
  readonly seed: number | undefined;
  readonly temperature: number | undefined;
  readonly toolNames: string[];
}

interface MockGiuliaServer {
  readonly baseUrl: string;
  readonly workspaces: Map<string, WorkspaceRecord>;
  readonly mcpCalls: McpCall[];
}

interface MockOpenRouterServer {
  readonly baseUrl: string;
  readonly seenRequests: SeenRequest[];
}

function startMockGiuliaServer(options?: {
  readonly delayRunMs?: number;
  readonly delayListToolsMs?: number;
}): MockGiuliaServer {
  const workspaces = new Map<string, WorkspaceRecord>();
  const mcpCalls: McpCall[] = [];
  let workspaceCounter = 0;

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const apiKey = req.headers.get("x-api-key");
      if (apiKey !== "giulia-secret-key") {
        return Response.json({ detail: "Invalid key" }, { status: 401 });
      }

      if (req.method === "GET" && url.pathname === "/me") {
        return Response.json({
          authenticated: true,
          simulation_quota: {
            used: 5,
            limit: 100,
            remaining: 95,
            unit: "steps",
            day: "2026-12-05",
          },
        });
      }

      if (req.method === "GET" && url.pathname === "/api/workspaces") {
        return Response.json({
          workspaces: [...workspaces.keys()].map((id) => ({ workspace_id: id })),
        });
      }

      if (req.method === "POST" && url.pathname === "/api/create_workspace") {
        const body = (await req.json()) as {
          readonly max_runs: number;
          readonly profile_id?: string;
        };
        workspaceCounter += 1;
        const workspaceId = `ws_${workspaceCounter}`;
        workspaces.set(workspaceId, {
          max_runs: body.max_runs,
          profile_id: body.profile_id ?? null,
        });
        return Response.json({ workspace_id: workspaceId });
      }

      if (url.pathname.startsWith("/api/workspaces/")) {
        const id = url.pathname.slice("/api/workspaces/".length);
        if (req.method === "GET") {
          const entry = workspaces.get(id);
          return entry
            ? Response.json({ workspace_id: id, max_runs: entry.max_runs })
            : new Response("Not found", { status: 404 });
        }
        if (req.method === "DELETE") {
          workspaces.delete(id);
          return Response.json({ deleted: true });
        }
      }

      if (req.method === "POST" && url.pathname === "/mcp") {
        const workspaceHeader = req.headers.get("x-workspace-id");
        const rpc = (await req.json()) as {
          readonly jsonrpc: "2.0";
          readonly id?: number | string;
          readonly method: string;
          readonly params?: {
            readonly name?: string;
            readonly arguments?: Record<string, unknown>;
          };
        };

        if (rpc.method === "initialize") {
          mcpCalls.push({ method: rpc.method, workspaceHeader });
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: "mock-giulia", version: "1.0.0" },
              },
            }),
            {
              headers: {
                "Content-Type": "application/json",
                "Mcp-Session-Id": "sess_mock_1",
              },
            },
          );
        }

        if (rpc.method === "notifications/initialized") {
          mcpCalls.push({ method: rpc.method, workspaceHeader });
          return new Response(null, { status: 202 });
        }

        if (rpc.method === "tools/list") {
          mcpCalls.push({ method: rpc.method, workspaceHeader });
          if (options?.delayListToolsMs) {
            await Bun.sleep(options.delayListToolsMs);
          }
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                {
                  name: "create_simulation",
                  description: "Create a simulation",
                  inputSchema: {
                    type: "object",
                    properties: { scenario_model: { type: "string" } },
                    required: ["scenario_model"],
                  },
                },
                {
                  name: "run_simulation",
                  description: "Run a simulation",
                  inputSchema: {
                    type: "object",
                    properties: { sim_id: { type: "string" } },
                    required: ["sim_id"],
                  },
                },
                {
                  name: "get_aggregated_results",
                  description: "Get KPI aggregates",
                  inputSchema: {
                    type: "object",
                    properties: { sim_id: { type: "string" } },
                    required: ["sim_id"],
                  },
                },
              ],
            },
          });
        }

        if (rpc.method === "tools/call") {
          const toolName = rpc.params?.name ?? "unknown";
          mcpCalls.push({ method: rpc.method, toolName, workspaceHeader });

          if (toolName === "run_simulation" && options?.delayRunMs) {
            await Bun.sleep(options.delayRunMs);
          }

          const payloadByTool: Record<string, unknown> = {
            create_simulation: { sim_id: "sim_001" },
            run_simulation: { status: "completed", sim_id: "sim_001" },
            get_aggregated_results: {
              sim_id: "sim_001",
              ue_throughput_Mbps: { mean: 7.597 },
              note: "leaked key giulia-secret-key should be redacted",
            },
          };

          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              content: [
                { type: "text", text: JSON.stringify(payloadByTool[toolName] ?? { ok: true }) },
              ],
              isError: false,
            },
          });
        }

        return new Response("Unsupported MCP method", { status: 400 });
      }

      if (req.method === "DELETE" && url.pathname === "/mcp") {
        return new Response(null, { status: 204 });
      }

      return new Response("Not found", { status: 404 });
    },
  });

  servers.push(server);
  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    workspaces,
    mcpCalls,
  };
}

function startMockOpenRouterServer(options?: {
  readonly finalAnswerContent?: string;
  readonly callUnknownToolOnStep0?: boolean;
}): MockOpenRouterServer {
  const seenRequests: SeenRequest[] = [];

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
        return new Response("Not found", { status: 404 });
      }

      const body = (await req.json()) as {
        readonly model: string;
        readonly seed?: number;
        readonly temperature?: number;
        readonly tools?: { readonly function?: { readonly name?: string } }[];
      };

      const stepIndex = seenRequests.length;
      seenRequests.push({
        model: body.model,
        seed: body.seed,
        temperature: body.temperature,
        toolNames: (body.tools ?? [])
          .map((entry) => entry.function?.name)
          .filter((name): name is string => Boolean(name)),
      });

      if (stepIndex === 0 && options?.callUnknownToolOnStep0) {
        return Response.json({
          id: "chatcmpl_err_1",
          object: "chat.completion",
          created: 1700000000,
          model: body.model,
          choices: [
            {
              index: 0,
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_bad",
                    type: "function",
                    function: {
                      name: "nonexistent_tool",
                      arguments: "{}",
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
        });
      }

      if (stepIndex === 0) {
        return Response.json({
          id: "chatcmpl_1",
          object: "chat.completion",
          created: 1700000000,
          model: body.model,
          choices: [
            {
              index: 0,
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_create",
                    type: "function",
                    function: {
                      name: "create_simulation",
                      arguments: JSON.stringify({ scenario_model: "ITU_R_M2135_UMa" }),
                    },
                  },
                  {
                    id: "call_run",
                    type: "function",
                    function: {
                      name: "run_simulation",
                      arguments: JSON.stringify({ sim_id: "sim_001" }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
        });
      }

      if (stepIndex === 1) {
        return Response.json({
          id: "chatcmpl_2",
          object: "chat.completion",
          created: 1700000001,
          model: body.model,
          choices: [
            {
              index: 0,
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_agg",
                    type: "function",
                    function: {
                      name: "get_aggregated_results",
                      arguments: JSON.stringify({ sim_id: "sim_001" }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 150, completion_tokens: 20, total_tokens: 170 },
        });
      }

      return Response.json({
        id: "chatcmpl_3",
        object: "chat.completion",
        created: 1700000002,
        model: body.model,
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: {
              role: "assistant",
              content: options?.finalAnswerContent ?? '{"baseline_mean_throughput_Mbps": 7.597}',
            },
          },
        ],
        usage: { prompt_tokens: 200, completion_tokens: 15, total_tokens: 215 },
      });
    },
  });

  servers.push(server);
  return {
    baseUrl: `http://127.0.0.1:${server.port}/api/v1`,
    seenRequests,
  };
}

describe("Giulia workspace + MCP + Vercel AI SDK OpenRouter integration", () => {
  test("discovers MCP tools, gates run_simulation after budget exhaustion, redacts secrets, and validates trace", async () => {
    const giulia = startMockGiuliaServer();
    const openrouter = startMockOpenRouterServer();
    const problem = makeDemoProblem(1);

    const wsClient = new GiuliaWorkspaceClient({
      baseUrl: giulia.baseUrl,
      apiKey: "giulia-secret-key",
    });

    const quota = await wsClient.fetchQuota();
    expect(quota?.simulation_quota?.remaining).toBe(95);

    const workspaceId = await wsClient.createWorkspace({
      maxRuns: problem.max_runs,
      profileId: workspaceProfileId(problem),
    });

    const agent = resolveAgent("ran", {
      modelId: "qwen/qwen3.6-35b-a3b",
      modelBaseUrl: openrouter.baseUrl,
      modelApiKey: "openrouter-secret-key",
      seed: 42,
      temperature: 0,
      maxSteps: 10,
    });

    const result = await agent.run({
      problem,
      timeoutSeconds: 30,
      giulia: { baseUrl: giulia.baseUrl, apiKey: "giulia-secret-key", workspaceId },
    });

    expect(await wsClient.deleteWorkspace(workspaceId)).toBe(true);
    expect(giulia.workspaces.size).toBe(0);

    expect(result.status).toBe("completed");
    expect(result.finalAnswer).toBe('{"baseline_mean_throughput_Mbps": 7.597}');
    expect(result.metrics.simulationsUsed).toBe(1);
    expect(result.metrics.simulationLimit).toBe(1);
    expect(result.metrics.toolCalls).toBe(3);
    expect(result.metrics.inputTokens).toBe(450);
    expect(result.metrics.outputTokens).toBe(65);

    expect(openrouter.seenRequests[0]?.model).toBe("qwen/qwen3.6-35b-a3b");
    expect(openrouter.seenRequests[0]?.seed).toBe(42);
    expect(openrouter.seenRequests[0]?.temperature).toBe(0);
    expect(openrouter.seenRequests[0]?.toolNames).toContain("run_simulation");
    expect(openrouter.seenRequests[1]?.toolNames).not.toContain("run_simulation");
    expect(openrouter.seenRequests[1]?.toolNames).toContain("get_aggregated_results");

    expect(giulia.mcpCalls.every((call) => call.workspaceHeader === workspaceId)).toBe(true);

    const serializedTrace = JSON.stringify(result.conversation);
    expect(serializedTrace).not.toContain("giulia-secret-key");
    expect(serializedTrace).not.toContain("openrouter-secret-key");
    expect(serializedTrace).toContain("[redacted]");

    expect(
      validateAgentResult({
        status: result.status,
        final_answer: result.finalAnswer,
        conversation: result.conversation,
      }),
    ).toEqual({ status: "valid", errors: [] });
  });

  test("preserves valid partial trace with unanswered call when aborted mid-simulation", async () => {
    const giulia = startMockGiuliaServer({ delayRunMs: 1_500 });
    const openrouter = startMockOpenRouterServer();
    const problem = makeDemoProblem(2);

    const wsClient = new GiuliaWorkspaceClient({
      baseUrl: giulia.baseUrl,
      apiKey: "giulia-secret-key",
    });
    const workspaceId = await wsClient.createWorkspace({
      maxRuns: problem.max_runs,
      profileId: null,
    });

    const agent = resolveAgent("ran", {
      modelId: "qwen/qwen3.6-35b-a3b",
      modelBaseUrl: openrouter.baseUrl,
      modelApiKey: "openrouter-secret-key",
      seed: 42,
      temperature: 0,
      maxSteps: 10,
    });

    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("SIGINT")), 150);

    const result = await agent.run(
      {
        problem,
        timeoutSeconds: 30,
        giulia: { baseUrl: giulia.baseUrl, apiKey: "giulia-secret-key", workspaceId },
      },
      controller.signal,
    );

    expect(result.status).toBe("killed");
    expect(result.finalAnswer).toBeNull();
    expect(validateConversation(result.conversation)).toEqual({ status: "valid", errors: [] });
  });

  test("executeRun writes CSV and run artifacts and --resume skips completed tasks idempotently", async () => {
    const giulia = startMockGiuliaServer();
    const openrouter = startMockOpenRouterServer();
    const dir = mkdtempSync(join(tmpdir(), "aran-run-"));

    try {
      const problemsPath = join(dir, "demo.json");
      await Bun.write(
        problemsPath,
        JSON.stringify([
          {
            id: "ran_challenge_demo",
            submission_id: "DEMO",
            question: "Run baseline and return throughput.",
            max_runs: 1,
            output_fields: ["baseline_mean_throughput_Mbps"],
          },
        ]),
      );

      const outputPath = join(dir, "demo_submission.csv");
      const runtimeConfig = {
        giuliaApiKey: "giulia-secret-key",
        giuliaBaseUrl: giulia.baseUrl,
        modelApiKey: "openrouter-secret-key",
        modelBaseUrl: openrouter.baseUrl,
        modelId: "qwen/qwen3.6-35b-a3b",
        agentSeed: 42,
        agentTemperature: 0,
        agentMaxSteps: 10,
      };

      const first = await executeRun(
        { demo: true, problemsPath, outputPath, resume: false, force: false },
        runtimeConfig,
      );
      expect(first.executed).toBe(1);
      expect(first.skipped).toBe(0);
      expect(first.succeeded).toBe(1);
      expect(first.failed).toBe(0);
      expect(existsSync(outputPath)).toBe(true);
      expect(existsSync(join(first.runDir, "run.json"))).toBe(true);
      expect(existsSync(join(first.runDir, "conversations.jsonl"))).toBe(true);
      expect(existsSync(join(first.runDir, "problems", "DEMO.json"))).toBe(true);

      const runJsonText = readFileSync(join(first.runDir, "run.json"), "utf8");
      expect(runJsonText).not.toContain("giulia-secret-key");
      expect(runJsonText).not.toContain("openrouter-secret-key");

      const callsAfterFirst = openrouter.seenRequests.length;
      const resumed = await executeRun(
        { demo: false, outputPath, resume: true, force: false },
        runtimeConfig,
      );
      expect(resumed.executed).toBe(0);
      expect(resumed.skipped).toBe(1);
      expect(resumed.succeeded).toBe(1);
      expect(openrouter.seenRequests.length).toBe(callsAfterFirst);

      const csvBeforeRefusedRerun = readFileSync(outputPath, "utf8");
      await expect(
        executeRun(
          { demo: true, problemsPath, outputPath, resume: false, force: false },
          runtimeConfig,
        ),
      ).rejects.toThrow(/Output already exists/);
      expect(readFileSync(outputPath, "utf8")).toBe(csvBeforeRefusedRerun);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("redacts API keys echoed in finalAnswer and records tool-error responses in trace", async () => {
    const giulia = startMockGiuliaServer();
    const openrouter = startMockOpenRouterServer({
      callUnknownToolOnStep0: true,
      finalAnswerContent: '{"baseline_mean_throughput_Mbps": "giulia-secret-key"}',
    });
    const problem = makeDemoProblem(2);
    const wsClient = new GiuliaWorkspaceClient({
      baseUrl: giulia.baseUrl,
      apiKey: "giulia-secret-key",
    });
    const workspaceId = await wsClient.createWorkspace({ maxRuns: 2, profileId: null });

    const agent = resolveAgent("ran", {
      modelId: "qwen/qwen3.6-35b-a3b",
      modelBaseUrl: openrouter.baseUrl,
      modelApiKey: "openrouter-secret-key",
      seed: 42,
      temperature: 0,
      maxSteps: 10,
    });

    const result = await agent.run({
      problem,
      timeoutSeconds: 30,
      giulia: { baseUrl: giulia.baseUrl, apiKey: "giulia-secret-key", workspaceId },
    });

    expect(result.status).toBe("completed");
    expect(result.finalAnswer).not.toContain("giulia-secret-key");
    expect(result.finalAnswer).toContain("[redacted]");

    const toolErrorMsg = result.conversation.find(
      (msg) => msg.role === "tool" && msg.tool_call_id === "call_bad",
    );
    expect(toolErrorMsg).toBeDefined();
    expect(toolErrorMsg?.content).toContain("error");
    expect(validateConversation(result.conversation)).toEqual({ status: "valid", errors: [] });
  });

  test("fails cleanly when maxSteps is reached and aborts hung MCP tools/list promptly", async () => {
    const giuliaFast = startMockGiuliaServer();
    const openrouter = startMockOpenRouterServer();
    const problem = makeDemoProblem(2);
    const wsClient = new GiuliaWorkspaceClient({
      baseUrl: giuliaFast.baseUrl,
      apiKey: "giulia-secret-key",
    });
    const workspaceId = await wsClient.createWorkspace({ maxRuns: 2, profileId: null });

    const stepCappedAgent = resolveAgent("ran", {
      modelId: "qwen/qwen3.6-35b-a3b",
      modelBaseUrl: openrouter.baseUrl,
      modelApiKey: "openrouter-secret-key",
      seed: 42,
      temperature: 0,
      maxSteps: 1,
    });

    const cappedResult = await stepCappedAgent.run({
      problem,
      timeoutSeconds: 30,
      giulia: { baseUrl: giuliaFast.baseUrl, apiKey: "giulia-secret-key", workspaceId },
    });
    expect(cappedResult.status).toBe("failed");
    expect(cappedResult.finalAnswer).toBeNull();
    expect(cappedResult.error).toContain("maximum step limit");

    const giuliaHung = startMockGiuliaServer({ delayListToolsMs: 4_000 });
    const hungWs = new GiuliaWorkspaceClient({
      baseUrl: giuliaHung.baseUrl,
      apiKey: "giulia-secret-key",
    });
    const hungWorkspaceId = await hungWs.createWorkspace({ maxRuns: 2, profileId: null });
    const startedAt = Date.now();
    const timedOutResult = await stepCappedAgent.run({
      problem,
      timeoutSeconds: 1,
      giulia: {
        baseUrl: giuliaHung.baseUrl,
        apiKey: "giulia-secret-key",
        workspaceId: hungWorkspaceId,
      },
    });
    const elapsedMs = Date.now() - startedAt;

    expect(timedOutResult.status).toBe("timeout");
    expect(elapsedMs).toBeLessThan(2_500);
  });
});
