// Port of continuum/core/context.py: execution context over six ContextVars.
// These vars are separate from trace_context's and logging's (spec 06 section 3.1): core's user id
// is telemetry only and must never satisfy a principal check.
import { type ContextVar, createContextVar } from "./compat/context-var.js";
import { pyIsoformat } from "./compat/py-iso.js";

export const _traceIdVar: ContextVar<string | null> = createContextVar<string | null>(
  "trace_id",
  null,
);
export const _spanIdVar: ContextVar<string | null> = createContextVar<string | null>(
  "span_id",
  null,
);
export const _userIdVar: ContextVar<string | null> = createContextVar<string | null>(
  "user_id",
  null,
);
export const _sessionIdVar: ContextVar<string | null> = createContextVar<string | null>(
  "session_id",
  null,
);
export const _runIdVar: ContextVar<string | null> = createContextVar<string | null>("run_id", null);
export const _agentNameVar: ContextVar<string | null> = createContextVar<string | null>(
  "agent_name",
  null,
);

/** The six context ids; omitted or null means "not set". */
export interface ContextIds {
  traceId?: string | null;
  spanId?: string | null;
  userId?: string | null;
  sessionId?: string | null;
  runId?: string | null;
  agentName?: string | null;
}

/** Options for `new ExecutionContext(...)`. */
export interface ExecutionContextOptions extends ContextIds {
  metadata?: Record<string, unknown>;
  createdAt?: Date;
}

/**
 * Immutable execution context for a single operation.
 *
 * This is the context that flows through all SDK operations.
 */
export class ExecutionContext {
  traceId: string | null;
  spanId: string | null;
  userId: string | null;
  sessionId: string | null;
  runId: string | null;
  agentName: string | null;
  metadata: Record<string, unknown>;
  createdAt: Date;

  constructor(options: ExecutionContextOptions = {}) {
    this.traceId = options.traceId ?? null;
    this.spanId = options.spanId ?? null;
    this.userId = options.userId ?? null;
    this.sessionId = options.sessionId ?? null;
    this.runId = options.runId ?? null;
    this.agentName = options.agentName ?? null;
    this.metadata = options.metadata ?? {};
    this.createdAt = options.createdAt ?? new Date();
  }

  /** Convert to dictionary (snake_case keys, `created_at` as Python isoformat). */
  toDict(): Record<string, unknown> {
    return {
      trace_id: this.traceId,
      span_id: this.spanId,
      user_id: this.userId,
      session_id: this.sessionId,
      run_id: this.runId,
      agent_name: this.agentName,
      metadata: this.metadata,
      created_at: pyIsoformat(this.createdAt.getTime() * 1000),
    };
  }

  /** Create new context with updated span_id. */
  withSpan(spanId: string): ExecutionContext {
    return new ExecutionContext({ ...this, spanId, metadata: { ...this.metadata } });
  }

  /** Create new context with updated agent_name. */
  withAgent(agentName: string): ExecutionContext {
    return new ExecutionContext({ ...this, agentName, metadata: { ...this.metadata } });
  }
}

/** Token for restoring previous context: the six prior values. */
export interface ContextToken {
  traceId: string | null;
  spanId: string | null;
  userId: string | null;
  sessionId: string | null;
  runId: string | null;
  agentName: string | null;
}

const VARS = {
  traceId: _traceIdVar,
  spanId: _spanIdVar,
  userId: _userIdVar,
  sessionId: _sessionIdVar,
  runId: _runIdVar,
  agentName: _agentNameVar,
} as const;
const KEYS = Object.keys(VARS) as (keyof ContextToken)[];

/**
 * Manages execution context using context variables for async safety.
 *
 * Example:
 * ```ts
 * const m = new ContextManager();
 * m.context({ traceId: "trace-123", userId: "user-456" }).run(() => {
 *   m.getCurrent().traceId; // "trace-123"
 *   m.spanContext("span-789").run(() => m.getCurrent().spanId); // "span-789"
 * });
 * ```
 */
