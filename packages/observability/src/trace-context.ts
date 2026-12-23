// Port of continuum/observability/trace_context.py: async-safe trace context (9 context vars),
// TraceScope, SpanScope (the single chokepoint every span passes through: truncation plus
// label-aware redaction), truncateData and the metadata builders (spec 06 §3.1, §3.2, §3.6).
// Options keep the Python keyword names (snake_case); provider client calls use the Langfuse JS
// SDK's camelCase body keys (spec 06 §4.2).
import {
  type ContextVar,
  createContextVar,
  getLogger,
  isPolicyDenied,
  pyRound,
  pySlice,
  pyStr,
  redactMedia,
  type Token,
} from "@shyftlabs/continuum-core";
import { redactForTelemetry } from "./data-redaction.js";
import { getProviderManager } from "./provider-manager.js";
import { pyArgsStr, truncateData } from "./trace-context-data.js";

export { MAX_TRACE_DATA_SIZE, truncateData } from "./trace-context-data.js";

const logger = getLogger("continuum.observability.trace_context");

/** A provider observation client (Langfuse `LangfuseTraceClient` / `LangfuseSpanClient`). */
export interface ObservationClient {
  span(body: Record<string, unknown>): unknown;
  generation(body: Record<string, unknown>): unknown;
  event(body: Record<string, unknown>): unknown;
  score(body: Record<string, unknown>): unknown;
  update(body: Record<string, unknown>): unknown;
  end(body?: Record<string, unknown>): unknown;
  getTraceUrl?(): string;
}

type Client = ObservationClient | null;
type Id = string | null;

const _traceId: ContextVar<Id> = createContextVar<Id>("observability_trace_id", null);
const _traceClient: ContextVar<Client> = createContextVar<Client>(
  "observability_trace_client",
  null,
);
const _spanId: ContextVar<Id> = createContextVar<Id>("observability_span_id", null);
const _spanClient: ContextVar<Client> = createContextVar<Client>("observability_span_client", null);
const _userId: ContextVar<Id> = createContextVar<Id>("observability_user_id", null);
const _sessionId: ContextVar<Id> = createContextVar<Id>("observability_session_id", null);
const _agentName: ContextVar<Id> = createContextVar<Id>("observability_agent_name", null);
const _runId: ContextVar<Id> = createContextVar<Id>("observability_run_id", null);
const _samplingEnabled: ContextVar<boolean> = createContextVar("observability_sampling", true);

/** Token for restoring previous trace context. */
export interface TraceContextToken {
  traceIdToken: Token<Id>;
  traceClientToken: Token<Client>;
  spanIdToken: Token<Id>;
  spanClientToken: Token<Client>;
  userIdToken: Token<Id>;
  sessionIdToken: Token<Id>;
  agentNameToken: Token<Id>;
  runIdToken: Token<Id>;
}

/** Trace context values (Python keyword arguments of `set_trace_context`). */
export interface TraceContextValues {
  trace_id?: string | null;
  trace_client?: ObservationClient | null;
  span_id?: string | null;
  span_client?: ObservationClient | null;
  user_id?: string | null;
  session_id?: string | null;
  agent_name?: string | null;
  run_id?: string | null;
}

/** Get current trace ID (async-safe). */
export function getCurrentTraceId(): string | null {
  return _traceId.get();
}

/** Get current Langfuse trace client (async-safe). */
export function getCurrentTraceClient(): ObservationClient | null {
  return _traceClient.get();
}

/** Get current span ID (async-safe). */
export function getCurrentSpanId(): string | null {
  return _spanId.get();
}

/** Get current Langfuse span client (async-safe). */
export function getCurrentSpanClient(): ObservationClient | null {
  return _spanClient.get();
}

/** Get current user ID (async-safe). */
export function getCurrentUserId(): string | null {
  return _userId.get();
}

/** Get current session ID (async-safe). */
export function getCurrentSessionId(): string | null {
  return _sessionId.get();
}

/** Get current agent name (async-safe). */
export function getCurrentAgentName(): string | null {
  return _agentName.get();
}

