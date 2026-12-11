// MemoryAccessDeniedError from continuum/agent/exceptions.py. Python's MemoryClient imports it
// lazily from the agent package (a circular import); here it lives beside the client that raises
// it, like ModelAccessDeniedError lives in core. Stub owned by 01-WP1: the agent package
// re-exports this class rather than defining a second one, so `instanceof` keeps working.
import { AgentError, type AgentErrorOptions, POLICY_DENIED } from "@shyftlabs/continuum-core";

/** Options for {@link MemoryAccessDeniedError}. */
export interface MemoryAccessDeniedErrorOptions extends AgentErrorOptions {
  operation: string;
  scope?: string | null;
  policyName?: string | null;
}

/**
 * Raised when an access policy denies a memory read or write. An expected governance outcome
 * (branded {@link POLICY_DENIED}, Python's PolicyDeniedError), not a failure.
 */
export class MemoryAccessDeniedError extends AgentError {
  static {
    MemoryAccessDeniedError.prototype.name = "MemoryAccessDeniedError";
    Object.defineProperty(MemoryAccessDeniedError.prototype, POLICY_DENIED, { value: true });
  }

  constructor(options: MemoryAccessDeniedErrorOptions) {
    const { operation, scope, policyName, ...rest } = options;
    let message = `Access denied: memory ${operation} is blocked by policy`;
    if (policyName) message += ` '${policyName}'`;
    super(message, rest);
    this.context.operation = operation;
    if (scope) this.context.scope = scope;
    if (policyName) this.context.policy_name = policyName;
  }
}
