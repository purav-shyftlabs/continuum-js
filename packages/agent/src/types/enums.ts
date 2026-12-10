// Enums of continuum/agent/types.py. Python `str, Enum` members become string constants: the
// values are the wire strings (`EventType.RUN_START === "run_start"`).

/** Status of an agent run. */
export const RunStatus = {
  PENDING: "pending",
  RUNNING: "running",
  WAITING_FOR_INPUT: "waiting_for_input",
  WAITING_FOR_TOOL: "waiting_for_tool",
  HANDOFF_PENDING: "handoff_pending",
  PAUSED: "paused",
  COMPLETED: "completed",
  FAILED: "failed",
  CANCELLED: "cancelled",
} as const;
/** One of the {@link RunStatus} values. */
export type RunStatus = (typeof RunStatus)[keyof typeof RunStatus];

/** Status of an agent response. */
export const ResponseStatus = {
  SUCCESS: "success",
  ERROR: "error",
  HANDOFF: "handoff",
  TOOL_CALL: "tool_call",
  MAX_TURNS_REACHED: "max_turns_reached",
  CANCELLED: "cancelled",
} as const;
/** One of the {@link ResponseStatus} values. */
export type ResponseStatus = (typeof ResponseStatus)[keyof typeof ResponseStatus];

/** Types of events emitted during agent execution. */
export const EventType = {
  // Run lifecycle
  RUN_START: "run_start",
  RUN_END: "run_end",
  RUN_ERROR: "run_error",
  // Agent lifecycle
  AGENT_START: "agent_start",
  AGENT_END: "agent_end",
  // Content events
  CONTENT_DELTA: "content_delta",
  CONTENT_COMPLETE: "content_complete",
  // Smart layer (model_tier)
  ROUTING: "routing",
  // Tool events
  TOOL_CALL_START: "tool_call_start",
  TOOL_CALL_END: "tool_call_end",
  TOOL_CALL_ERROR: "tool_call_error",
  // Handoff events
  HANDOFF_START: "handoff_start",
  HANDOFF_END: "handoff_end",
  HANDOFF_RETURN: "handoff_return",
  // Memory events
  MEMORY_RETRIEVAL: "memory_retrieval",
  MEMORY_STORAGE: "memory_storage",
  // Workflow events
  WORKFLOW_STEP: "workflow_step",
  LOOP_ITERATION: "loop_iteration",
  // Decision-trace events: one per recorded trace step, so a streaming client can watch the
  // decision trace build in real time (S2).
  DECISION_STEP: "decision_step",
} as const;
/** One of the {@link EventType} values. */
export type EventType = (typeof EventType)[keyof typeof EventType];

/** Scope for memory operations. */
export const MemoryScope = {
  /** Shared across all users/agents. */
  SHARED: "shared",
  /** Scoped to user. */
  USER: "user",
  /** Scoped to agent. */
  AGENT: "agent",
  /** Scoped to conversation (replaces RUN). */
  CONVERSATION: "conversation",
} as const;
/** One of the {@link MemoryScope} values. */
export type MemoryScope = (typeof MemoryScope)[keyof typeof MemoryScope];

/** Strategy for merging parallel agent outputs. */
export const MergeStrategy = {
  CONCATENATE: "concatenate",
  LLM_SUMMARIZE: "llm_summarize",
  STRUCTURED: "structured",
  FIRST_SUCCESS: "first_success",
} as const;
/** One of the {@link MergeStrategy} values. */
export type MergeStrategy = (typeof MergeStrategy)[keyof typeof MergeStrategy];

/** Strategy for handling failures in parallel/sequential execution. */
export const FailStrategy = {
  FAIL_FAST: "fail_fast",
  /** The wire value is `"continue"`, as in Python. */
  CONTINUE_ON_ERROR: "continue",
  REQUIRE_ALL: "require_all",
} as const;
/** One of the {@link FailStrategy} values. */
export type FailStrategy = (typeof FailStrategy)[keyof typeof FailStrategy];

/** Type of termination condition for loops. */
export const TerminationType = {
  LLM_DECISION: "llm_decision",
  TOOL_CALL: "tool_call",
  OUTPUT_MATCH: "output_match",
  CUSTOM: "custom",
  /**
   * A System One classifier answers "is the task complete?" as a probability; stops at
   * `TerminationConfig.systemOneThreshold`.
   */
  SYSTEM_ONE_CLASSIFIER: "system_one_classifier",
} as const;
/** One of the {@link TerminationType} values. */
export type TerminationType = (typeof TerminationType)[keyof typeof TerminationType];

/** Mode for summarizing conversation history during handoffs. */
export const HistorySummarizationMode = {
  FULL: "full",
  SUMMARY: "summary",
  RECENT_N: "recent_n",
  HYBRID: "hybrid",
} as const;
/** One of the {@link HistorySummarizationMode} values. */
export type HistorySummarizationMode =
  (typeof HistorySummarizationMode)[keyof typeof HistorySummarizationMode];

/** Generate a unique run ID (`run_` + 16 lowercase hex characters). */
export function generateRunId(): string {
  return `run_${uuidHex().slice(0, 16)}`;
}

/** Generate a unique handoff ID (`handoff_` + 12 lowercase hex characters). */
export function generateHandoffId(): string {
  return `handoff_${uuidHex().slice(0, 12)}`;
}

const uuidHex = (): string => globalThis.crypto.randomUUID().replaceAll("-", "");
