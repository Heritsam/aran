import type { Problem } from "../../competition/problems";
import type { WorkspaceId } from "../../competition/workspace";
import type { AgentRunStatus, TraceMessage } from "../evals/trace";
import type { RunMetrics } from "../tools/budget";
import { createRanAgent } from "./ran-agent";

export interface AgentContext {
  readonly modelId: string;
  readonly modelBaseUrl: string;
  readonly modelApiKey?: string;
  readonly seed: number;
  readonly temperature: number;
  readonly maxSteps: number;
}

export interface AgentTask {
  readonly problem: Problem;
  readonly timeoutSeconds: number;
  readonly giulia: {
    readonly baseUrl: string;
    readonly apiKey: string;
    readonly workspaceId: WorkspaceId;
  };
}

export interface AgentResult {
  readonly status: AgentRunStatus;
  readonly finalAnswer: string | null;
  readonly conversation: readonly TraceMessage[];
  readonly metrics: RunMetrics;
  readonly error?: string;
}

export interface RanAgent {
  readonly name: string;
  run(task: AgentTask, signal?: AbortSignal): Promise<AgentResult>;
}

export type AgentFactory = (context: AgentContext) => RanAgent;

const AGENT_REGISTRY: Readonly<Record<string, AgentFactory>> = {
  ran: createRanAgent,
};

export function listAgentNames(): readonly string[] {
  return Object.keys(AGENT_REGISTRY);
}

export function resolveAgent(name: string, context: AgentContext): RanAgent {
  const factory = AGENT_REGISTRY[name];
  if (!factory) {
    throw new Error(`Unknown agent "${name}". Available agents: ${listAgentNames().join(", ")}`);
  }
  return factory(context);
}
