// TracingManager from continuum/observability/tracing.py (spec 06 §3.6). Python's
// `with manager.trace()/span()` become `traceScope`/`spanScope` (a sync or async callback) plus the
// imperative `enterTrace/exitTrace` and `enterSpan/exitSpan` pairs.
import { getLogger, pyStr } from "@shyftlabs/continuum-core";
import type { ProviderManager } from "./provider-manager.js";
import {
  forkTraceContext,
  getCurrentSessionId,
  getCurrentSpanClient,
  getCurrentSpanId,
  getCurrentTraceClient,
  getCurrentTraceId,
  getCurrentUserId,
  internals,
  type ObservationClient,
  restoreTraceContext,
  setTraceContext,
  type TraceContextToken,
  TraceScope,
} from "./trace-context.js";
import { type ChildSpanOptions, Span, SpanData, SpanLevel, Trace, TraceData } from "./tracing.js";

const logger = getLogger("continuum.observability.tracing");

/** Options of `TracingManager.traceScope` / `enterTrace` (Python `trace()` keywords). */
export interface TraceScopeOptions {
  user_id?: string | null;
  session_id?: string | null;
  input?: unknown;
  metadata?: Record<string, unknown> | null;
  tags?: string[] | null;
}

/** Options of `TracingManager.createTrace`. */
export interface CreateTraceOptions extends TraceScopeOptions {
  version?: string | null;
  /** Accepted but not passed to the provider (parity). */
  release?: string | null;
  public?: boolean;
  /** Create the trace even if one exists in context. */
  force?: boolean;
}

/** An entered trace scope, closed with `exitTrace`. */
export interface TraceHandle {
  trace: Trace;
  scope: TraceScope;
}

/** An entered span scope, closed with `exitSpan`. */
export interface SpanHandle {
  span: Span;
  token: TraceContextToken | null;
}

const errorName = (e: unknown): string => (e instanceof Error ? e.name : typeof e);

function isThenable(v: unknown): v is PromiseLike<unknown> {
  return (
    (typeof v === "object" || typeof v === "function") &&
    v !== null &&
    typeof (v as { then?: unknown }).then === "function"
  );
}

/** Runs `body` (sync, or until its promise settles), then `exit` with the thrown error if any. */
function settle<R>(body: () => R, exit: (...error: [] | [unknown]) => void): R {
  let result: R;
  try {
    result = body();
  } catch (e) {
    exit(e);
    throw e;
  }
  if (!isThenable(result)) {
    exit();
    return result;
  }
  return Promise.resolve(result).then(
    (v) => {
      exit();
      return v;
    },
    (e: unknown) => {
      exit(e);
      throw e;
    },
  ) as R;
}

/** Manages tracing: the main entry point for creating traces and spans over the async-safe context. */
export class TracingManager {
  _providerManager: ProviderManager | null = null;

  /** Get or create the ProviderManager instance. */
  _getProviderManager(): ProviderManager {
    this._providerManager ??= internals.getProviderManager();
    return this._providerManager;
  }

  /** The current trace from context (both client and id must be set). */
  get _currentTrace(): Trace | null {
    const client = getCurrentTraceClient();
    const id = getCurrentTraceId();
    return client && id ? new Trace(client, TraceData({ id, name: "context-trace" })) : null;
  }

  /** The current span from context (both client and id must be set). */
  get _currentSpan(): Span | null {
    const client = getCurrentSpanClient();
    const id = getCurrentSpanId();
    return client && id ? new Span(client, SpanData({ id, name: "context-span" })) : null;
  }

  /**
   * Create a new trace and set it in context (without restore). With a trace already in context
   * and no `force`, returns a wrapper over the existing client, or null when there is no client.
   */
  createTrace(name: string, options: CreateTraceOptions = {}): Trace | null {
    const { user_id, session_id, input, metadata, tags, version, release } = options;
    const isPublic = options.public ?? false;
    if (!options.force) {
      const existingTraceId = getCurrentTraceId();
      if (existingTraceId) {
        logger.warning(
          "Attempted to create trace '%s' but trace %s already exists in context. Returning existing trace context. Use force=True to override.",
          name,
          existingTraceId,
        );
        const existingClient = getCurrentTraceClient();
        // parity: no client -> null; with a client the wrapper gets a new uuid, not the context id.
        if (!existingClient) return null;
        const data = TraceData({
          name,
          user_id: user_id || getCurrentUserId(),
          session_id: session_id || getCurrentSessionId(),
          input,
          metadata: metadata || {},
          tags: tags || [],
          version,
          release,
          public: isPublic,
        });
        return new Trace(existingClient, data);
      }
    }
    const data = TraceData({
      name,
      user_id,
      session_id,
      input,
      metadata: metadata || {},
      tags: tags || [],
      version,
      release,
      public: isPublic,
    });
    const manager = this._getProviderManager();
    let langfuseTrace: ObservationClient | null = null;
    if (manager?.isEnabled) {
      try {
        // parity: data.id is not passed, so the context trace_id is not the provider's trace id.
        langfuseTrace = manager.trace(name, {
          user_id,
          session_id,
          input,
          metadata,
          tags,
          version,
          public: isPublic,
        }) as ObservationClient | null;
        logger.debug("Created trace '%s' with ID %s", name, data.id);
      } catch (e) {
        logger.warning("Failed to create trace via ProviderManager: %s", e);
      }
    }
    const trace = new Trace(langfuseTrace, data);
    setTraceContext({ trace_id: data.id, trace_client: langfuseTrace, user_id, session_id });
    return trace;
  }

