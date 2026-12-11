// Port of continuum/agent/exceptions.py: the agent exception hierarchy.
//
// Python `**kwargs` passthrough becomes a trailing options object (`agentName`, `runId`,
// `traceId`, `context`, `originalError`). Classes whose first Python parameter is a free `message`
// take `(message, options)`; the others build their message and take one options object. Every class
// sets `name` to the Python class name (used as `error_type`). Context keys are added in Python's
// order, which `toString()` (Python `str(e)`) renders.
//
// Defined elsewhere and re-exported here, so there is one class (and `instanceof` works): AgentError
// and ModelAccessDeniedError (@shyftlabs/continuum-core, raised by the LLM client), the tool errors
// (@shyftlabs/continuum-tools, raised by ToolExecutor) and MemoryAccessDeniedError (@shyftlabs/continuum-memory).
import {
  AgentError,
  type AgentErrorOptions,
  compareCodePoints,
  POLICY_DENIED,
  pyLen,
  pyRepr,
  pySlice,
} from "@shyftlabs/continuum-core";

export {
  AgentError,
  type AgentErrorOptions,
  isPolicyDenied,
  ModelAccessDeniedError,
  type ModelAccessDeniedErrorOptions,
  POLICY_DENIED,
  PolicyDeniedError,
} from "@shyftlabs/continuum-core";
export {
  MemoryAccessDeniedError,
  type MemoryAccessDeniedErrorOptions,
} from "@shyftlabs/continuum-memory";
export {
  AgentToolError,
  ToolAccessDeniedError,
  ToolApprovalDeniedError,
} from "@shyftlabs/continuum-tools";

const brandPolicyDenied = (cls: { prototype: object }): void => {
  Object.defineProperty(cls.prototype, POLICY_DENIED, { value: true });
};

/** Raised when an agent is not found in the registry. */
export class AgentNotFoundError extends AgentError {
  static {
    AgentNotFoundError.prototype.name = "AgentNotFoundError";
  }
  constructor(options: AgentErrorOptions & { agentName: string; message?: string | null }) {
    const { message, ...rest } = options;
    super(message || `Agent '${options.agentName}' not found in registry`, rest);
  }
}

/** Raised when agent configuration is invalid. */
export class AgentConfigurationError extends AgentError {
  static {
    AgentConfigurationError.prototype.name = "AgentConfigurationError";
  }
  configKey: string | null;
  constructor(message: string, options: AgentErrorOptions & { configKey?: string | null } = {}) {
    const { configKey = null, ...rest } = options;
    super(message, rest);
    this.configKey = configKey;
    if (configKey) this.context.config_key = configKey;
  }
}

/** Raised when agent execution fails. */
export class AgentExecutionError extends AgentError {
  static {
    AgentExecutionError.prototype.name = "AgentExecutionError";
  }
  turn: number | null;
  constructor(message: string, options: AgentErrorOptions & { turn?: number | null } = {}) {
    const { turn = null, ...rest } = options;
    super(message, rest);
    this.turn = turn;
    if (turn != null) this.context.turn = turn;
  }
}

/** Raised when agent execution times out. */
export class AgentTimeoutError extends AgentError {
  static {
    AgentTimeoutError.prototype.name = "AgentTimeoutError";
  }
  timeout: number | null;
  constructor(message: string, options: AgentErrorOptions & { timeout?: number | null } = {}) {
    const { timeout = null, ...rest } = options;
    super(message, rest);
    this.timeout = timeout;
    if (timeout != null) this.context.timeout = timeout;
  }
}

/** Options for {@link MaxTurnsExceededError}. */
export interface MaxTurnsExceededErrorOptions extends AgentErrorOptions {
  message?: string | null;
  maxTurns?: number | null;
  currentTurn?: number | null;
}

/** Raised when maximum turns are exceeded. */
export class MaxTurnsExceededError extends AgentError {
  static {
    MaxTurnsExceededError.prototype.name = "MaxTurnsExceededError";
  }
  maxTurns: number | null;
  currentTurn: number | null;
  /** The response so far; set by the runner. */
  partialResponse: unknown = null;
  constructor(options: MaxTurnsExceededErrorOptions = {}) {
    const { message, maxTurns = null, currentTurn = null, ...rest } = options;
    super(
      message || `Maximum turns (${pyRepr(maxTurns)}) exceeded at turn ${pyRepr(currentTurn)}`,
      rest,
    );
    this.maxTurns = maxTurns;
    this.currentTurn = currentTurn;
    if (maxTurns != null) this.context.max_turns = maxTurns;
    if (currentTurn != null) this.context.current_turn = currentTurn;
  }
}