/** Get current run ID (async-safe). */
export function getCurrentRunId(): string | null {
  return _runId.get();
}

/** Check if sampling is enabled for current context. */
export function isSamplingEnabled(): boolean {
  return _samplingEnabled.get();
}

/** The parent observation ID for child spans: span_id if in a span context, otherwise trace_id. */
export function getParentObservationId(): string | null {
  return _spanId.get() || _traceId.get();
}

/** The parent client for child spans: the span client if in a span context, else the trace client. */
export function getParentClient(): ObservationClient | null {
  return _spanClient.get() || _traceClient.get();
}

/**
 * Set trace context values and return a token for restoration. Every one of the 8 vars gets a
 * token; a null/undefined argument re-sets the current value, so it cannot clear a var.
 */
export function setTraceContext(values: TraceContextValues = {}): TraceContextToken {
  const keep = <T>(v: ContextVar<T>, x: T | undefined): Token<T> => v.set(x != null ? x : v.get());
  return {
    traceIdToken: keep(_traceId, values.trace_id),
    traceClientToken: keep(_traceClient, values.trace_client),
    spanIdToken: keep(_spanId, values.span_id),
    spanClientToken: keep(_spanClient, values.span_client),
    userIdToken: keep(_userId, values.user_id),
    sessionIdToken: keep(_sessionId, values.session_id),
    agentNameToken: keep(_agentName, values.agent_name),
    runIdToken: keep(_runId, values.run_id),
  };
}

/** Restore previous trace context from token. */
export function restoreTraceContext(token: TraceContextToken): void {
  _traceId.reset(token.traceIdToken);
  _traceClient.reset(token.traceClientToken);
  _spanId.reset(token.spanIdToken);
  _spanClient.reset(token.spanClientToken);
  _userId.reset(token.userIdToken);
  _sessionId.reset(token.sessionIdToken);
  _agentName.reset(token.agentNameToken);
  _runId.reset(token.runIdToken);
}

/** Clear all trace context values (sampling is left alone). */
export function clearTraceContext(): void {
  _traceId.set(null);
  _traceClient.set(null);
  _spanId.set(null);
  _spanClient.set(null);
  _userId.set(null);
  _sessionId.set(null);
  _agentName.set(null);
  _runId.set(null);
}

/** Set sampling enabled state. */
export function setSamplingEnabled(enabled: boolean): Token<boolean> {
  return _samplingEnabled.set(enabled);
}

/** Runs `fn` in a forked context, so a restore after an await cannot leave values in the caller. */
export function forkTraceContext<R>(fn: () => R): R {
  return _traceId.run(_traceId.get(), fn);
}

/**
 * Trace scope: sets up trace context on `enter()` and restores it on `exit()`. `run`/`runAsync`
 * and `using`/`await using` stand in for Python's `with`/`async with`.
 */
export class TraceScope {
  _token: TraceContextToken | null = null;
  readonly #values: TraceContextValues;

  constructor(values: TraceContextValues = {}) {
    this.#values = { ...values };
  }

  /** `__enter__`. */
  enter(): this {
    this._token = setTraceContext(this.#values);
    return this;
  }

  /** `__exit__`: restores only if a token exists. */
  exit(): void {
    if (this._token) restoreTraceContext(this._token);
  }

  /** Runs `fn` inside the scope (sync). */
  run<R>(fn: (scope: this) => R): R {
    this.enter();
    try {
      return fn(this);
    } finally {
      this.exit();
    }
  }

  /** Runs `fn` inside the scope in a forked context and restores once its promise settles. */
  runAsync<R>(fn: (scope: this) => Promise<R>): Promise<R> {
    return forkTraceContext(async () => {
      this.enter();
      try {
        return await fn(this);
      } finally {
        this.exit();
      }
    });
  }

  [Symbol.dispose](): void {
    this.exit();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.exit();
  }
}

/** SpanScope options (Python keyword-only arguments). */
export interface SpanScopeOptions {
  input?: unknown;
  metadata?: Record<string, unknown> | null;
  level?: string;
}

/**
 * Creates a child span of the current context and updates the context. Input and output go
 * through {@link truncateData} and label-aware redaction here, so every span is covered.
 */
export class SpanScope {
  name: string;
  input: unknown;
  metadata: Record<string, unknown>;
  level: string;
  _token: TraceContextToken | null = null;
  _spanClient: ObservationClient | null = null;
  _spanId: string | null = null;
  _startTime = 0;
  _output: unknown = null;
  _error: string | null = null;