  /**
   * `__enter__` of Python's `trace()`: createTrace (whose context set is never restored), then a
   * TraceScope. Throws TypeError when createTrace returns null, as Python raises AttributeError.
   */
  enterTrace(name: string, options: TraceScopeOptions = {}): TraceHandle {
    const trace = this.createTrace(name, options) as Trace;
    const scope = new TraceScope({
      trace_id: trace.id,
      trace_client: trace._langfuseTrace,
      user_id: options.user_id,
      session_id: options.session_id,
    }).enter();
    return { trace, scope };
  }

  /** `__exit__` of `trace()`: records a propagating `error` (if given), then restores the scope. */
  exitTrace(handle: TraceHandle, ...thrown: [] | [unknown]): void {
    if (thrown.length > 0) {
      const { trace } = handle;
      const error = thrown[0];
      trace.update({ metadata: { error: pyStr(error), error_type: errorName(error) } });
      trace.event("error", {
        output: { error: pyStr(error), type: errorName(error) },
        level: SpanLevel.ERROR,
      });
    }
    handle.scope.exit();
  }

  /**
   * Python `with manager.trace(...) as trace`: runs `fn` (sync or async) inside the trace scope.
   * parity: the context set by createTrace stays in the caller after the scope ends.
   */
  traceScope<R>(name: string, options: TraceScopeOptions, fn: (trace: Trace) => R): R {
    const trace = this.createTrace(name, options) as Trace;
    return forkTraceContext(() => {
      const scope = new TraceScope({
        trace_id: trace.id,
        trace_client: trace._langfuseTrace,
        user_id: options.user_id,
        session_id: options.session_id,
      }).enter();
      return settle(
        () => fn(trace),
        (...error) => this.exitTrace({ trace, scope }, ...error),
      );
    });
  }

  /** `__enter__` of Python's `span()`: a child of the current span or trace, else a dummy span. */
  enterSpan(name: string, options: ChildSpanOptions = {}): SpanHandle {
    const parent = this._currentSpan ?? this._currentTrace;
    if (parent === null) {
      const { input, metadata, level = SpanLevel.DEFAULT } = options;
      const data = SpanData({ name, input, metadata: metadata || {}, level });
      return { span: new Span(null, data), token: null };
    }
    const span = parent.span(name, options);
    const token = setTraceContext({ span_id: span.id, span_client: span._langfuseSpan });
    return { span, token };
  }

  /** `__exit__` of `span()`: ends the span (as ERROR when `error` is given) and restores context. */
  exitSpan(handle: SpanHandle, ...thrown: [] | [unknown]): void {
    const { span, token } = handle;
    try {
      if (thrown.length > 0) {
        const error = thrown[0];
        span.end({
          metadata: { error: pyStr(error), error_type: errorName(error) },
          level: SpanLevel.ERROR,
          status_message: pyStr(error),
        });
      }
    } finally {
      if (span._data.end_time === null) span.end();
      if (token !== null) restoreTraceContext(token);
    }
  }

  /** Python `with manager.span(...) as span`: runs `fn` (sync or async) inside the span. */
  spanScope<R>(name: string, options: ChildSpanOptions, fn: (span: Span) => R): R {
    return forkTraceContext(() => {
      const handle = this.enterSpan(name, options);
      return settle(
        () => fn(handle.span),
        (...error) => this.exitSpan(handle, ...error),
      );
    });
  }

  /** Get the current trace context. */
  getCurrentTrace(): Trace | null {
    return this._currentTrace;
  }

  /** Get the current span context. */
  getCurrentSpan(): Span | null {
    return this._currentSpan;
  }

  /** Flush all pending events. */
  async flush(): Promise<void> {
    const manager = this._getProviderManager();
    if (!manager) return;
    try {
      await manager.flush();
    } catch (e) {
      logger.warning("Failed to flush via ProviderManager: %s", e);
    }
  }

  /** Shutdown the tracing manager and flush all events. */
  async shutdown(): Promise<void> {
    await this.flush();
    const manager = this._getProviderManager();
    if (!manager) return;
    try {
      await manager.shutdown();
    } catch (e) {
      logger.warning("Failed to shutdown via ProviderManager: %s", e);
    }
  }
}

/**
 * Where agent code gets its TracingManager (Python tests patch `observability.TracingManager`);
 * tests replace `create` (spec 06 §5.2).
 */
export const tracingManagerFactory: { create: () => TracingManager } = {
  create: () => new TracingManager(),
};
