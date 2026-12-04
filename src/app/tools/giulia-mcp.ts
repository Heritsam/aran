import { createMCPClient } from "@ai-sdk/mcp";
import type { MCPClient } from "@ai-sdk/mcp";
import type { Tool, ToolSet } from "ai";
import {
  createBudgetState,
  recordTokenUsage,
  recordToolCall,
  reserveSimulation,
} from "./budget.js";
import type { BudgetState } from "./budget.js";
import type { WorkspaceId } from "../../competition/workspace.js";

const SIMULATION_TOOL_NAME = "run_simulation";
const MCP_CLOSE_TIMEOUT_MS = 5_000;

export interface PendingToolCall {
  readonly id: string;
  readonly name: string;
  readonly argumentsJson: string;
}

export interface GiuliaMcpSession {
  readonly tools: ToolSet;
  readonly nonSimulationToolNames: readonly string[];
  getBudgetState(): BudgetState;
  addTokenUsage(usage: { readonly inputTokens: number; readonly outputTokens: number }): void;
  drainPendingCalls(): readonly PendingToolCall[];
  clearPendingCalls(): void;
  close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringifyMcpOutput(raw: unknown): string {
  if (typeof raw === "string") {
    return raw;
  }
  if (isRecord(raw) && Array.isArray(raw["content"])) {
    const textParts: string[] = [];
    for (const part of raw["content"]) {
      if (isRecord(part) && part["type"] === "text" && typeof part["text"] === "string") {
        textParts.push(part["text"]);
      }
    }
    if (textParts.length > 0 && raw["isError"] !== true) {
      return textParts.join("\n");
    }
  }
  try {
    return JSON.stringify(raw ?? null);
  } catch {
    return String(raw);
  }
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return "{}";
  }
}

function wrapTool(params: {
  readonly name: string;
  readonly baseTool: Tool;
  readonly getBudget: () => BudgetState;
  readonly setBudget: (next: BudgetState) => void;
  readonly onCallStart: (call: PendingToolCall) => void;
}): Tool {
  const { name, baseTool, getBudget, setBudget, onCallStart } = params;
  const baseExecute = baseTool.execute;
  if (!baseExecute) {
    return baseTool;
  }

  return {
    ...baseTool,
    execute: async (input, options) => {
      onCallStart({
        id: options.toolCallId,
        name,
        argumentsJson: safeJsonStringify(input),
      });

      setBudget(recordToolCall(getBudget()));

      if (name === SIMULATION_TOOL_NAME) {
        const reservation = reserveSimulation(getBudget());
        if (!reservation.ok) {
          return JSON.stringify({ error: reservation.reason });
        }
        setBudget(reservation.state);
      }

      try {
        const result: unknown = await baseExecute(input, options);
        return stringifyMcpOutput(result);
      } catch (error) {
        if (options.abortSignal?.aborted) {
          throw error;
        }
        const message = error instanceof Error ? error.message : String(error);
        return JSON.stringify({ error: message });
      }
    },
  };
}

export async function openGiuliaMcpSession(options: {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly workspaceId: WorkspaceId;
  readonly simulationLimit: number;
  readonly abortSignal?: AbortSignal;
}): Promise<GiuliaMcpSession> {
  const url = `${options.baseUrl.replace(/\/+$/, "")}/mcp`;
  const client: MCPClient = await createMCPClient({
    name: "aran-giulia-mcp",
    protocolVersionDiscovery: false,
    ...(options.abortSignal ? { initializationOptions: { signal: options.abortSignal } } : {}),
    transport: {
      type: "http",
      url,
      headers: {
        "X-API-Key": options.apiKey,
        "X-Workspace-ID": options.workspaceId,
      },
    },
  });

  let budgetState = createBudgetState(options.simulationLimit);
  let pendingCalls: PendingToolCall[] = [];

  const closeWithDeadline = async (): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        client.close().catch(() => {}),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, MCP_CLOSE_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  };

  try {
    const definitions = await client.listTools(
      options.abortSignal ? { options: { signal: options.abortSignal } } : undefined,
    );
    const discovered = client.toolsFromDefinitions(definitions);
    const wrapped: ToolSet = {};
    const allToolNames: string[] = [];

    for (const [name, baseTool] of Object.entries(discovered)) {
      allToolNames.push(name);
      wrapped[name] = wrapTool({
        name,
        baseTool,
        getBudget: () => budgetState,
        setBudget: (next) => {
          budgetState = next;
        },
        onCallStart: (call) => {
          pendingCalls.push(call);
        },
      });
    }

    const nonSimulationToolNames = allToolNames.filter((name) => name !== SIMULATION_TOOL_NAME);

    return {
      tools: wrapped,
      nonSimulationToolNames,
      getBudgetState: () => budgetState,
      addTokenUsage: (usage) => {
        budgetState = recordTokenUsage(budgetState, usage);
      },
      drainPendingCalls: () => {
        const snapshot = pendingCalls;
        pendingCalls = [];
        return snapshot;
      },
      clearPendingCalls: () => {
        pendingCalls = [];
      },
      close: closeWithDeadline,
    };
  } catch (error) {
    await closeWithDeadline();
    throw error;
  }
}
