// Port of continuum/memory/exceptions.py: memory errors on the OrchestratorError hierarchy.
// Python's class shadows the builtin `MemoryError`; `ContinuumMemoryError` is an alias for imports
// that want to avoid the shadowing feel. Context keys are added only when their value is truthy.
import {
  ErrorCategory,
  ErrorSeverity,
  OrchestratorError,
  type OrchestratorErrorOptions,
} from "@shyftlabs/continuum-core";

type Opts<K extends string> = OrchestratorErrorOptions & { [P in K]?: string | null };

/** Python `context or {}` plus the truthy extra keys, in declaration order. */
function withContext(
  options: OrchestratorErrorOptions,
  extra: Record<string, string | null | undefined>,
): Record<string, unknown> {
  const context = options.context && Object.keys(options.context).length > 0 ? options.context : {};
  for (const [k, v] of Object.entries(extra)) if (v) context[k] = v;
  return context;
}

/** Base exception for memory-related errors. */
export class MemoryError extends OrchestratorError {
  static {
    MemoryError.prototype.name = "MemoryError";
  }
  static override readonly defaultMessage: string = "Memory operation failed";
  static override readonly defaultErrorCode: string = "MEMORY_ERROR";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.INTERNAL;
  // Memory errors usually shouldn't break the app.
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.MEDIUM;
}

/** Alias of {@link MemoryError} (Python's name shadows a builtin). */
export const ContinuumMemoryError: typeof MemoryError = MemoryError;
export type ContinuumMemoryError = MemoryError;

/** Raised when there's a memory configuration issue. */
export class MemoryConfigurationError extends MemoryError {
  static {
    MemoryConfigurationError.prototype.name = "MemoryConfigurationError";
  }
  static override readonly defaultMessage: string = "Memory configuration error";
  static override readonly defaultErrorCode: string = "MEMORY_CONFIG_ERROR";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.CONFIGURATION;
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.HIGH;

  constructor(message?: string | null, options: Opts<"configKey"> = {}) {
    const { configKey, ...rest } = options;
    super(message, { ...rest, context: withContext(rest, { config_key: configKey }) });
  }
}

/** Raised when memory operations are attempted but memory is disabled. */
export class MemoryNotEnabledError extends MemoryError {
  static {
    MemoryNotEnabledError.prototype.name = "MemoryNotEnabledError";
  }
  static override readonly defaultMessage: string = "Memory is not enabled";
  static override readonly defaultErrorCode: string = "MEMORY_NOT_ENABLED";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.CONFIGURATION;
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.LOW;
}

/** Raised when connection to the vector store fails. */
export class MemoryConnectionError extends MemoryError {
  static {
    MemoryConnectionError.prototype.name = "MemoryConnectionError";
  }
  static override readonly defaultMessage: string = "Failed to connect to vector store";
  static override readonly defaultErrorCode: string = "MEMORY_CONNECTION_ERROR";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.NETWORK;
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.HIGH;

  constructor(message?: string | null, options: Opts<"vectorStore" | "host"> = {}) {
    const { vectorStore, host, ...rest } = options;
    super(message, {
      ...rest,
      context: withContext(rest, { vector_store: vectorStore, host }),
    });
  }
}

/** Raised when memory search fails. */
export class MemorySearchError extends MemoryError {
  static {
    MemorySearchError.prototype.name = "MemorySearchError";
  }
  static override readonly defaultMessage: string = "Memory search failed";
  static override readonly defaultErrorCode: string = "MEMORY_SEARCH_ERROR";
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.MEDIUM;

  constructor(message?: string | null, options: Opts<"query"> = {}) {
    const { query, ...rest } = options;
    super(message, { ...rest, context: withContext(rest, { query }) });
  }
}

/** Raised when adding memory fails. */
export class MemoryAddError extends MemoryError {
  static {
    MemoryAddError.prototype.name = "MemoryAddError";
  }
  static override readonly defaultMessage: string = "Failed to add memory";
  static override readonly defaultErrorCode: string = "MEMORY_ADD_ERROR";
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.MEDIUM;
}

/** Raised when deleting memory fails. */
export class MemoryDeleteError extends MemoryError {
  static {
    MemoryDeleteError.prototype.name = "MemoryDeleteError";
  }
  static override readonly defaultMessage: string = "Failed to delete memory";
  static override readonly defaultErrorCode: string = "MEMORY_DELETE_ERROR";
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.MEDIUM;

  constructor(message?: string | null, options: Opts<"memoryId"> = {}) {
    const { memoryId, ...rest } = options;
    super(message, { ...rest, context: withContext(rest, { memory_id: memoryId }) });
  }
}

/** Raised when updating memory fails. */
export class MemoryUpdateError extends MemoryError {
  static {
    MemoryUpdateError.prototype.name = "MemoryUpdateError";
  }
  static override readonly defaultMessage: string = "Failed to update memory";
  static override readonly defaultErrorCode: string = "MEMORY_UPDATE_ERROR";
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.MEDIUM;

  constructor(message?: string | null, options: Opts<"memoryId"> = {}) {
    const { memoryId, ...rest } = options;
    super(message, { ...rest, context: withContext(rest, { memory_id: memoryId }) });
  }
}

/** Raised when required memory identifiers are missing or invalid. */
export class MemoryIdentifierError extends MemoryError {
  static {
    MemoryIdentifierError.prototype.name = "MemoryIdentifierError";
  }
  static override readonly defaultMessage: string = "Invalid or missing memory identifiers";
  static override readonly defaultErrorCode: string = "MEMORY_IDENTIFIER_ERROR";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.VALIDATION;
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.MEDIUM;

  constructor(
    message?: string | null,
    options: Opts<"requiredIdentifier" | "isolationLevel"> = {},
  ) {
    const { requiredIdentifier, isolationLevel, ...rest } = options;
    super(message, {
      ...rest,
      context: withContext(rest, {
        required_identifier: requiredIdentifier,
        isolation_level: isolationLevel,
      }),
    });
  }
}

/**
 * TS-only (spec 05 §4.9): Python's `mark_reviewed` imports a `MemoryNotFoundError` that
 * memory/exceptions.py never defines. Raised when a memory row does not exist.
 */
export class MemoryNotFoundError extends MemoryError {
  static {
    MemoryNotFoundError.prototype.name = "MemoryNotFoundError";
  }
  static override readonly defaultMessage: string = "Memory not found";
  static override readonly defaultErrorCode: string = "MEMORY_NOT_FOUND";
  static override readonly defaultCategory: ErrorCategory = ErrorCategory.VALIDATION;
  static override readonly defaultSeverity: ErrorSeverity = ErrorSeverity.MEDIUM;

  constructor(message?: string | null, options: Opts<"memoryId"> = {}) {
    const { memoryId, ...rest } = options;
    super(message, { ...rest, context: withContext(rest, { memory_id: memoryId }) });
  }
}
