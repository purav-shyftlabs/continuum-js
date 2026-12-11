// Port of continuum/system_one/exceptions.py. Every backend failure surfaces as a SystemOneError,
// so a seam holds one rule ("the classifier did not answer") and applies its own fallback.
// Python's multiple inheritance becomes `extends` of the first concrete base plus a brand that
// SystemOneError's `instanceof` checks (spec 07 section 4 item 9).
import {
  ConfigurationError,
  ErrorCategory,
  OrchestratorError,
  type OrchestratorErrorOptions,
  POLICY_DENIED,
  ProviderError,
} from "@shyftlabs/continuum-core";

const SYSTEM_ONE: unique symbol = Symbol.for("continuum.SystemOneError");

const brand = (cls: { prototype: object }): void => {
  Object.defineProperty(cls.prototype, SYSTEM_ONE, { value: true });
};

/** Base class: the System One layer did not produce an answer. */
export class SystemOneError extends OrchestratorError {
  static {
    SystemOneError.prototype.name = "SystemOneError";
    brand(SystemOneError);
  }
  static override readonly defaultMessage: string = "System One classification failed";
  static override readonly defaultErrorCode: string = "SYSTEM_ONE_ERROR";

  // Only SystemOneError itself checks the brand; subclasses keep the ordinary prototype check.
  static [Symbol.hasInstance](value: unknown): boolean {
    // biome-ignore lint/complexity/noThisInStatic: `this` is the class `instanceof` was called on.
    if (this !== SystemOneError) return Function.prototype[Symbol.hasInstance].call(this, value);
    return (
      typeof value === "object" &&
      value !== null &&
      (value as { [SYSTEM_ONE]?: unknown })[SYSTEM_ONE] === true
    );
  }
}

/**
 * A seam was switched on, or a spec named, with no backend to answer it. Raised rather than falling
 * back to the old path: a switch that silently does nothing reads as protection that is not there.
 */
export class SystemOneNotConfiguredError extends ConfigurationError {
  static {
    SystemOneNotConfiguredError.prototype.name = "SystemOneNotConfiguredError";
    brand(SystemOneNotConfiguredError);
  }
  static override readonly defaultMessage: string = "No System One backend is configured";
  static override readonly defaultErrorCode: string = "SYSTEM_ONE_NOT_CONFIGURED";
}

/** The kill switch (`SYSTEM_ONE_DISABLED`) is on. */
export class SystemOneDisabledError extends SystemOneError {
  static {
    SystemOneDisabledError.prototype.name = "SystemOneDisabledError";
  }
  static override readonly defaultMessage: string =
    "System One classification is disabled (SYSTEM_ONE_DISABLED)";
  static override readonly defaultErrorCode: string = "SYSTEM_ONE_DISABLED";
}

/** A question kind the backend cannot answer, directly or by filling in. */
export class SystemOneCapabilityError extends SystemOneError {
  static {
    SystemOneCapabilityError.prototype.name = "SystemOneCapabilityError";
  }
  static override readonly defaultMessage: string =
    "The System One backend cannot answer this question kind";
  static override readonly defaultErrorCode: string = "SYSTEM_ONE_CAPABILITY";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.VALIDATION;
}

/** A backend answered with something that cannot be trusted as a distribution. */
export class SystemOneResponseError extends SystemOneError {
  static {
    SystemOneResponseError.prototype.name = "SystemOneResponseError";
  }
  static override readonly defaultMessage: string =
    "The System One backend returned an invalid answer";
  static override readonly defaultErrorCode: string = "SYSTEM_ONE_INVALID_RESPONSE";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.PROVIDER;
}

/** Options for {@link SystemOneBackendError}. */
export interface SystemOneBackendErrorOptions extends OrchestratorErrorOptions {
  backend?: string | null;
  status?: number | null;
  retryAfter?: number | null;
}

/**
 * The backend failed: an HTTP error, a connection failure, a model error. `status` and
 * `retryAfter` are kept for programmatic handling. Response bodies are never kept: they can echo
 * the classified state.
 */
export class SystemOneBackendError extends ProviderError {
  static {
    SystemOneBackendError.prototype.name = "SystemOneBackendError";
    brand(SystemOneBackendError);
  }
  static override readonly defaultMessage: string = "The System One backend failed";
  static override readonly defaultErrorCode: string = "SYSTEM_ONE_BACKEND_ERROR";

  status: number | null;
  retryAfter: number | null;

  constructor(message?: string | null, options: SystemOneBackendErrorOptions = {}) {
    const { backend, status, retryAfter, ...rest } = options;
    super(message, { ...rest, provider: backend ?? null });
    this.status = status ?? null;
    this.retryAfter = retryAfter ?? null;
    if (status != null) this.context.status = status;
  }
}

/** The backend did not answer within its timeout. */
export class SystemOneTimeoutError extends SystemOneBackendError {
  static {
    SystemOneTimeoutError.prototype.name = "SystemOneTimeoutError";
  }
  static override readonly defaultMessage: string = "The System One backend timed out";
  static override readonly defaultErrorCode: string = "SYSTEM_ONE_TIMEOUT";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.TIMEOUT;
}

/**
 * The run's data-label policy denies sending its state to this backend. A governance outcome, not
 * a failure (branded PolicyDenied): a run tainted with `phi` denied a remote backend is the policy
 * working.
 */
export class SystemOneAccessDeniedError extends SystemOneError {
  static {
    SystemOneAccessDeniedError.prototype.name = "SystemOneAccessDeniedError";
    Object.defineProperty(SystemOneAccessDeniedError.prototype, POLICY_DENIED, { value: true });
  }
  static override readonly defaultMessage: string =
    "Access denied: System One backend is blocked by policy";
  static override readonly defaultErrorCode: string = "SYSTEM_ONE_ACCESS_DENIED";

  constructor(
    resource: string,
    policyName?: string | null,
    denialMessage = "",
    options: OrchestratorErrorOptions = {},
  ) {
    let message = `Access denied: '${resource}' is blocked by policy`;
    if (policyName) message += ` '${policyName}'`;
    super(message, options);
    this.context.resource = resource;
    if (policyName) this.context.policy_name = policyName;
    if (denialMessage) this.context.denial_message = denialMessage;
  }
}