  constructor(name: string, options: SpanScopeOptions = {}) {
    this.name = name;
    this.input = options.input ?? null;
    this.metadata = options.metadata || {};
    this.level = options.level ?? "DEFAULT";
  }

  /** Create the span using the parent client or the provider manager. Never creates a trace. */
  _createSpan(): void {
    const parent = internals.getParentClient();
    this._spanId = crypto.randomUUID();
    this._startTime = Date.now() / 1000;
    try {
      // mask_secrets=False: span payloads are arbitrary data; token-usage fields must survive.
      const truncatedInput = redactForTelemetry(truncateData(this.input), { maskSecrets: false });
      if (parent != null) {
        this._spanClient = parent.span({
          id: this._spanId,
          name: this.name,
          input: truncatedInput,
          metadata: this.metadata,
          level: this.level,
        }) as ObservationClient | null;
        this._token = setTraceContext({ span_id: this._spanId, span_client: this._spanClient });
        return;
      }
      const manager = internals.getProviderManager();
      const traceId = getCurrentTraceId();
      if (!traceId) {
        logger.debug(
          "Skipping span '%s' - no trace context exists yet. This is normal for operations that occur before trace creation.",
          this.name,
        );
        this._spanClient = null;
        return;
      }
      if (!manager.isEnabled) {
        logger.debug("Provider manager not enabled, skipping span '%s'", this.name);
        return;
      }
      const parentObsId = getParentObservationId();
      // parity: no id is passed, so the context span_id differs from the provider's span id.
      const result = manager.span({
        trace_id: traceId,
        parent_observation_id: parentObsId,
        name: this.name,
        input: truncatedInput,
        metadata: this.metadata,
        level: this.level,
      }) as ObservationClient | null;
      this._spanClient = result;
      if (result != null) {
        this._token = setTraceContext({ span_id: this._spanId, span_client: result });
        logger.debug(
          "Created span '%s' under trace %s (parent_obs_id=%s)",
          this.name,
          traceId,
          parentObsId,
        );
      } else {
        logger.debug("No provider created span '%s' (may be disabled or not sampled)", this.name);
      }
    } catch (e) {
      logger.warning("Failed to create span '%s': %s", this.name, e);
    }
  }

  /** End the span; the context is always restored. */
  _endSpan(error: unknown = null): void {
    if (this._spanClient == null) {
      if (this._token) restoreTraceContext(this._token);
      return;
    }
    try {
      const latencyMs = (Date.now() / 1000 - this._startTime) * 1000;
      const body = {
        output: truncateData(this._output),
        metadata: { ...this.metadata, latency_ms: pyRound(latencyMs, 2) },
        level: error != null ? "ERROR" : this.level,
        statusMessage: error != null ? pyStr(error) : null,
      };
      const client = this._spanClient as Partial<ObservationClient>;
      if (typeof client.end === "function") client.end(body);
      else if (typeof client.update === "function") client.update(body);
    } catch (e) {
      logger.warning("Failed to end span '%s': %s", this.name, e);
    }
    if (this._token) restoreTraceContext(this._token);
  }

  /** Set span output (label-aware redaction applied; a redaction error never leaks raw output). */
  setOutput(output: unknown): void {
    try {
      this._output = redactForTelemetry(output, { maskSecrets: false });
    } catch {
      this._output = { _redacted: "redaction error" };
    }
  }

  /** Set span error. parity: stored only; `_endSpan` ignores it. */
  setError(error: string): void {
    this._error = error;
  }

