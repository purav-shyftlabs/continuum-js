// Port of continuum/exceptions.py: the root error hierarchy.
//
//   OrchestratorError (base)
//   ├── ConfigurationError ── InsecureConfigurationError
//   ├── ValidationError, InputBlockedError, NetworkError, ProviderError
//   └── ObservabilityError ── LangfuseError, TracingError
//
// Every class sets `name` to the literal Python class name (minifiers mangle constructor.name).
import { pyIsoformat } from "../compat/py-iso.js";
import { pySlice } from "../compat/py-len.js";
import { pyReprStr, pyStr } from "../compat/py-repr.js";
import { redactDict, redactSensitiveValues } from "../utils/secrets.js";

/** Severity levels for errors. */
export const ErrorSeverity = {
  LOW: "low",
  MEDIUM: "medium",
  HIGH: "high",
  CRITICAL: "critical",
} as const;
/** One of the {@link ErrorSeverity} values. */
export type ErrorSeverity = (typeof ErrorSeverity)[keyof typeof ErrorSeverity];

/** Categories for error classification. */
export const ErrorCategory = {
  CONFIGURATION: "configuration",
  AUTHENTICATION: "authentication",
  RATE_LIMIT: "rate_limit",
  TIMEOUT: "timeout",
  VALIDATION: "validation",
  NETWORK: "network",
  PROVIDER: "provider",
  INTERNAL: "internal",
  OBSERVABILITY: "observability",
  UNKNOWN: "unknown",
} as const;
/** One of the {@link ErrorCategory} values. */
export type ErrorCategory = (typeof ErrorCategory)[keyof typeof ErrorCategory];

// SDK error classes (openai, @anthropic-ai/sdk) never set `name`; Python reports type(e).__name__.
function errorTypeName(e: Error): string {
  return e.name && e.name !== "Error" ? e.name : e.constructor?.name || e.name;
}

/** Called with every reportable error at construction (set by observability init). */
export type ErrorReporter = (error: OrchestratorError) => void;

let errorReporter: ErrorReporter | null = null;

/** Set the global error reporter function (called by observability init). */
export function setErrorReporter(reporter: ErrorReporter | null): void {
  errorReporter = reporter;
}

/** Get the current error reporter (for testing). */
export function getErrorReporter(): ErrorReporter | null {
  return errorReporter;
}

/** Keyword arguments shared by every {@link OrchestratorError}. */
export interface OrchestratorErrorOptions {
  errorCode?: string | null;
  category?: ErrorCategory | null;
  severity?: ErrorSeverity | null;
  context?: Record<string, unknown> | null;
  originalError?: Error | null;
  traceId?: string | null;
  spanId?: string | null;
  shouldReport?: boolean;
}

/** Python `context or {}`: a non-empty caller dict is reused (and mutated), an empty one is not. */
const ctxOf = (options: OrchestratorErrorOptions): Record<string, unknown> =>
  options.context && Object.keys(options.context).length > 0 ? options.context : {};

/**
 * Base exception class for all Orchestrator SDK errors.
 *
 * All exceptions in the SDK should inherit from this class to ensure consistent error handling,
 * logging, and Langfuse reporting. `toString()` and `toDict()` redact sensitive data.
 */
export class OrchestratorError extends Error {
  static {
    OrchestratorError.prototype.name = "OrchestratorError";
  }
  static readonly defaultMessage: string = "An error occurred in the Orchestrator SDK";
  static readonly defaultErrorCode: string = "ORCHESTRATOR_ERROR";
  static readonly defaultCategory: ErrorCategory = ErrorCategory.INTERNAL;
  static readonly defaultSeverity: ErrorSeverity = ErrorSeverity.HIGH;

  errorCode: string;
  category: ErrorCategory;
  severity: ErrorSeverity;
  context: Record<string, unknown>;
  originalError: Error | null;
  timestamp: Date;
  traceId: string | null;
  spanId: string | null;
  shouldReport: boolean;

  constructor(message?: string | null, options: OrchestratorErrorOptions = {}) {
    const cls = new.target as typeof OrchestratorError;
    const msg = message || cls.defaultMessage;
    super(msg, options.originalError ? { cause: options.originalError } : undefined);
    this.message = msg;
    this.errorCode = options.errorCode || cls.defaultErrorCode;
    this.category = options.category || cls.defaultCategory;
    this.severity = options.severity || cls.defaultSeverity;
    this.context = ctxOf(options);
    this.originalError = options.originalError ?? null;
    this.timestamp = new Date();
    this.traceId = options.traceId ?? null;
    this.spanId = options.spanId ?? null;
    this.shouldReport = options.shouldReport ?? true;
    // V8 bakes the raw message into the stack header; Python's traceback line uses the redacted __str__.
    const header = `${this.name}: ${msg}`;
    if (typeof this.stack === "string" && this.stack.startsWith(header)) {
      this.stack = `${this.name}: ${this.toString()}${this.stack.slice(header.length)}`;
    }

    if (this.shouldReport && errorReporter) {
      try {
        errorReporter(this);
      } catch {
        // a failing reporter must never mask the error being raised
      }
    }
  }

