// Port of continuum/llm/callbacks.py: Langfuse setup, metadata and trace-context helpers. Trace
// context lives in the observability ContextVars (AsyncLocalStorage), so it is async-safe.
import {
  clearLogContext,
  getLogContext,
  getLogger,
  logOpts,
  pyIsoNow,
  pyStr,
  setLogContext,
  settings,
} from "@shyftlabs/continuum-core";
import {
  clearTraceContext as clearObsTraceContext,
  forkTraceContext,
  getCurrentSessionId,
  getCurrentSpanId,
  getCurrentTraceId,
  getCurrentUserId,
  getParentObservationId,
  getProvider,
  getProviderManager,
  initializeObservability,
  ObservabilityConfig,
  type ObservationClient,
  reportError,
  setTraceContext as setObsTraceContext,
  TraceScope,
} from "@shyftlabs/continuum-observability";
import { VERSION } from "./version.js";

const logger = getLogger("continuum.llm.callbacks");

/** A Langfuse trace client as the SDK returns it (`langfuse.trace(...)`). */
export interface LangfuseTrace extends ObservationClient {
  readonly id: string;
}

/** The raw Langfuse SDK client: only `trace` is used here. */
export interface LangfuseRawClient {
  trace(body: Record<string, unknown>): unknown;
}

/** `provider.client` of the "langfuse" observability provider (a LangfuseClient wrapper). */
interface LangfuseWrapper {
  readonly isEnabled: boolean;
  readonly client: LangfuseRawClient | null;
}

/** The registered "langfuse" provider viewed structurally (Python reads `.client` duck-typed). */
function langfuseProvider(): { isEnabled: boolean; client?: LangfuseWrapper | null } | null {
  return getProvider("langfuse") as { isEnabled: boolean; client?: LangfuseWrapper | null } | null;
}

/**
 * Initialize Langfuse observability.
 *
 * Traces are captured via the `observe` wrapper on LLMClient methods.
 */
export function setupLangfuse(): boolean {
  const config = new ObservabilityConfig();
  if (!config.isConfigured()) {
    logger.info("Observability not configured or disabled");
    return false;
  }
  const manager = initializeObservability(config);
  if (!manager.isEnabled) {
    logger.info("Observability is disabled");
    return false;
  }
  const provider = langfuseProvider();
  if (!provider?.isEnabled) {
    logger.info("Langfuse provider not available");
    return false;
  }
  const client = provider.client;
  if (!client?.isEnabled) {
    logger.info("Langfuse client is disabled");
    return false;
  }
  logger.info(
    "Langfuse observability initialized",
    logOpts({ extra: { host: settings.langfuseHost } }),
  );
  return true;
}

/** The current Langfuse client instance (the raw SDK client) if initialized, else null. */
export function getLangfuseCallback(): LangfuseRawClient | null {
  const provider = langfuseProvider();
  if (provider?.isEnabled) return provider.client ? provider.client.client : null;
  return null;
}

/**
 * Set the current trace context for LLM calls (async-safe), and the logging context for
 * correlation. A null argument leaves the current value in place (Python parity).
 */
export function setTraceContext(traceId: string | null = null, spanId: string | null = null): void {
  setObsTraceContext({ trace_id: traceId, span_id: spanId });
  setLogContext({ traceId, spanId });
}

/** The current trace context as `[traceId, spanId]`. */
export function getTraceContext(): [string | null, string | null] {
  return [getCurrentTraceId(), getCurrentSpanId()];
}

/** Clear the current trace context and the logging context. */
export function clearTraceContext(): void {
  clearObsTraceContext();
  clearLogContext();
}

/** Options for {@link getLangfuseMetadata} (Python keyword arguments). */
export interface LangfuseMetadataOptions {
  traceId?: string | null;
  spanId?: string | null;
  sessionId?: string | null;
  userId?: string | null;
  tags?: string[] | null;
  customMetadata?: Record<string, unknown> | null;
}