/**
 * Raised when an agent with `outputSchema` cannot produce a valid instance. Only with
 * `outputSchemaStrict`; by default the failure is soft (`AgentResponse.structuredOutputError`).
 */
export class StructuredOutputError extends AgentError {
  static {
    StructuredOutputError.prototype.name = "StructuredOutputError";
  }
  schemaName: string;
  reason: string;
  constructor(options: AgentErrorOptions & { schemaName: string; reason: string }) {
    const { schemaName, reason, ...rest } = options;
    super(`Could not produce structured output for schema '${schemaName}': ${reason}`, rest);
    this.schemaName = schemaName;
    this.reason = reason;
    this.context.schema_name = schemaName;
    this.context.reason = reason;
  }
}

// =============================================================================
// Handoff Errors
// =============================================================================

/** Options for {@link HandoffError}. */
export interface HandoffErrorOptions extends AgentErrorOptions {
  fromAgent?: string | null;
  toAgent?: string | null;
  handoffId?: string | null;
}

/** Base exception for handoff-related errors. */
export class HandoffError extends AgentError {
  static {
    HandoffError.prototype.name = "HandoffError";
  }
  fromAgent: string | null;
  toAgent: string | null;
  handoffId: string | null;
  constructor(message: string, options: HandoffErrorOptions = {}) {
    const { fromAgent = null, toAgent = null, handoffId = null, ...rest } = options;
    super(message, rest);
    this.fromAgent = fromAgent;
    this.toAgent = toAgent;
    this.handoffId = handoffId;
    if (fromAgent) this.context.from_agent = fromAgent;
    if (toAgent) this.context.to_agent = toAgent;
    if (handoffId) this.context.handoff_id = handoffId;
  }
}

/** Options naming both ends of a handoff. */
export interface HandoffPairOptions extends Omit<HandoffErrorOptions, "fromAgent" | "toAgent"> {
  fromAgent: string;
  toAgent: string;
}

/** Raised when a handoff is not allowed. */
export class HandoffNotAllowedError extends HandoffError {
  static {
    HandoffNotAllowedError.prototype.name = "HandoffNotAllowedError";
  }
  reason: string;
  constructor(options: HandoffPairOptions & { reason?: string }) {
    const { reason = "Handoff not defined", ...rest } = options;
    super(`Handoff from '${rest.fromAgent}' to '${rest.toAgent}' not allowed: ${reason}`, rest);
    this.reason = reason;
  }
}

/** Raised when handoff depth exceeds limit. */
export class HandoffDepthExceededError extends HandoffError {
  static {
    HandoffDepthExceededError.prototype.name = "HandoffDepthExceededError";
  }
  currentDepth: number;
  maxDepth: number;
  constructor(options: HandoffErrorOptions & { currentDepth: number; maxDepth: number }) {
    const { currentDepth, maxDepth, ...rest } = options;
    super(`Handoff depth (${pyRepr(currentDepth)}) exceeds maximum (${pyRepr(maxDepth)})`, rest);
    this.currentDepth = currentDepth;
    this.maxDepth = maxDepth;
    this.context.current_depth = currentDepth;
    this.context.max_depth = maxDepth;
  }
}

/** Raised when handoff target agent is not found. */
export class HandoffTargetNotFoundError extends HandoffError {
  static {
    HandoffTargetNotFoundError.prototype.name = "HandoffTargetNotFoundError";
  }
  constructor(options: HandoffPairOptions) {
    super(`Handoff target '${options.toAgent}' not found (from '${options.fromAgent}')`, options);
  }
}

