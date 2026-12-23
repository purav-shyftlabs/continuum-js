// AgentResponse, AgentEvent and StepResult of continuum/agent/types.py.
import { PyDateTime, pyStr } from "@shyftlabs/continuum-core";
import type { ToolCallInput } from "@shyftlabs/continuum-llm";
import type { PendingToolCall } from "../approval-interrupt.js";
import { orDefault } from "../utils/py-compat.js";
import { tcToDict } from "../utils/tool-call.js";
import { type EventType, ResponseStatus } from "./enums.js";
import type { HandoffData, HandoffResult } from "./handoff.js";
import type { RunState } from "./run-state.js";
import { TokenUsage } from "./usage.js";

type Dict = Record<string, unknown>;

/** Constructor fields of {@link AgentResponse}. */
export interface AgentResponseInit {
  content: string;
  structuredOutput?: unknown;
  structuredOutputError?: string | null;
  runId?: string;
  agentName?: string;
  status?: ResponseStatus;
  toolCalls?: ToolCallInput[] | null;
  toolResults?: Dict[] | null;
  runArtifacts?: Dict | null;
  handoff?: HandoffData | null;
  handoffResult?: HandoffResult | null;
  messages?: Dict[];
  usage?: TokenUsage;
  latencyMs?: number;
  turnCount?: number;
  traceId?: string | null;
  spanId?: string | null;
  decisionTrace?: Dict | null;
  agentsUsed?: string[];
  handoffChain?: string[];
  error?: string | null;
  errorType?: string | null;
  createdAt?: PyDateTime;
  completedAt?: PyDateTime | null;
  interruptions?: PendingToolCall[];
  runState?: Dict | null;
}

/** Options of {@link AgentResponse.errorResponse}. */
export interface ErrorResponseOptions {
  agentName?: string;
  runId?: string;
  traceId?: string | null;
  /** Error classification (defaults to the error's class name, or `"Error"` for a string). */
  errorType?: string | null;
}

/**
 * Response from an agent execution: the output, execution metadata, and full audit trail.
 */
export class AgentResponse {
  content: string;
  /** The validated structured output (plain data) when the agent has an output schema. */
  structuredOutput: unknown;
  /** Why a valid structured output could NOT be produced; `null` on success or without a schema. */
  structuredOutputError: string | null;
  runId: string;
  agentName: string;
  status: ResponseStatus;
  toolCalls: ToolCallInput[] | null;
  toolResults: Dict[] | null;
  /**
   * Full artifacts from MCP tool calls during this run (meta, structured_content, text_content
   * per tool call). Cleared at the start of each run.
   */
  runArtifacts: Dict | null;
  handoff: HandoffData | null;
  handoffResult: HandoffResult | null;
  /** Plain dicts in OpenAI wire shape. */
  messages: Dict[];
  usage: TokenUsage;
  latencyMs: number;
  turnCount: number;
  traceId: string | null;
  spanId: string | null;
  /** The decision trace shaped by DECISION_TRACE_DETAIL; not part of `toDict`. */
  decisionTrace: Dict | null;
  agentsUsed: string[];
  handoffChain: string[];
  error: string | null;
  errorType: string | null;
  createdAt: PyDateTime;
  completedAt: PyDateTime | null;
  /** TS-only: the tool calls a paused run waits on (empty unless the run paused); not in `toDict`. */
  interruptions: PendingToolCall[];
  /**
   * TS-only: the paused run as plain JSON (`RunState.toDict()` shape), to pass to
   * `AgentRunner.resume`; `null` unless the run paused. Not part of `toDict`.
   */
  runState: Dict | null;

  constructor(init: AgentResponseInit) {
    this.content = init.content;
    this.structuredOutput = init.structuredOutput ?? null;
    this.structuredOutputError = init.structuredOutputError ?? null;
    this.runId = orDefault(init.runId, "");
    this.agentName = orDefault(init.agentName, "");
    this.status = orDefault(init.status, ResponseStatus.SUCCESS);
    this.toolCalls = init.toolCalls ?? null;
    this.toolResults = init.toolResults ?? null;
    this.runArtifacts = init.runArtifacts ?? null;
    this.handoff = init.handoff ?? null;
    this.handoffResult = init.handoffResult ?? null;
    this.messages = orDefault(init.messages, []);
    this.usage = init.usage ?? new TokenUsage();
    this.latencyMs = orDefault(init.latencyMs, 0);
    this.turnCount = orDefault(init.turnCount, 0);
    this.traceId = init.traceId ?? null;
    this.spanId = init.spanId ?? null;
    this.decisionTrace = init.decisionTrace ?? null;
    this.agentsUsed = orDefault(init.agentsUsed, []);
    this.handoffChain = orDefault(init.handoffChain, []);
    this.error = init.error ?? null;
    this.errorType = init.errorType ?? null;
    this.createdAt = init.createdAt ?? PyDateTime.now();
    this.completedAt = init.completedAt ?? null;
    this.interruptions = init.interruptions ?? [];
    this.runState = init.runState ?? null;
  }

