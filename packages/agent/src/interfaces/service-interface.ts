// Port of continuum/agent/interfaces/service_interface.py: contracts for the service layer.
import type { ChatMessage, ToolCallInput } from "@shyftlabs/continuum-llm";
import type { ToolContextState } from "@shyftlabs/continuum-tools";
import type { BaseAgent } from "../base.js";
import type { AgentEvent, AgentResponse } from "../types/response.js";
import type { RunContext } from "../types/run-context.js";
import type { RunState } from "../types/run-state.js";
import type { ToolExecutionSummary } from "../types/tool-summary.js";

type Dict = Record<string, unknown>;

/**
 * Interface for execution orchestration service.
 * @internal unused in 2.1.0: no implementation exists (kept for API parity).
 */
export interface IExecutionService {
  /** Execute an agent to completion. */
  execute(
    agent: BaseAgent,
    input: string | Dict[] | ChatMessage[],
    context: RunContext,
  ): Promise<AgentResponse>;

  /** Execute an agent with streaming output. */
  executeStream(
    agent: BaseAgent,
    input: string | Dict[],
    context: RunContext,
  ): AsyncIterable<AgentEvent>;
}

/** Interface for context and state management. */
export interface IContextService {
  /** Create initial run state. */
  createRunState(agent: BaseAgent, context: RunContext): Promise<RunState>;
  /** Save run state. */
  saveRunState(state: RunState): Promise<void>;
  /** Load run state. */
  loadRunState(runId: string): Promise<RunState | null>;
}

/** Optional arguments of {@link ISessionService.saveMessages} (Python keyword arguments). */
export interface SaveMessagesBaseOptions {
  traceId?: string | null;
  toolExecutionSummary?: Dict | null;
  runId?: string | null;
}

/** Interface for session integration. */
export interface ISessionService {
  /** Save messages to session. */
  saveMessages(
    agent: BaseAgent,
    messages: Dict[],
    userMessageIndex: number,
    sessionId: string,
    options?: SaveMessagesBaseOptions,
  ): Promise<void>;

  /** Load tool context state from session. */
  loadToolContextState(sessionId: string, traceId?: string | null): Promise<ToolContextState>;

  /** Save tool context state to session. */
  saveToolContextState(
    sessionId: string,
    contextState: ToolContextState,
    traceId?: string | null,
  ): Promise<void>;

  /** Get conversation history from session (the interface says 50; implementations pick the default). */
  getConversationHistory(sessionId: string, limit?: number): Promise<Dict[]>;
}

/** Interface for memory integration. */
export interface IMemoryService {
  /** Retrieve relevant memories for the agent. */
  retrieveMemories(agent: BaseAgent, query: string, context: RunContext): Promise<Dict[]>;
  /** Store memories from conversation. */
  storeMemories(agent: BaseAgent, messages: Dict[], context: RunContext): Promise<void>;
}

/** Interface for tool execution. */
export interface IToolService {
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
    toolSummary?: ToolExecutionSummary | null,
  ): Promise<Dict[]>;
}