  /** Python `__str__`: the error with sensitive data redacted. */
  override toString(): string {
    const parts = [`[${this.errorCode}] ${redactSensitiveValues(this.message)}`];
    if (Object.keys(this.context).length > 0) {
      const safe = redactDict(this.context);
      parts.push(
        `Context: ${Object.entries(safe)
          .map(([k, v]) => `${k}=${pyStr(v)}`)
          .join(", ")}`,
      );
    }
    if (this.originalError) {
      const safeMsg = redactSensitiveValues(pyStr(this.originalError));
      parts.push(`Caused by: ${errorTypeName(this.originalError)}: ${safeMsg}`);
    }
    return parts.join(" | ");
  }

  /** Python `__repr__` (also what Node's `util.inspect` shows). */
  repr(): string {
    return (
      `${this.name}(message=${pyReprStr(this.message)}, error_code=${pyReprStr(this.errorCode)}, ` +
      `category=${pyReprStr(this.category)}, severity=${pyReprStr(this.severity)})`
    );
  }

  /** Convert to a dictionary (snake_case wire keys); context is redacted. */
  toDict(): Record<string, unknown> {
    const data: Record<string, unknown> = {
      error_type: this.name,
      message: redactSensitiveValues(this.message),
      error_code: this.errorCode,
      category: this.category,
      severity: this.severity,
      timestamp: pyIsoformat(this.timestamp.getTime() * 1000),
      context: Object.keys(this.context).length > 0 ? redactDict(this.context) : {},
    };
    if (this.traceId) data.trace_id = this.traceId;
    if (this.spanId) data.span_id = this.spanId;
    if (this.originalError) {
      data.original_error = {
        type: errorTypeName(this.originalError),
        message: redactSensitiveValues(pyStr(this.originalError)),
      };
    }
    return data;
  }

  /** The original error's stack, if this wraps one. */
  getTraceback(): string | null {
    return this.originalError ? (this.originalError.stack ?? String(this.originalError)) : null;
  }
}

Object.defineProperty(OrchestratorError.prototype, Symbol.for("nodejs.util.inspect.custom"), {
  value(this: OrchestratorError): string {
    return this.repr();
  },
});

/** Raised when there's a configuration issue (missing env vars, invalid values, missing keys). */
export class ConfigurationError extends OrchestratorError {
  static {
    ConfigurationError.prototype.name = "ConfigurationError";
  }
  static override readonly defaultMessage: string = "Configuration error";
  static override readonly defaultErrorCode: string = "CONFIG_ERROR";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.CONFIGURATION;
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.HIGH;

  constructor(
    message?: string | null,
    options: OrchestratorErrorOptions & {
      configKey?: string | null;
      expectedType?: string | null;
    } = {},
  ) {
    const { configKey, expectedType, ...rest } = options;
    const context = ctxOf(rest);
    if (configKey) context.config_key = configKey;
    if (expectedType) context.expected_type = expectedType;
    super(message, { ...rest, context });
  }
}

/**
 * Raised when a data-store credential is missing or a known-weak default. Override for
 * local/testing ONLY with `CONTINUUM_ALLOW_INSECURE=1`.
 */
export class InsecureConfigurationError extends ConfigurationError {
  static {
    InsecureConfigurationError.prototype.name = "InsecureConfigurationError";
  }
  static override readonly defaultMessage: string = "Insecure credential configuration";
  static override readonly defaultErrorCode: string = "INSECURE_CONFIG";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.AUTHENTICATION;
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.CRITICAL;
}

/** Raised when input validation fails. */
export class ValidationError extends OrchestratorError {
  static {
    ValidationError.prototype.name = "ValidationError";
  }
  static override readonly defaultMessage: string = "Validation error";
  static override readonly defaultErrorCode: string = "VALIDATION_ERROR";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.VALIDATION;
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.MEDIUM;

  constructor(
    message?: string | null,
    options: OrchestratorErrorOptions & {
      field?: string | null;
      value?: unknown;
      expected?: string | null;
    } = {},
  ) {
    const { field, value, expected, ...rest } = options;
    const context = ctxOf(rest);
    if (field) context.field = field;
    if (value !== null && value !== undefined) context.value = pySlice(pyStr(value), 0, 100);
    if (expected) context.expected = expected;
    super(message, { ...rest, context });
  }
}

