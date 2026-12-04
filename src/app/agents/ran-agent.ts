import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { generateText, stepCountIs } from "ai";
import { redactSecrets } from "../evals/trace.js";
import type { AssistantTraceMessage, TraceMessage, TraceToolCall } from "../evals/trace.js";
import { buildRanSystemPrompt } from "../prompts/ran.js";
import { createBudgetState, getBudgetAvailability, toRunMetrics } from "../tools/budget.js";
import { openGiuliaMcpSession } from "../tools/giulia-mcp.js";
import type { GiuliaMcpSession } from "../tools/giulia-mcp.js";
import type { AgentContext, AgentResult, AgentTask, RanAgent } from "./registry.js";

function toNonEmptyToolCalls(
  calls: readonly TraceToolCall[],
): readonly [TraceToolCall, ...TraceToolCall[]] | undefined {
  const first = calls[0];
  if (!first) {
    return undefined;
  }
  return [first, ...calls.slice(1)];
}

function serializeValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value ?? null);
  } catch {
    return String(value);
  }
}

function redactString(text: string, secrets: readonly (string | undefined)[]): string {
  return String(redactSecrets(text, secrets));
}

function redactConversation(
  messages: readonly TraceMessage[],
  secrets: readonly (string | undefined)[],
): readonly TraceMessage[] {
  return messages.map((message): TraceMessage => {
    switch (message.role) {
      case "system":
        return { role: "system", content: redactString(message.content, secrets) };
      case "user":
        return { role: "user", content: redactString(message.content, secrets) };
      case "tool":
        return {
          role: "tool",
          tool_call_id: redactString(message.tool_call_id, secrets),
          content: redactString(message.content, secrets),
        };
      case "assistant": {
        const redactedCalls = message.tool_calls
          ? toNonEmptyToolCalls(
              message.tool_calls.map((call) => ({
                id: redactString(call.id, secrets),
                type: "function" as const,
                function: {
                  name: redactString(call.function.name, secrets),
                  arguments: redactString(call.function.arguments, secrets),
                },
              })),
            )
          : undefined;
        return {
          role: "assistant",
          content: message.content === null ? null : redactString(message.content, secrets),
          ...(redactedCalls ? { tool_calls: redactedCalls } : {}),
          ...(message.reasoning_content !== undefined
            ? { reasoning_content: redactString(message.reasoning_content, secrets) }
            : {}),
        };
      }
      default: {
        const exhaustive: never = message;
        return exhaustive;
      }
    }
  });
}

