// Port of continuum/agent/interfaces/handler_interface.py: contracts for specialized handlers.
import type { ToolCallInput } from "@shyftlabs/continuum-llm";
import type { ToolContextState, ToolExecutor } from "@shyftlabs/continuum-tools";
import type { BaseAgent } from "../base.js";
import type { HandoffResult } from "../types/handoff.js";
import type { RunContext } from "../types/run-context.js";
import type { RunState } from "../types/run-state.js";

type Dict = Record<string, unknown>;

/** Interface for message preparation. */
export interface IMessageBuilder {
  /**
   * Prepare messages for agent execution.
   *
   * Returns `[messages, userMessageIndex]`. The index marks where this turn's new messages begin,
   * and the runner unpacks both — an implementation returning a bare list breaks it.
   */
  prepareMessages(
    agent: BaseAgent,
    input: string | Dict[] | unknown[],
    context: RunContext,
    toolContextState?: ToolContextState | null,
    toolExecutor?: ToolExecutor | null,
  ): Promise<[Dict[], number]>;
}

/** Interface for tool execution handling. */
export interface IToolHandler {
  /** Execute a single tool call. */
  executeToolCall(
    agent: BaseAgent,
    toolCall: ToolCallInput,
    context: RunContext,
  ): Promise<[Dict, Dict]>;

  /** Execute multiple tool calls. */
  executeToolsBatch(
    agent: BaseAgent,
    toolCalls: ToolCallInput[],
    context: RunContext,
  ): Promise<Dict[]>;
}

/** Interface for handoff execution. */
export interface IHandoffExecutor {
  /** Execute a handoff to another agent. */
  executeHandoff(
    agent: BaseAgent,
    targetName: string,
    toolCall: unknown,
    messages: Dict[],
    context: RunContext,
    runState: RunState,
  ): Promise<HandoffResult>;
}
