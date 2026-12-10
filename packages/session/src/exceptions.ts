// Port of continuum/session/exceptions.py: the session error hierarchy.

/** Options shared by every {@link SessionError} (Python keyword arguments). */
export interface SessionErrorOptions {
  sessionId?: string | null;
  originalError?: Error | null;
}

/** Base exception for session operations. */
export class SessionError extends Error {
  static {
    SessionError.prototype.name = "SessionError";
  }
  readonly sessionId: string | null;
  readonly originalError: Error | null;

  constructor(message: string, options: SessionErrorOptions = {}) {
    super(message, options.originalError ? { cause: options.originalError } : undefined);
    this.sessionId = options.sessionId ?? null;
    this.originalError = options.originalError ?? null;
  }
}

/** Raised when session operations are attempted but sessions are disabled. */
export class SessionNotEnabledError extends SessionError {
  static {
    SessionNotEnabledError.prototype.name = "SessionNotEnabledError";
  }
}

/** Raised when session configuration is invalid. */
export class SessionConfigurationError extends SessionError {
  static {
    SessionConfigurationError.prototype.name = "SessionConfigurationError";
  }
}

/** Raised when connection to Redis fails. */
export class SessionConnectionError extends SessionError {
  static {
    SessionConnectionError.prototype.name = "SessionConnectionError";
  }
}

/** Raised when a session is not found. */
export class SessionNotFoundError extends SessionError {
  static {
    SessionNotFoundError.prototype.name = "SessionNotFoundError";
  }
}

/**
 * Raised when a `session_id` is passed to `runner.run()` but no such session exists in the store.
 * Only in strict mode (`requireSession` on the call, or `SessionConfig.strict_sessions`).
 */
export class SessionNotCreatedError extends SessionError {
  static {
    SessionNotCreatedError.prototype.name = "SessionNotCreatedError";
  }
}

/** Options of {@link SessionMessageLimitError}. */
export interface SessionMessageLimitErrorOptions extends SessionErrorOptions {
  sessionId: string;
  currentCount: number;
  maxMessages: number;
}

/** Raised when session message limit is exceeded. */
export class SessionMessageLimitError extends SessionError {
  static {
    SessionMessageLimitError.prototype.name = "SessionMessageLimitError";
  }
  readonly currentCount: number;
  readonly maxMessages: number;

  constructor(message: string, options: SessionMessageLimitErrorOptions) {
    super(message, options);
    this.currentCount = options.currentCount;
    this.maxMessages = options.maxMessages;
  }
}

/**
 * Raised when a caller touches a session owned by a different principal (only under
 * `session_ownership='enforce'`). The message never names the stored owner.
 */
export class SessionOwnershipError extends SessionError {
  static {
    SessionOwnershipError.prototype.name = "SessionOwnershipError";
  }
}