/** Raised when an input scanner or injection-detection check blocks a message. */
export class InputBlockedError extends OrchestratorError {
  static {
    InputBlockedError.prototype.name = "InputBlockedError";
  }
  static override readonly defaultMessage: string = "Input blocked by security policy";
  static override readonly defaultErrorCode: string = "INPUT_BLOCKED";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.VALIDATION;
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.HIGH;

  constructor(
    message?: string | null,
    options: OrchestratorErrorOptions & { reason?: string | null; scanner?: string | null } = {},
  ) {
    const { reason, scanner, ...rest } = options;
    const context = ctxOf(rest);
    if (reason) context.reason = reason;
    if (scanner) context.scanner = scanner;
    super(message, { ...rest, context });
  }
}

/** Base class for observability-related errors. */
export class ObservabilityError extends OrchestratorError {
  static {
    ObservabilityError.prototype.name = "ObservabilityError";
  }
  static override readonly defaultMessage: string = "Observability error";
  static override readonly defaultErrorCode: string = "OBSERVABILITY_ERROR";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.OBSERVABILITY;
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.MEDIUM;
}

/** Raised when Langfuse operations fail. Not reported by default (that would loop). */
export class LangfuseError extends ObservabilityError {
  static {
    LangfuseError.prototype.name = "LangfuseError";
  }
  static override readonly defaultMessage: string = "Langfuse error";
  static override readonly defaultErrorCode: string = "LANGFUSE_ERROR";

  constructor(
    message?: string | null,
    options: OrchestratorErrorOptions & { operation?: string | null } = {},
  ) {
    const { operation, ...rest } = options;
    const context = ctxOf(rest);
    if (operation) context.operation = operation;
    super(message, { ...rest, context, shouldReport: rest.shouldReport ?? false });
  }
}

/** Raised when tracing operations fail. */
export class TracingError extends ObservabilityError {
  static {
    TracingError.prototype.name = "TracingError";
  }
  static override readonly defaultMessage: string = "Tracing error";
  static override readonly defaultErrorCode: string = "TRACING_ERROR";

  constructor(
    message?: string | null,
    options: OrchestratorErrorOptions & {
      traceName?: string | null;
      spanName?: string | null;
    } = {},
  ) {
    const { traceName, spanName, ...rest } = options;
    const context = ctxOf(rest);
    if (traceName) context.trace_name = traceName;
    if (spanName) context.span_name = spanName;
    super(message, { ...rest, context });
  }
}

/** Raised when network operations fail. */
export class NetworkError extends OrchestratorError {
  static {
    NetworkError.prototype.name = "NetworkError";
  }
  static override readonly defaultMessage: string = "Network error";
  static override readonly defaultErrorCode: string = "NETWORK_ERROR";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.NETWORK;
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.HIGH;

  constructor(
    message?: string | null,
    options: OrchestratorErrorOptions & { url?: string | null; statusCode?: number | null } = {},
  ) {
    const { url, statusCode, ...rest } = options;
    const context = ctxOf(rest);
    if (url) context.url = url;
    if (statusCode) context.status_code = statusCode;
    super(message, { ...rest, context });
  }
}

/** Raised when an external provider returns an error. */
export class ProviderError extends OrchestratorError {
  static {
    ProviderError.prototype.name = "ProviderError";
  }
  static override readonly defaultMessage: string = "Provider error";
  static override readonly defaultErrorCode: string = "PROVIDER_ERROR";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.PROVIDER;
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.HIGH;

  constructor(
    message?: string | null,
    options: OrchestratorErrorOptions & {
      provider?: string | null;
      providerErrorCode?: string | null;
    } = {},
  ) {
    const { provider, providerErrorCode, ...rest } = options;
    const context = ctxOf(rest);
    if (provider) context.provider = provider;
    if (providerErrorCode) context.provider_error_code = providerErrorCode;
    super(message, { ...rest, context });
  }
}

/**
 * Wrap any error in an OrchestratorError (returned unchanged if it already is one), keeping the
 * original as `originalError`.
 */
export function wrapException<O extends OrchestratorErrorOptions>(
  error: unknown,
  errorClass: new (message?: string | null, options?: O) => OrchestratorError = OrchestratorError,
  message?: string | null,
  options?: O,
): OrchestratorError {
  if (error instanceof OrchestratorError) return error;
  const original = error instanceof Error ? error : new Error(pyStr(error));
  return new errorClass(message || pyStr(original), { ...options, originalError: original } as O);
}