/**
 * Build the metadata dict for Langfuse observability. Key order is part of the trace format:
 * trace_id, parent_observation_id, session_id, trace_user_id, tags, custom keys, then environment,
 * sdk_version, sdk_name and timestamp (which override custom keys of the same name).
 */
export function getLangfuseMetadata(
  options: LangfuseMetadataOptions = {},
): Record<string, unknown> {
  let traceId = options.traceId || getCurrentTraceId();
  let spanId = options.spanId || getParentObservationId();
  const sessionId = options.sessionId || getCurrentSessionId();
  const userId = options.userId || getCurrentUserId();

  const logContext = getLogContext();
  if (!traceId) traceId = logContext.trace_id;
  if (!spanId) spanId = logContext.span_id;

  if (!traceId) {
    logger.debug(
      "LLM call made without trace context. Ensure trace is created before LLM calls (e.g., via AgentRunner._trace_run_start).",
    );
  }

  const metadata: Record<string, unknown> = {};
  if (traceId) metadata.trace_id = traceId;
  if (spanId) metadata.parent_observation_id = spanId;
  if (sessionId) metadata.session_id = sessionId;
  if (userId) metadata.trace_user_id = userId;
  if (options.tags && options.tags.length > 0) metadata.tags = options.tags;
  if (options.customMetadata) Object.assign(metadata, options.customMetadata);
  // Re-inserted keys keep their first position in a JS object (as in a Python dict).
  metadata.environment = settings.environment;
  metadata.sdk_version = VERSION;
  metadata.sdk_name = "orchestrator";
  metadata.timestamp = pyIsoNow();
  return metadata;
}

/** Flush any pending observability events (call before shutdown). */
export async function flushLangfuse(): Promise<void> {
  await getProviderManager().flush();
  logger.debug("Langfuse events flushed");
}

/** Shut down observability providers and clean up resources. */
export async function shutdownLangfuse(): Promise<void> {
  await getProviderManager().shutdown();
  logger.info("Observability providers shutdown complete");
}

/**
 * Run `fn` with the given trace context (Python `with trace_context(...)`); LLM calls inside are
 * associated with it. The previous values are set back afterwards (set, not reset: a null previous
 * value cannot clear, as in Python). Runs in a forked context so nothing leaks to the caller.
 */
export function withTraceContext<R>(
  options: { traceId?: string | null; spanId?: string | null },
  fn: () => R,
): R {
  return forkTraceContext(() => {
    const [previousTraceId, previousSpanId] = getTraceContext();
    setTraceContext(options.traceId ?? null, options.spanId ?? null);
    const restore = () => setTraceContext(previousTraceId, previousSpanId);
    let result: R;
    try {
      result = fn();
    } catch (e) {
      restore();
      throw e;
    }
    if (result instanceof Promise) return result.finally(restore) as R;
    restore();
    return result;
  });
}

/** Options for {@link LangfuseTraceContext}. */
export interface LangfuseTraceContextOptions {
  userId?: string | null;
  sessionId?: string | null;
  metadata?: Record<string, unknown> | null;
  tags?: string[] | null;
  input?: unknown;
}

/**
 * A Langfuse trace that groups several LLM calls. `run(fn)` is the primary API (Python `with`);
 * `enter()`/`exit(err?)` and `using` are kept for parity.
 */
export class LangfuseTraceContext {
  name: string;
  userId: string | null;
  sessionId: string | null;
  metadata: Record<string, unknown>;
  tags: string[];
  input: unknown;
  trace: LangfuseTrace | null = null;
  private traceScope: TraceScope | null = null;
  private client: LangfuseRawClient | null | undefined = undefined;

  constructor(name: string, options: LangfuseTraceContextOptions = {}) {
    this.name = name;
    this.userId = options.userId ?? null;
    this.sessionId = options.sessionId ?? null;
    this.metadata = options.metadata || {};
    this.tags = options.tags || [];
    this.input = options.input ?? null;
  }

