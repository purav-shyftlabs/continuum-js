// Port of continuum/temporal/exceptions.py: Temporal errors on the OrchestratorError hierarchy.
// Keyword fields merge into `context` only when truthy; `available_agents` and `timeout_seconds`
// when not null, so `[]` and `0` are kept.
import {
  ErrorCategory,
  ErrorSeverity,
  OrchestratorError,
  type OrchestratorErrorOptions,
} from "@shyftlabs/continuum-core";

/** Python `context or {}` (a non-empty caller dict is reused) plus the truthy extra keys. */
function withContext(
  options: OrchestratorErrorOptions,
  extra: Record<string, string | null | undefined>,
): Record<string, unknown> {
  const context = options.context && Object.keys(options.context).length > 0 ? options.context : {};
  for (const [k, v] of Object.entries(extra)) if (v) context[k] = v;
  return context;
}

/** Base exception for all Temporal integration errors. */
export class TemporalError extends OrchestratorError {
  static {
    TemporalError.prototype.name = "TemporalError";
  }
  static override readonly defaultMessage: string = "Temporal integration error";
  static override readonly defaultErrorCode: string = "TEMPORAL_ERROR";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.INTERNAL;
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.HIGH;
}

/** Raised when connection to Temporal server fails. */
export class TemporalConnectionError extends TemporalError {
  static {
    TemporalConnectionError.prototype.name = "TemporalConnectionError";
  }
  static override readonly defaultMessage: string = "Failed to connect to Temporal server";
  static override readonly defaultErrorCode: string = "TEMPORAL_CONNECTION_ERROR";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.NETWORK;

  constructor(
    message?: string | null,
    options: OrchestratorErrorOptions & { host?: string | null; namespace?: string | null } = {},
  ) {
    const { host, namespace, ...rest } = options;
    super(message, { ...rest, context: withContext(rest, { host, namespace }) });
  }
}

/** Raised when a Temporal workflow encounters an error. */
export class TemporalWorkflowError extends TemporalError {
  static {
    TemporalWorkflowError.prototype.name = "TemporalWorkflowError";
  }
  static override readonly defaultMessage: string = "Temporal workflow error";
  static override readonly defaultErrorCode: string = "TEMPORAL_WORKFLOW_ERROR";

  constructor(
    message?: string | null,
    options: OrchestratorErrorOptions & {
      workflowId?: string | null;
      workflowType?: string | null;
    } = {},
  ) {
    const { workflowId, workflowType, ...rest } = options;
    super(message, {
      ...rest,
      context: withContext(rest, { workflow_id: workflowId, workflow_type: workflowType }),
    });
  }
}

/** Raised when a Temporal activity encounters an error. */
export class TemporalActivityError extends TemporalError {
  static {
    TemporalActivityError.prototype.name = "TemporalActivityError";
  }
  static override readonly defaultMessage: string = "Temporal activity error";
  static override readonly defaultErrorCode: string = "TEMPORAL_ACTIVITY_ERROR";

  constructor(
    message?: string | null,
    options: OrchestratorErrorOptions & {
      activityName?: string | null;
      agentName?: string | null;
    } = {},
  ) {
    const { activityName, agentName, ...rest } = options;
    super(message, {
      ...rest,
      context: withContext(rest, { activity_name: activityName, agent_name: agentName }),
    });
  }
}

/** Raised when an agent is not found in the registry. */
export class AgentNotRegisteredError extends TemporalError {
  static {
    AgentNotRegisteredError.prototype.name = "AgentNotRegisteredError";
  }
  static override readonly defaultMessage: string =
    "Agent not registered in the Temporal agent registry";
  static override readonly defaultErrorCode: string = "AGENT_NOT_REGISTERED";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.CONFIGURATION;
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.HIGH;

  constructor(
    message?: string | null,
    options: OrchestratorErrorOptions & {
      agentName?: string | null;
      availableAgents?: string[] | null;
    } = {},
  ) {
    const { agentName, availableAgents, ...rest } = options;
    const context = withContext(rest, { agent_name: agentName });
    if (availableAgents != null) context.available_agents = availableAgents;
    super(message, { ...rest, context });
  }
}

/** Raised when a human-in-the-loop approval times out. */
export class ApprovalTimeoutError extends TemporalError {
  static {
    ApprovalTimeoutError.prototype.name = "ApprovalTimeoutError";
  }
  static override readonly defaultMessage: string = "Approval request timed out";
  static override readonly defaultErrorCode: string = "APPROVAL_TIMEOUT";
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.MEDIUM;

  constructor(
    message?: string | null,
    options: OrchestratorErrorOptions & {
      requestId?: string | null;
      timeoutSeconds?: number | null;
    } = {},
  ) {
    const { requestId, timeoutSeconds, ...rest } = options;
    const context = withContext(rest, { request_id: requestId });
    if (timeoutSeconds != null) context.timeout_seconds = timeoutSeconds;
    super(message, { ...rest, context });
  }
}

/** Raised when a workflow is cancelled via signal. */
export class WorkflowCancelledError extends TemporalError {
  static {
    WorkflowCancelledError.prototype.name = "WorkflowCancelledError";
  }
  static override readonly defaultMessage: string = "Workflow was cancelled";
  static override readonly defaultErrorCode: string = "WORKFLOW_CANCELLED";
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.MEDIUM;

  constructor(
    message?: string | null,
    options: OrchestratorErrorOptions & { workflowId?: string | null } = {},
  ) {
    const { workflowId, ...rest } = options;
    super(message, { ...rest, context: withContext(rest, { workflow_id: workflowId }) });
  }
}
