// Port of continuum/agent/execution/stream_executor.py: the deprecated streaming executor. It does
// not execute tools (placeholder events only) and is not used by the runner; kept for API parity.
import { pyStr } from "@shyftlabs/continuum-core";
import { type ChatStreamOptions, LLMConfig } from "@shyftlabs/continuum-llm";
import type { BaseAgent } from "../base.js";
import type { IStreamExecutor } from "../interfaces/executor-interface.js";
import { EventType } from "../types/enums.js";
import { AgentEvent } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";
import type { RunState } from "../types/run-state.js";
import { tcId, tcName, tcToDict } from "../utils/tool-call.js";
import { enrichConfigForGateway } from "./executor-helpers.js";

type Dict = Record<string, unknown>;

/** The deprecation text `executeStream` emits. */
export const STREAM_EXECUTOR_DEPRECATION: string =
  "StreamExecutor.execute_stream() does not execute tools and will be removed. " +
  "Use AgentRunner.run_stream() instead.";

/** A streamed chunk's fields the stream executor reads (a `StreamChunk`). */
export interface StreamExecutorChunk {
  content?: string | null;
  tool_calls?: unknown[] | null;
}

/** The LLM client surface the stream executor calls (an `LLMClient`, or a test double). */
export interface StreamExecutorLLMClient {
  chatStream(messages: Dict[], options?: ChatStreamOptions): AsyncIterable<StreamExecutorChunk>;
}

/** Python `warnings.warn(..., DeprecationWarning)`. */
function emitDeprecation(): void {
  const proc = (globalThis as { process?: { emitWarning?: (m: string, o: object) => void } })
    .process;
  if (typeof proc?.emitWarning === "function") {
    proc.emitWarning(STREAM_EXECUTOR_DEPRECATION, {
      type: "DeprecationWarning",
      code: "CONTINUUM_STREAM_EXECUTOR",
    });
  } else {
    console.warn(`DeprecationWarning: ${STREAM_EXECUTOR_DEPRECATION}`);
  }
}

/** Python's error for a local read before assignment (kept for parity, see below). */
class UnboundLocalError extends Error {
  static {
    UnboundLocalError.prototype.name = "UnboundLocalError";
  }
}

/**
 * Stream executor for agent runs with streaming output: streams events as execution progresses.
 * @deprecated Use `AgentRunner.runStream()` instead; this class does not execute tools.
 */
export class StreamExecutor implements IStreamExecutor {
  _llmClient: StreamExecutorLLMClient | null;

  constructor(options: { llmClient?: StreamExecutorLLMClient | null } = {}) {
    this._llmClient = options.llmClient ?? null;
  }

  /** The LLM client; throws when none was provided. */
  get llmClient(): StreamExecutorLLMClient {
    if (!this._llmClient) throw new Error("LLMClient not provided to StreamExecutor");
    return this._llmClient;
  }

  /**
   * Execute with streaming output, yielding an AgentEvent for each step.
   * @deprecated Use `AgentRunner.runStream()` instead; this emits placeholder tool events only.
   */
  async *executeStream(
    agent: BaseAgent,
    messages: Dict[],
    context: RunContext,
    runState: RunState,
  ): AsyncGenerator<AgentEvent, void, undefined> {
    emitDeprecation();
    const event = (type: EventType, data: Dict): AgentEvent =>
      new AgentEvent({
        type,
        agentName: agent.name,
        runId: context.runId,
        data,
        traceId: context.traceId,
      });

    let turn = 0;
    const last = messages.at(-1);
    const input =
      last === undefined ? "" : pyStr(Object.hasOwn(last, "content") ? last.content : "");
    yield event(EventType.RUN_START, { input });

    try {
      let content: string | undefined;
      while (turn < context.maxTurns) {
        turn += 1;
        runState.turnCount = turn;
        const tools = agent.getToolsForLlm();
        const parts: string[] = [];
        let toolCalls: unknown[] = [];
        const config = enrichConfigForGateway(LLMConfig.fromAgentConfig(agent), context);
        const stream = this.llmClient.chatStream(messages, {
          tools: tools.length > 0 ? tools : null,
          config,
          traceMetadata: context.sessionId ? { session_id: context.sessionId } : null,
        });
        for await (const chunk of stream) {
          if (chunk.content) {
            parts.push(chunk.content);
            yield event(EventType.CONTENT_DELTA, { content: chunk.content });
          }
          if (chunk.tool_calls && chunk.tool_calls.length > 0) toolCalls = chunk.tool_calls;
        }
        content = parts.join("");
        if (content) yield event(EventType.CONTENT_COMPLETE, { content });

        // Tool calls are simplified: full support requires non-streaming mode.
        if (toolCalls.length > 0) {
          messages.push({
            role: "assistant",
            content: content || null,
            tool_calls: toolCalls.map((tc) => tcToDict(tc)),
          });
          for (const tc of toolCalls) {
            const toolName = tcName(tc);
            const [isHandoff, target] = agent.isHandoffToolCall(toolName);
            if (isHandoff && target) {
              yield event(EventType.HANDOFF_START, { target });
              messages.push({
                role: "tool",
                tool_call_id: tcId(tc),
                content: `Handoff to ${target} initiated. Note: Full handoff support requires non-streaming mode.`,
              });
              yield event(EventType.HANDOFF_END, {
                target,
                note: "Streaming mode has limited handoff support",
              });
              continue;
            }
            yield event(EventType.TOOL_CALL_START, { tool_name: toolName });
            yield event(EventType.TOOL_CALL_END, { tool_name: toolName, result: "Streaming mode" });
          }
          continue;
        }
        break;
      }

      yield event(EventType.AGENT_END, { turn_count: turn });
      // PARITY(py-2.1.0): with max_turns 0 Python reads `content` unassigned (UnboundLocalError).
      if (content === undefined) {
        throw new UnboundLocalError(
          "cannot access local variable 'content' where it is not associated with a value",
        );
      }
      yield event(EventType.RUN_END, { content, turn_count: turn });
    } catch (e) {
      yield event(EventType.RUN_ERROR, {
        error: pyStr(e),
        error_type: (e as Error)?.name ?? "Exception",
      });
      throw e;
    }
  }
}