/** Raised when a cycle is detected in the handoff chain. */
export class HandoffCycleDetectedError extends HandoffError {
  static {
    HandoffCycleDetectedError.prototype.name = "HandoffCycleDetectedError";
  }
  agentStack: string[];
  constructor(options: HandoffPairOptions & { agentStack: string[] }) {
    const { agentStack, ...rest } = options;
    const cyclePath = [...agentStack, rest.toAgent].join(" → ");
    super(
      `Handoff cycle detected: ${rest.fromAgent} → ${rest.toAgent}. ` +
        `Agent '${rest.toAgent}' already exists in handoff chain: ${cyclePath}`,
      rest,
    );
    this.agentStack = agentStack;
    this.context.agent_stack = agentStack;
    this.context.cycle_path = cyclePath;
  }
}

/**
 * Raised when an agent hands off to the same target repeatedly without making progress: a likely
 * handoff loop (common when a routing agent keeps re-routing under `returnToParent: true`). Caught
 * early with a clear message instead of silently burning turns until MaxTurnsExceededError.
 */
export class HandoffLoopError extends HandoffError {
  static {
    HandoffLoopError.prototype.name = "HandoffLoopError";
  }
  count: number;
  constructor(options: HandoffPairOptions & { count: number }) {
    const { count, ...rest } = options;
    super(
      `Handoff loop detected: '${rest.fromAgent}' sent '${rest.toAgent}' the same request ` +
        `${pyRepr(count)} times in a row. Same target AND same reason/context each time, ` +
        "which is a routing agent re-routing rather than making progress " +
        "(handing the same target *different* requests -- fan-out over several " +
        "items -- does not count and is never blocked). Either set " +
        "return_to_parent=False so the target's response is returned directly, " +
        "adjust the agent's instructions so it acts on the answer it gets, or " +
        "raise AgentConfig.max_consecutive_handoffs if repeating this request is " +
        "genuinely intended.",
      rest,
    );
    this.count = count;
    this.context.consecutive_handoffs = count;
  }
}

// =============================================================================
// Memory review (the other policy-denied errors are re-exported above)
// =============================================================================

/**
 * Raised when recall returns rows whose provenance a person has not cleared (only under
 * `onLabeledRecall: "block"`). Carries the offending row ids so a reviewer can approve or delete
 * each one. Branded policy-denied, and must NOT be swallowed by the best-effort retrieval handlers:
 * degrading to "no memories" would silently skip the human step it exists to force.
 */
export class MemoryReviewRequiredError extends AgentError {
  static {
    MemoryReviewRequiredError.prototype.name = "MemoryReviewRequiredError";
    brandPolicyDenied(MemoryReviewRequiredError);
  }
  memoryIds: string[];
  labels: string[];
  constructor(
    options: AgentErrorOptions & { memoryIds?: string[] | null; labels?: string[] | null } = {},
  ) {
    const { memoryIds, labels, ...rest } = options;
    const ids = [...(memoryIds || [])];
    const labs = [...new Set(labels || [])].sort(compareCodePoints);
    super(
      `${ids.length} recalled memory row(s) carry unreviewed provenance ` +
        `${pyRepr(labs)} and this agent is configured to stop rather than use them. ` +
        "Review them (approve or delete) to continue.",
      rest,
    );
    this.memoryIds = ids;
    this.labels = labs;
    this.context.memory_ids = ids;
    this.context.labels = labs;
  }
}

// =============================================================================
// Workflow Errors
// =============================================================================

/** Options for {@link WorkflowError}. */
export interface WorkflowErrorOptions extends AgentErrorOptions {
  workflowType?: string | null;
  step?: number | null;
}

/** Base exception for workflow-related errors. */
export class WorkflowError extends AgentError {
  static {
    WorkflowError.prototype.name = "WorkflowError";
  }
  workflowType: string | null;
  step: number | null;
  constructor(message: string, options: WorkflowErrorOptions = {}) {
    const { workflowType = null, step = null, ...rest } = options;
    super(message, rest);
    this.workflowType = workflowType;
    this.step = step;
    if (workflowType) this.context.workflow_type = workflowType;
    if (step != null) this.context.step = step;
  }
}

type StepOptions = Omit<WorkflowErrorOptions, "workflowType">;

/** Raised when sequential workflow execution fails. */
export class SequentialWorkflowError extends WorkflowError {
  static {
    SequentialWorkflowError.prototype.name = "SequentialWorkflowError";
  }
  failedAgent: string | null;
  constructor(message: string, options: StepOptions & { failedAgent?: string | null } = {}) {
    const { failedAgent = null, ...rest } = options;
    super(message, { ...rest, workflowType: "sequential" });
    this.failedAgent = failedAgent;
    if (failedAgent) this.context.failed_agent = failedAgent;
  }
}