export class ContextManager {
  /** Get the current execution context (new object, empty metadata, fresh `createdAt`). */
  getCurrent(): ExecutionContext {
    return new ExecutionContext(this.#snapshot());
  }

  #snapshot(): ContextToken {
    return {
      traceId: _traceIdVar.get(),
      spanId: _spanIdVar.get(),
      userId: _userIdVar.get(),
      sessionId: _sessionIdVar.get(),
      runId: _runIdVar.get(),
      agentName: _agentNameVar.get(),
    };
  }

  /** Set the given (non-null) values and return a token holding the prior values. */
  setContext(ids: ContextIds = {}): ContextToken {
    const token = this.#snapshot();
    for (const k of KEYS) {
      const v = ids[k];
      if (v !== null && v !== undefined) VARS[k].set(v);
    }
    return token;
  }

  /** Restore context from token: sets every prior value (not a token reset). */
  restoreContext(token: ContextToken): void {
    for (const k of KEYS) VARS[k].set(token[k]);
  }

  /** Clear all context values. */
  clearContext(): void {
    for (const k of KEYS) VARS[k].set(null);
  }

  /** Scope that sets the given values on enter and restores them on exit. */
  context(ids: ContextIds = {}): ContextScope {
    return new ContextScope(this, ids);
  }

  /** Create context for a new span, preserving other values. */
  spanContext(spanId: string): ContextScope {
    return new ContextScope(this, { spanId });
  }

  /** Create context for an agent, preserving other values. */
  agentContext(agentName: string): ContextScope {
    return new ContextScope(this, { agentName });
  }
}

/**
 * Context scope for automatic context restoration (Python `with` / `async with`).
 * Use `enter()`/`exit()` as a pair, or `run(fn)` / `runAsync(fn)`.
 */
export class ContextScope {
  readonly #manager: ContextManager;
  readonly #ids: ContextIds;
  #token: ContextToken | null = null;

  constructor(manager: ContextManager, ids: ContextIds = {}) {
    this.#manager = manager;
    this.#ids = ids;
  }

  /** Enter context; returns the resulting execution context. */
  enter(): ExecutionContext {
    this.#token = this.#manager.setContext(this.#ids);
    return this.#manager.getCurrent();
  }

  /** Exit context and restore previous values. */
  exit(): void {
    if (this.#token !== null) this.#manager.restoreContext(this.#token);
  }

  /** Runs `fn` inside the scope (sync). */
  run<R>(fn: (ctx: ExecutionContext) => R): R {
    const ctx = this.enter();
    try {
      return fn(ctx);
    } finally {
      this.exit();
    }
  }

  /** Runs `fn` inside the scope and restores once its promise settles. */
  runAsync<R>(fn: (ctx: ExecutionContext) => Promise<R>): Promise<R> {
    // Fork a child context first: a restore after an await is invisible to the caller, so
    // without the fork the caller would keep the values set by enter().
    return _traceIdVar.run(_traceIdVar.get(), async () => {
      const ctx = this.enter();
      try {
        return await fn(ctx);
      } finally {
        this.exit();
      }
    });
  }
}

let globalContextManager: ContextManager | null = null;

/** Get the global context manager. */
export function getContextManager(): ContextManager {
  globalContextManager ??= new ContextManager();
  return globalContextManager;
}

/** Get current execution context. */
export function getCurrentContext(): ExecutionContext {
  return getContextManager().getCurrent();
}

/** Get current trace ID. */
export const getTraceId = (): string | null => _traceIdVar.get();
/** Get current span ID. */
export const getSpanId = (): string | null => _spanIdVar.get();
/** Get current user ID. */
export const getUserId = (): string | null => _userIdVar.get();
/** Get current session ID. */
export const getSessionId = (): string | null => _sessionIdVar.get();
/** Get current run ID. */
export const getRunId = (): string | null => _runIdVar.get();
/** Get current agent name. */
export const getAgentName = (): string | null => _agentNameVar.get();