function combineSignals(
  external: AbortSignal | undefined,
  timeoutMs: number,
): {
  readonly signal: AbortSignal;
  readonly isTimedOut: () => boolean;
  readonly cleanup: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = (): void => {
    controller.abort(external?.reason ?? new Error("Aborted"));
  };

  if (external) {
    if (external.aborted) {
      controller.abort(external.reason ?? new Error("Aborted"));
    } else {
      external.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Task timed out after ${Math.round(timeoutMs / 1000)}s`));
  }, timeoutMs);

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener("abort", onExternalAbort);
    },
  };
}

export function createRanAgent(context: AgentContext): RanAgent {
  return {
    name: "ran",
    async run(task: AgentTask, externalSignal?: AbortSignal): Promise<AgentResult> {
      const secrets = [task.giulia.apiKey, context.modelApiKey];
      const systemPrompt = buildRanSystemPrompt(task.problem);
      const conversation: TraceMessage[] = [
        { role: "system", content: systemPrompt },
        { role: "user", content: task.problem.question },
      ];

      const { signal, isTimedOut, cleanup } = combineSignals(
        externalSignal,
        Math.max(1_000, task.timeoutSeconds * 1_000),
      );

      let mcp: GiuliaMcpSession | undefined;
      try {
        mcp = await openGiuliaMcpSession({
          baseUrl: task.giulia.baseUrl,
          apiKey: task.giulia.apiKey,
          workspaceId: task.giulia.workspaceId,
          simulationLimit: task.problem.max_runs,
          abortSignal: signal,
        });

        const openrouter = createOpenRouter({
          baseURL: context.modelBaseUrl,
          ...(context.modelApiKey ? { apiKey: context.modelApiKey } : {}),
        });

        const activeSession = mcp;
        const result = await generateText({
          model: openrouter.chat(context.modelId),
          instructions: systemPrompt,
          prompt: task.problem.question,
          tools: activeSession.tools,
          temperature: context.temperature,
          seed: context.seed,
          maxRetries: 2,
          abortSignal: signal,
          stopWhen: stepCountIs(context.maxSteps),
          prepareStep: () => {
            const availability = getBudgetAvailability(activeSession.getBudgetState());
            if (availability.kind === "exhausted") {
              return { activeTools: [...activeSession.nonSimulationToolNames] };
            }
            return {};
          },
          onStepFinish: (step) => {
            activeSession.clearPendingCalls();
            activeSession.addTokenUsage({
              inputTokens: step.usage.inputTokens ?? 0,
              outputTokens: step.usage.outputTokens ?? 0,
            });

            const reasoning =
              typeof step.reasoningText === "string" && step.reasoningText.length > 0
                ? step.reasoningText
                : undefined;

            const traceCalls: TraceToolCall[] = step.toolCalls.map((call) => ({
              id: call.toolCallId,
              type: "function",
              function: {
                name: call.toolName,
                arguments: serializeValue(call.input ?? {}),
              },
            }));

            const nonEmptyCalls = toNonEmptyToolCalls(traceCalls);
            const assistantMessage: AssistantTraceMessage = {
              role: "assistant",
              content: nonEmptyCalls ? (step.text.length > 0 ? step.text : null) : step.text,
              ...(nonEmptyCalls ? { tool_calls: nonEmptyCalls } : {}),
              ...(reasoning !== undefined ? { reasoning_content: reasoning } : {}),
            };
            conversation.push(assistantMessage);

            for (const part of step.content) {
              if (part.type === "tool-result") {
                conversation.push({
                  role: "tool",
                  tool_call_id: part.toolCallId,
                  content: serializeValue(part.output),
                });
              } else if (part.type === "tool-error") {
                const message =
                  part.error instanceof Error ? part.error.message : serializeValue(part.error);
                conversation.push({
                  role: "tool",
                  tool_call_id: part.toolCallId,
                  content: JSON.stringify({ error: message }),
                });
              }
            }
          },
        });

        const reachedStepCap =
          result.finishReason === "tool-calls" ||
          (result.steps.length >= context.maxSteps && result.text.trim().length === 0);

        if (reachedStepCap) {
          return {
            status: "failed",
            finalAnswer: null,
            conversation: redactConversation(conversation, secrets),
            metrics: toRunMetrics(activeSession.getBudgetState()),
            error: `Reached maximum step limit (${context.maxSteps}) without a final answer`,
          };
        }

        return {
          status: "completed",
          finalAnswer: redactString(result.text, secrets),
          conversation: redactConversation(conversation, secrets),
          metrics: toRunMetrics(activeSession.getBudgetState()),
        };
      } catch (error) {
        if (mcp) {
          const unanswered = mcp.drainPendingCalls().map<TraceToolCall>((call) => ({
            id: call.id,
            type: "function",
            function: { name: call.name, arguments: call.argumentsJson },
          }));
          const nonEmptyCalls = toNonEmptyToolCalls(unanswered);
          if (nonEmptyCalls) {
            conversation.push({
              role: "assistant",
              content: null,
              tool_calls: nonEmptyCalls,
            });
          }
        }

        const status = isTimedOut() ? "timeout" : externalSignal?.aborted ? "killed" : "failed";
        const rawMessage = error instanceof Error ? error.message : String(error);
        const safeMessage = String(redactSecrets(rawMessage, secrets));

        return {
          status,
          finalAnswer: null,
          conversation: redactConversation(conversation, secrets),
          metrics: toRunMetrics(
            mcp ? mcp.getBudgetState() : createBudgetState(task.problem.max_runs),
          ),
          error: safeMessage,
        };
      } finally {
        cleanup();
        if (mcp) {
          await mcp.close().catch(() => {});
        }
      }
    },
  };
}
