// The PolicyDenied brand (Python's PolicyDeniedError marker mixin) and ModelAccessDeniedError,
// moved here from agent/exceptions.py so @shyftlabs/continuum-llm can raise it without depending on the
// agent package (spec 03 section 1.5); the agent group re-exports both classes.
import { OrchestratorError } from "./index.js";

/**
 * Brand for EXPECTED access-control denials (data-label / policy gates). Observability records
 * branded errors for audit but does not log them as errors, report them, or fail the span.
 */
export const POLICY_DENIED: unique symbol = Symbol.for("continuum.PolicyDenied");

/** Python `isinstance(e, PolicyDeniedError)`: TS has no multiple inheritance, so check the brand. */
export function isPolicyDenied(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { [POLICY_DENIED]?: unknown })[POLICY_DENIED] === true
  );
}

/** `e instanceof PolicyDeniedError` checks the {@link POLICY_DENIED} brand, as Python's isinstance. */
export const PolicyDeniedError: { readonly [Symbol.hasInstance]: (value: unknown) => boolean } = {
  [Symbol.hasInstance]: isPolicyDenied,
};

/** Options for {@link AgentError}. */
export interface AgentErrorOptions {
  agentName?: string | null;
  runId?: string | null;
  traceId?: string | null;
  context?: Record<string, unknown> | null;
  originalError?: Error | null;
}

/** Base exception for all agent-related errors. */
export class AgentError extends OrchestratorError {
  static {
    AgentError.prototype.name = "AgentError";
  }
  agentName: string | null;
  runId: string | null;

  constructor(message: string, options: AgentErrorOptions = {}) {
    // As in Python, only message and context reach the base (and the reporter); the rest is
    // assigned afterwards.
    super(message, { context: options.context || {} });
    this.agentName = options.agentName ?? null;
    this.runId = options.runId ?? null;
    this.traceId = options.traceId ?? null;
    this.originalError = options.originalError ?? null;
    if (options.agentName) this.context.agent_name = options.agentName;
    if (options.runId) this.context.run_id = options.runId;
    if (options.traceId) this.context.trace_id = options.traceId;
  }
}

/** Options for {@link ModelAccessDeniedError}. */
export interface ModelAccessDeniedErrorOptions extends AgentErrorOptions {
  model: string;
  policyName?: string | null;
  subject?: string | null;
  denialMessage?: string;
}

/**
 * Raised when an access policy denies routing a run to a model/provider. Enforced in
 * `LLMClient.chat()`; an expected governance outcome (branded {@link POLICY_DENIED}), not a failure.
 */
export class ModelAccessDeniedError extends AgentError {
  static {
    ModelAccessDeniedError.prototype.name = "ModelAccessDeniedError";
    Object.defineProperty(ModelAccessDeniedError.prototype, POLICY_DENIED, { value: true });
  }

  constructor(options: ModelAccessDeniedErrorOptions) {
    const { model, policyName, subject, denialMessage = "", ...rest } = options;
    let message = `Access denied: model '${model}' is blocked by policy`;
    if (policyName) message += ` '${policyName}'`;
    super(message, rest);
    this.context.model = model;
    if (policyName) this.context.policy_name = policyName;
    if (subject) this.context.subject = subject;
    if (denialMessage) this.context.denial_message = denialMessage;
  }
}
