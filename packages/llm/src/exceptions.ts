// Port of continuum/llm/exceptions.py: the LLM error taxonomy. Every error is an
// OrchestratorError (reported through the global error reporter at construction). Context keys stay
// snake_case because they reach `toDict()`.
import {
  ErrorCategory,
  ErrorSeverity,
  OrchestratorError,
  type OrchestratorErrorOptions,
} from "@shyftlabs/continuum-core";

/** Python `kwargs.pop("context", {}) or {}`: a non-empty caller dict is reused, an empty one is not. */
const ctxOf = (o: OrchestratorErrorOptions): Record<string, unknown> =>
  o.context && Object.keys(o.context).length > 0 ? o.context : {};

/** Options for {@link LLMError} and its subclasses. */
export interface LLMErrorOptions extends OrchestratorErrorOptions {
  model?: string | null;
  provider?: string | null;
}

/** Base exception for all LLM-related errors. */
export class LLMError extends OrchestratorError {
  static {
    LLMError.prototype.name = "LLMError";
  }
  static override readonly defaultMessage: string = "An LLM error occurred";
  static override readonly defaultErrorCode: string = "LLM_ERROR";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.PROVIDER;
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.HIGH;

  model: string | null;
  provider: string | null;

  constructor(message?: string | null, options: LLMErrorOptions = {}) {
    const { model, provider, ...rest } = options;
    const context = ctxOf(rest);
    if (model) context.model = model;
    if (provider) context.provider = provider;
    super(message, { ...rest, context });
    this.model = model ?? null;
    this.provider = provider ?? null;
  }
}

/** Raised when authentication with the LLM provider fails. */
export class LLMAuthenticationError extends LLMError {
  static {
    LLMAuthenticationError.prototype.name = "LLMAuthenticationError";
  }
  static override readonly defaultMessage: string = "LLM authentication failed";
  static override readonly defaultErrorCode: string = "LLM_AUTH_ERROR";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.AUTHENTICATION;
}

/** Raised when rate limits are exceeded. */
export class LLMRateLimitError extends LLMError {
  static {
    LLMRateLimitError.prototype.name = "LLMRateLimitError";
  }
  static override readonly defaultMessage: string = "LLM rate limit exceeded";
  static override readonly defaultErrorCode: string = "LLM_RATE_LIMIT";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.RATE_LIMIT;
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.MEDIUM;

  retryAfter: number | null;

  constructor(
    message?: string | null,
    options: LLMErrorOptions & { retryAfter?: number | null } = {},
  ) {
    const { retryAfter, ...rest } = options;
    const context = ctxOf(rest);
    if (retryAfter != null) context.retry_after_seconds = retryAfter;
    super(message, { ...rest, context });
    this.retryAfter = retryAfter ?? null;
  }
}

/** Raised when a request times out. */
export class LLMTimeoutError extends LLMError {
  static {
    LLMTimeoutError.prototype.name = "LLMTimeoutError";
  }
  static override readonly defaultMessage: string = "LLM request timed out";
  static override readonly defaultErrorCode: string = "LLM_TIMEOUT";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.TIMEOUT;
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.MEDIUM;

  timeout: number | null;

  constructor(
    message?: string | null,
    options: LLMErrorOptions & { timeout?: number | null } = {},
  ) {
    const { timeout, ...rest } = options;
    const context = ctxOf(rest);
    if (timeout != null) context.timeout_seconds = timeout;
    super(message, { ...rest, context });
    this.timeout = timeout ?? null;
  }
}

/** Raised when the context length is exceeded. */
export class LLMContextLengthError extends LLMError {
  static {
    LLMContextLengthError.prototype.name = "LLMContextLengthError";
  }
  static override readonly defaultMessage: string = "LLM context length exceeded";
  static override readonly defaultErrorCode: string = "LLM_CONTEXT_LENGTH";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.VALIDATION;

  maxTokens: number | null;
  requestedTokens: number | null;

  constructor(
    message?: string | null,
    options: LLMErrorOptions & { maxTokens?: number | null; requestedTokens?: number | null } = {},
  ) {
    const { maxTokens, requestedTokens, ...rest } = options;
    const context = ctxOf(rest);
    if (maxTokens != null) context.max_tokens = maxTokens;
    if (requestedTokens != null) context.requested_tokens = requestedTokens;
    super(message, { ...rest, context });
    this.maxTokens = maxTokens ?? null;
    this.requestedTokens = requestedTokens ?? null;
  }
}