  /** The global raw Langfuse client, looked up once. */
  private getClient(): LangfuseRawClient | null {
    if (this.client == null) this.client = getLangfuseCallback();
    return this.client;
  }

  /** `__enter__`: create the trace and publish it in the trace and logging context. */
  enter(): this {
    // deviation: Python also reads `client.is_enabled`, which the raw SDK client lacks.
    const client = this.getClient();
    if (client != null) {
      try {
        this.trace = client.trace({
          name: this.name,
          userId: this.userId,
          sessionId: this.sessionId,
          metadata: this.metadata,
          tags: this.tags,
          input: this.input,
        }) as LangfuseTrace | null;
        if (this.trace) {
          this.traceScope = new TraceScope({
            trace_id: this.trace.id,
            trace_client: this.trace,
            user_id: this.userId,
            session_id: this.sessionId,
          });
          this.traceScope.enter();
          setLogContext({
            traceId: this.trace.id,
            userId: this.userId,
            sessionId: this.sessionId,
          });
        }
      } catch (e) {
        logger.error("Failed to create Langfuse trace: %s", e);
      }
    }
    return this;
  }

  /** `__exit__`: on an error, report it and flag the trace; then restore the previous context. */
  exit(...error: [] | [unknown]): void {
    if (this.trace != null) {
      try {
        if (error.length > 0) {
          const err = error[0];
          reportError(err, {
            context: "trace",
            trace_id: this.trace.id,
            user_id: this.userId,
            session_id: this.sessionId,
          });
          this.trace.update({ metadata: { ...this.metadata, error: pyStr(err) }, level: "ERROR" });
        }
      } catch (e) {
        logger.error("Failed to update Langfuse trace: %s", e);
      }
    }
    this.traceScope?.exit();
  }

  /** Run `fn` inside the trace (forked context, so the caller's context is untouched). */
  run<R>(fn: (ctx: this) => Promise<R> | R): Promise<R> {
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

  /** The trace ID for correlation. */
  getTraceId(): string | null {
    return this.trace != null ? this.trace.id : null;
  }

  /** Update the trace with output or additional metadata. */
  update(output: unknown = null, metadata: Record<string, unknown> | null = null): void {
    if (this.trace == null) return;
    try {
      const body: Record<string, unknown> = {};
      if (output != null) body.output = output;
      if (metadata && Object.keys(metadata).length > 0) {
        body.metadata = { ...this.metadata, ...metadata };
        Object.assign(this.metadata, metadata);
      }
      if (Object.keys(body).length > 0) this.trace.update(body);
    } catch (e) {
      logger.error("Failed to update Langfuse trace: %s", e);
    }
  }

  /** Create a span within this trace. */
  span(
    name: string,
    input: unknown = null,
    metadata: Record<string, unknown> | null = null,
  ): unknown {
    if (this.trace != null) {
      try {
        return this.trace.span({ name, input, metadata });
      } catch (e) {
        logger.error("Failed to create Langfuse span: %s", e);
      }
    }
    return null;
  }

  /** Log an event in this trace. */
  event(
    name: string,
    input: unknown = null,
    output: unknown = null,
    metadata: Record<string, unknown> | null = null,
  ): void {
    if (this.trace == null) return;
    try {
      this.trace.event({ name, input, output, metadata });
    } catch (e) {
      logger.error("Failed to log Langfuse event: %s", e);
    }
  }

  /** Add a score to this trace. */
  score(name: string, value: number, comment: string | null = null): void {
    if (this.trace == null) return;
    try {
      this.trace.score({ name, value, comment });
    } catch (e) {
      logger.error("Failed to add Langfuse score: %s", e);
    }
  }

  /** The URL to view this trace in the Langfuse UI. */
  getTraceUrl(): string | null {
    if (this.trace != null) {
      try {
        return this.trace.getTraceUrl?.() ?? null;
      } catch {
        // Python swallows every error here
      }
    }
    return null;
  }
}