  /** TS-only: true when the run paused for approval (see {@link AgentResponse.interruptions}). */
  get interrupted(): boolean {
    return this.interruptions.length > 0;
  }

  /** Factory for consistent error responses across the codebase. */
  static errorResponse(error: string | Error, options: ErrorResponseOptions = {}): AgentResponse {
    const errorStr = pyStr(error);
    return new AgentResponse({
      content: `An error occurred: ${errorStr}`,
      agentName: options.agentName ?? "",
      runId: options.runId ?? "",
      status: ResponseStatus.ERROR,
      error: errorStr,
      // A foreign error's type is its JS name (e.g. "TypeError"), not a Python class name.
      errorType: options.errorType || (error instanceof Error ? error.name : "Error"),
      traceId: options.traceId ?? null,
    });
  }

  /** Convert to dictionary for storage/logging (`decisionTrace` is not included). */
  toDict(): Dict {
    return {
      content: this.content,
      structured_output: this.structuredOutput ? this.structuredOutput : null,
      structured_output_error: this.structuredOutputError,
      run_id: this.runId,
      agent_name: this.agentName,
      status: this.status,
      tool_calls: this.toolCalls?.length ? this.toolCalls.map(tcToDict) : null,
      tool_results: this.toolResults,
      run_artifacts: this.runArtifacts,
      handoff: this.handoff ? this.handoff.toDict() : null,
      handoff_result: this.handoffResult ? this.handoffResult.toDict() : null,
      messages: this.messages.map(tcToDict),
      usage: this.usage.toDict(),
      latency_ms: this.latencyMs,
      turn_count: this.turnCount,
      trace_id: this.traceId,
      span_id: this.spanId,
      agents_used: this.agentsUsed,
      handoff_chain: this.handoffChain,
      error: this.error,
      error_type: this.errorType,
      created_at: this.createdAt.isoformat(),
      completed_at: this.completedAt ? this.completedAt.isoformat() : null,
    };
  }
}

/** Constructor fields of {@link AgentEvent}. */
export interface AgentEventInit {
  type: EventType;
  agentName: string;
  runId: string;
  data?: Dict;
  timestamp?: PyDateTime;
  traceId?: string | null;
  spanId?: string | null;
}

/** Event emitted during agent execution, for streaming responses and real-time observability. */
export class AgentEvent {
  type: EventType;
  agentName: string;
  runId: string;
  data: Dict;
  timestamp: PyDateTime;
  traceId: string | null;
  spanId: string | null;

  constructor(init: AgentEventInit) {
    this.type = init.type;
    this.agentName = init.agentName;
    this.runId = init.runId;
    this.data = orDefault(init.data, {});
    this.timestamp = init.timestamp ?? PyDateTime.now();
    this.traceId = init.traceId ?? null;
    this.spanId = init.spanId ?? null;
  }

  /** Convert to dictionary. */
  toDict(): Dict {
    return {
      type: this.type,
      agent_name: this.agentName,
      run_id: this.runId,
      data: this.data,
      timestamp: this.timestamp.isoformat(),
      trace_id: this.traceId,
      span_id: this.spanId,
    };
  }
}

/** Constructor fields of {@link StepResult}. */
export interface StepResultInit {
  runState: RunState;
  events?: AgentEvent[];
  isComplete?: boolean;
  requiresInput?: boolean;
  requiresToolExecution?: boolean;
  response?: AgentResponse | null;
}

/** Result of a single step in agent execution, for manual step-by-step control. */
export class StepResult {
  runState: RunState;
  events: AgentEvent[];
  isComplete: boolean;
  requiresInput: boolean;
  requiresToolExecution: boolean;
  response: AgentResponse | null;

  constructor(init: StepResultInit) {
    this.runState = init.runState;
    this.events = init.events ?? [];
    this.isComplete = init.isComplete ?? false;
    this.requiresInput = init.requiresInput ?? false;
    this.requiresToolExecution = init.requiresToolExecution ?? false;
    this.response = init.response ?? null;
  }

  /** Convert to dictionary. */
  toDict(): Dict {
    return {
      run_state: this.runState.toDict(),
      events: this.events.map((e) => e.toDict()),
      is_complete: this.isComplete,
      requires_input: this.requiresInput,
      requires_tool_execution: this.requiresToolExecution,
      response: this.response ? this.response.toDict() : null,
    };
  }
}