  /** Add metadata to span. */
  addMetadata(key: string, value: unknown): void {
    this.metadata[key] = value;
  }

  /** `__enter__` / `__aenter__`. */
  enter(): this {
    this._createSpan();
    return this;
  }

  /** `__exit__` / `__aexit__` with the propagating error, if any. */
  exit(error?: unknown): void {
    this._endSpan(SpanScope._spanError(error));
  }

  /** Runs `fn` inside the span (sync). */
  run<R>(fn: (span: this) => R): R {
    this.enter();
    let result: R;
    try {
      result = fn(this);
    } catch (e) {
      this.exit(e);
      throw e;
    }
    this.exit();
    return result;
  }

  /** Runs `fn` inside the span in a forked context and ends it once the promise settles. */
  runAsync<R>(fn: (span: this) => Promise<R>): Promise<R> {
    return forkTraceContext(async () => {
      this.enter();
      let result: R;
      try {
        result = await fn(this);
      } catch (e) {
        this.exit(e);
        throw e;
      }
      this.exit();
      return result;
    });
  }

  [Symbol.dispose](): void {
    this.exit();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.exit();
  }

  /** The error to flag the span with: an expected PolicyDeniedError is not an error. */
  static _spanError(error: unknown): unknown {
    if (error == null || isPolicyDenied(error)) return null;
    return error;
  }
}

/** Current trace metadata for Langfuse calls (snake_case keys). */
export function getTraceMetadata(): Record<string, string | null> {
  return {
    trace_id: getCurrentTraceId(),
    parent_observation_id: getParentObservationId(),
    user_id: getCurrentUserId(),
    session_id: getCurrentSessionId(),
    agent_name: getCurrentAgentName(),
    run_id: getCurrentRunId(),
  };
}

/** Metadata for Langfuse operations: current context plus `extra`, without null values. */
export function buildLangfuseMetadata(
  extra?: Record<string, unknown> | null,
): Record<string, unknown> {
  const metadata: Record<string, unknown> = { ...getTraceMetadata(), ...(extra || {}) };
  return Object.fromEntries(Object.entries(metadata).filter(([, v]) => v != null));
}

/** `tracedOperation` options (Python keyword-only arguments). */
export interface TracedOperationOptions {
  captureInput?: boolean;
  captureOutput?: boolean;
  level?: string;
}

/**
 * Decorator for automatic span creation around operations. The span name defaults to the
 * function name (JS has no module name). JS has no kwargs, so input `kwargs` is always `{}`.
 */
export function tracedOperation(
  name?: string | null,
  options: TracedOperationOptions = {},
): <A extends unknown[], R>(fn: (...args: A) => R) => (...args: A) => R {
  const { captureInput = true, captureOutput = true, level = "DEFAULT" } = options;
  return <A extends unknown[], R>(fn: (...args: A) => R) => {
    const operationName = name || fn.name;
    const input = (args: unknown[]) =>
      captureInput ? { args: pySlice(pyArgsStr(redactMedia(args)), 0, 500), kwargs: {} } : null;
    const wrapper =
      fn.constructor.name === "AsyncFunction"
        ? function (this: unknown, ...args: A): R {
            const scope = new SpanScope(operationName, { input: input(args), level });
            return scope.runAsync(async (span) => {
              const result = await (fn.apply(this, args) as Promise<unknown>);
              if (captureOutput) span.setOutput(result);
              return result;
            }) as R;
          }
        : function (this: unknown, ...args: A): R {
            return new SpanScope(operationName, { input: input(args), level }).run((span) => {
              const result = fn.apply(this, args);
              if (captureOutput) span.setOutput(result);
              return result;
            });
          };
    Object.defineProperty(wrapper, "name", { value: fn.name });
    return wrapper;
  };
}

/**
 * Same-module calls go through this object so tests can replace them with `vi.spyOn` (the Python
 * tests monkeypatch `trace_context.get_parent_client` and `get_provider_manager`).
 */
export const internals: {
  getParentClient: typeof getParentClient;
  getProviderManager: typeof getProviderManager;
} = { getParentClient, getProviderManager };