/** Raised when parallel workflow execution fails. */
export class ParallelWorkflowError extends WorkflowError {
  static {
    ParallelWorkflowError.prototype.name = "ParallelWorkflowError";
  }
  failedAgents: string[];
  constructor(message: string, options: StepOptions & { failedAgents?: string[] | null } = {}) {
    const { failedAgents, ...rest } = options;
    super(message, { ...rest, workflowType: "parallel" });
    this.failedAgents = failedAgents || [];
    if (failedAgents?.length) this.context.failed_agents = failedAgents;
  }
}

/** Raised when loop workflow execution fails. */
export class LoopWorkflowError extends WorkflowError {
  static {
    LoopWorkflowError.prototype.name = "LoopWorkflowError";
  }
  iteration: number | null;
  constructor(message: string, options: StepOptions & { iteration?: number | null } = {}) {
    const { iteration = null, ...rest } = options;
    super(message, { ...rest, workflowType: "loop" });
    this.iteration = iteration;
    if (iteration != null) this.context.iteration = iteration;
  }
}

/** Raised when loop reaches maximum iterations without termination. */
export class LoopMaxIterationsError extends LoopWorkflowError {
  static {
    LoopMaxIterationsError.prototype.name = "LoopMaxIterationsError";
  }
  maxIterations: number;
  constructor(options: StepOptions & { maxIterations: number }) {
    const { maxIterations, ...rest } = options;
    super(`Loop reached maximum iterations (${pyRepr(maxIterations)}) without termination`, {
      ...rest,
      iteration: maxIterations,
    });
    this.maxIterations = maxIterations;
  }
}

/** Raised when planner workflow execution fails. */
export class PlannerWorkflowError extends WorkflowError {
  static {
    PlannerWorkflowError.prototype.name = "PlannerWorkflowError";
  }
  failedAgent: string | null;
  constructor(message: string, options: StepOptions & { failedAgent?: string | null } = {}) {
    const { failedAgent = null, ...rest } = options;
    super(message, { ...rest, workflowType: "planner" });
    this.failedAgent = failedAgent;
    if (failedAgent) this.context.failed_agent = failedAgent;
  }
}

// =============================================================================
// State Errors
// =============================================================================

/** Raised when there's an issue with run state. */
export class RunStateError extends AgentError {
  static {
    RunStateError.prototype.name = "RunStateError";
  }
}

/** Raised when run state is not found. */
export class RunStateNotFoundError extends RunStateError {
  static {
    RunStateNotFoundError.prototype.name = "RunStateNotFoundError";
  }
  constructor(options: AgentErrorOptions & { runId: string }) {
    super(`Run state not found for run_id '${options.runId}'`, options);
  }
}

/** Raised when run state persistence fails. */
export class RunStatePersistenceError extends RunStateError {
  static {
    RunStatePersistenceError.prototype.name = "RunStatePersistenceError";
  }
}

// =============================================================================
// Router Errors
// =============================================================================

/** Raised when routing fails. */
export class RouterError extends AgentError {
  static {
    RouterError.prototype.name = "RouterError";
  }
  constructor(message: string, options: AgentErrorOptions & { inputText?: string | null } = {}) {
    const { inputText, ...rest } = options;
    super(message, rest);
    if (inputText) {
      // Truncate for context
      this.context.input_preview =
        pyLen(inputText) > 200 ? `${pySlice(inputText, 0, 200)}...` : inputText;
    }
  }
}

/** Raised when no route matches the input. */
export class NoRouteFoundError extends RouterError {
  static {
    NoRouteFoundError.prototype.name = "NoRouteFoundError";
  }
  availableRoutes: string[];
  constructor(
    options: AgentErrorOptions & {
      message?: string | null;
      availableRoutes?: string[] | null;
      inputText?: string | null;
    } = {},
  ) {
    const { message, availableRoutes, ...rest } = options;
    super(message || "No route found for the given input", rest);
    this.availableRoutes = availableRoutes || [];
    if (availableRoutes?.length) this.context.available_routes = availableRoutes;
  }
}