/** Raised when the request is invalid. */
export class LLMInvalidRequestError extends LLMError {
  static {
    LLMInvalidRequestError.prototype.name = "LLMInvalidRequestError";
  }
  static override readonly defaultMessage: string = "Invalid LLM request";
  static override readonly defaultErrorCode: string = "LLM_INVALID_REQUEST";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.VALIDATION;
}

/** Raised when the LLM service is unavailable. */
export class LLMServiceUnavailableError extends LLMError {
  static {
    LLMServiceUnavailableError.prototype.name = "LLMServiceUnavailableError";
  }
  static override readonly defaultMessage: string = "LLM service unavailable";
  static override readonly defaultErrorCode: string = "LLM_SERVICE_UNAVAILABLE";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.NETWORK;
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.HIGH;
}

/** Raised when all fallback models have been exhausted. */
export class LLMFallbackExhaustedError extends LLMError {
  static {
    LLMFallbackExhaustedError.prototype.name = "LLMFallbackExhaustedError";
  }
  static override readonly defaultMessage: string = "All LLM fallback models exhausted";
  static override readonly defaultErrorCode: string = "LLM_FALLBACK_EXHAUSTED";
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.CRITICAL;

  attemptedModels: string[];
  errors: Error[];

  constructor(
    message?: string | null,
    options: LLMErrorOptions & { attemptedModels?: string[] | null; errors?: Error[] | null } = {},
  ) {
    const { attemptedModels, errors, ...rest } = options;
    const context = ctxOf(rest);
    if (attemptedModels?.length) context.attempted_models = attemptedModels;
    if (errors?.length) {
      context.error_count = errors.length;
      context.error_types = errors.map((e) => e.name);
    }
    super(message, { ...rest, context });
    this.attemptedModels = attemptedModels ?? [];
    this.errors = errors ?? [];
  }
}

/** Raised when a tool call fails. */
export class LLMToolCallError extends LLMError {
  static {
    LLMToolCallError.prototype.name = "LLMToolCallError";
  }
  static override readonly defaultMessage: string = "LLM tool call failed";
  static override readonly defaultErrorCode: string = "LLM_TOOL_CALL_ERROR";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.INTERNAL;

  toolName: string | null;
  toolArguments: Record<string, unknown> | null;

  constructor(
    message?: string | null,
    options: LLMErrorOptions & {
      toolName?: string | null;
      toolArguments?: Record<string, unknown> | null;
    } = {},
  ) {
    const { toolName, toolArguments, ...rest } = options;
    const context = ctxOf(rest);
    if (toolName) context.tool_name = toolName;
    if (toolArguments && Object.keys(toolArguments).length > 0)
      context.tool_arguments = toolArguments;
    super(message, { ...rest, context });
    this.toolName = toolName ?? null;
    this.toolArguments = toolArguments ?? null;
  }
}

/** Raised when streaming fails. */
export class LLMStreamingError extends LLMError {
  static {
    LLMStreamingError.prototype.name = "LLMStreamingError";
  }
  static override readonly defaultMessage: string = "LLM streaming failed";
  static override readonly defaultErrorCode: string = "LLM_STREAMING_ERROR";
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.MEDIUM;
}

/** Raised when content is filtered by the provider. */
export class LLMContentFilterError extends LLMError {
  static {
    LLMContentFilterError.prototype.name = "LLMContentFilterError";
  }
  static override readonly defaultMessage: string = "Content filtered by LLM provider";
  static override readonly defaultErrorCode: string = "LLM_CONTENT_FILTER";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.VALIDATION;
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.MEDIUM;

  filterReason: string | null;

  constructor(
    message?: string | null,
    options: LLMErrorOptions & { filterReason?: string | null } = {},
  ) {
    const { filterReason, ...rest } = options;
    const context = ctxOf(rest);
    if (filterReason) context.filter_reason = filterReason;
    super(message, { ...rest, context });
    this.filterReason = filterReason ?? null;
  }
}
