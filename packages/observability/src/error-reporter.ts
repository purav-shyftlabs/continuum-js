// Port of continuum/observability/error_reporter.py: sends errors to the observability providers,
// right away or through a bounded queue (spec 06 §3.5). Option keys keep the Python keyword names.
import {
  ErrorSeverity,
  getLogContext,
  isPolicyDenied,
  logId,
  OrchestratorError,
  pyIsoNow,
  pyStr,
  redactDict,
  redactSensitiveValues,
  settings,
} from "@shyftlabs/continuum-core";
import * as providerManager from "./provider-manager.js";

/** Keyword options of {@link reportError} and {@link ErrorReporter.report}. */
export interface ReportErrorOptions {
  /** Where it happened, e.g. "llm_call", "tool_execution". */
  context?: string | null;
  trace_id?: string | null;
  span_id?: string | null;
  user_id?: string | null;
  session_id?: string | null;
  metadata?: Record<string, unknown> | null;
  /** Default: true, except an OrchestratorError below HIGH severity is queued. */
  immediate?: boolean | null;
}

/** The provider-manager surface the reporter uses. */
interface ReportingManager {
  readonly isEnabled: boolean;
  trace(name: string, options?: Record<string, unknown>): unknown;
  event(options: Record<string, unknown> & { name: string }): unknown;
  flush(): Promise<void> | void;
}

const MAX_QUEUE = 1000; // Python deque(maxlen=1000): the oldest entry is dropped
const errorQueue: Record<string, unknown>[] = [];
let reporterEnabled = true;

const errorName = (e: unknown): string => (e instanceof Error ? e.name : typeof e);

/** Centralized error reporter for observability providers. */
export class ErrorReporter {
  /** Kept for parity; Python never starts the auto-flush timer either. */
  readonly _autoFlushInterval: number;

  constructor(autoFlushInterval = 5.0) {
    this._autoFlushInterval = autoFlushInterval;
  }

  _getProviderManager(): ReportingManager | null {
    return providerManager.getProviderManager();
  }

  /** True when reporting is on and a provider is enabled. */
  get isEnabled(): boolean {
    if (!reporterEnabled) return false;
    const manager = this._getProviderManager();
    return manager?.isEnabled === true;
  }

  /** Report an error now, or queue it (see {@link ReportErrorOptions.immediate}). */
  report(error: unknown, options: ReportErrorOptions = {}): void {
    if (!reporterEnabled) return;
    const errorData = this._buildErrorData(error, options);
    let immediate = options.immediate;
    if (immediate == null) {
      immediate =
        error instanceof OrchestratorError
          ? error.severity === ErrorSeverity.HIGH || error.severity === ErrorSeverity.CRITICAL
          : true;
    }
    if (immediate) this._reportImmediate(errorData);
    else this._queueError(errorData);
  }

  /** The error as a snake_case dict; ids fall back to the log context, then the error's own. */
  _buildErrorData(error: unknown, options: ReportErrorOptions = {}): Record<string, unknown> {
    const log = getLogContext();
    let traceId = options.trace_id || log.trace_id;
    let spanId = options.span_id || log.span_id;
    const userId = options.user_id || log.user_id;
    const sessionId = options.session_id || log.session_id;

    const data: Record<string, unknown> = {
      timestamp: pyIsoNow(),
      environment: settings.environment,
    };
    if (error instanceof OrchestratorError) {
      Object.assign(data, {
        error_type: error.name,
        error_code: error.errorCode,
        message: redactSensitiveValues(error.message),
        category: error.category,
        severity: error.severity,
        context_data: Object.keys(error.context).length > 0 ? redactDict(error.context) : {},
      });
      traceId ||= error.traceId;
      spanId ||= error.spanId;
      if (error.originalError) {
        data.original_error = {
          type: error.originalError.name,
          message: redactSensitiveValues(pyStr(error.originalError)),
        };
      }
    } else {
      Object.assign(data, {
        error_type: errorName(error),
        error_code: "UNKNOWN_ERROR",
        message: redactSensitiveValues(pyStr(error)),
        category: "unknown",
        severity: "high",
      });
    }
    // Python traceback.format_exc(); the error's own stack instead (spec 06 §4.5).
    data.traceback =
      error instanceof Error ? (error.stack ?? `${error.name}: ${error.message}`) : pyStr(error);

    if (options.context) data.context = options.context;
    if (traceId) data.trace_id = traceId;
    if (spanId) data.span_id = spanId;
    if (userId) data.user_id = userId;
    if (sessionId) data.session_id = sessionId;
    if (options.metadata && Object.keys(options.metadata).length > 0) {
      data.metadata = options.metadata;
    }
    return data;
  }

  _reportImmediate(errorData: Record<string, unknown>): void {
    const manager = this._getProviderManager();
    if (manager?.isEnabled) {
      try {
        this._reportViaProviderManager(manager, errorData);
      } catch {
        // never let error reporting crash the application
      }
    }
  }

  /** An event on the error's trace, or a new `error-<code>` trace with pseudonymised ids. */
  _reportViaProviderManager(manager: ReportingManager, errorData: Record<string, unknown>): void {
    const traceId = errorData.trace_id;
    const errorType = errorData.error_type ?? "Error";
    const context = errorData.context ?? "";
    const eventName = context ? `error.${context}.${errorType}` : `error.${errorType}`;

    const metadata: Record<string, unknown> = {
      error_code: errorData.error_code,
      category: errorData.category,
      severity: errorData.severity,
      environment: errorData.environment,
      timestamp: errorData.timestamp,
    };
    if (truthy(errorData.context_data)) metadata.context_data = errorData.context_data;
    if (truthy(errorData.original_error)) metadata.original_error = errorData.original_error;
    if (truthy(errorData.metadata)) {
      Object.assign(metadata, redactDict(errorData.metadata as Record<string, unknown>));
    }
    const input = { message: errorData.message, traceback: errorData.traceback };

    if (traceId) {
      manager.event({ trace_id: traceId, name: eventName, input, metadata, level: "ERROR" });
      return;
    }
    // Pseudonymised, not dropped: the error stays attributable without the person egressing to a
    // third party, and it renders like the log line so the two can be joined.
    const user = errorData.user_id;
    const session = errorData.session_id;
    const errorTrace = manager.trace(`error-${errorData.error_code ?? "unknown"}`, {
      user_id: user ? String(logId(user)) : null,
      session_id: session ? String(logId(session)) : null,
      input,
      metadata,
      tags: ["error", errorData.category ?? "unknown"],
    });
    const event = (errorTrace as { event?: unknown } | null)?.event;
    if (typeof event === "function") {
      event.call(errorTrace, { name: eventName, input, metadata, level: "ERROR" });
    }
  }

  _queueError(errorData: Record<string, unknown>): void {
    errorQueue.push(errorData);
    if (errorQueue.length > MAX_QUEUE) errorQueue.shift();
  }

  /** Report every queued error, then flush the providers. */
  async flush(): Promise<void> {
    if (!reporterEnabled) return;
    for (const errorData of errorQueue.splice(0)) this._reportImmediate(errorData);
    const manager = this._getProviderManager();
    if (manager) {
      try {
        await manager.flush();
      } catch {
        // best effort
      }
    }
  }
}

/** Python truthiness for the dict values the reporter checks. */
function truthy(v: unknown): boolean {
  if (v == null || v === "" || v === false || v === 0) return false;
  if (typeof v === "object") return Object.keys(v).length > 0;
  return true;
}

let globalReporter: ErrorReporter | null = null;

/** The global error reporter. */
export function getErrorReporter(): ErrorReporter {
  globalReporter ??= new ErrorReporter();
  return globalReporter;
}

/**
 * Report an error to the observability providers. The single chokepoint: expected policy
 * denials (PolicyDeniedError) are governance outcomes, not errors, and are dropped here.
 */
export function reportError(error: unknown, options: ReportErrorOptions = {}): void {
  if (isPolicyDenied(error)) return;
  internals.getErrorReporter().report(error, options);
}

/** Python `report_exception` read `sys.exc_info()`; JS passes the caught error (spec 06 §4.5). */
export function reportException(
  context: string,
  error: unknown,
  options: Omit<ReportErrorOptions, "context" | "session_id" | "immediate"> = {},
): void {
  if (error != null) {
    const { trace_id, span_id, user_id, metadata } = options;
    reportError(error, { context, trace_id, span_id, user_id, metadata });
  }
}

export function enableErrorReporting(): void {
  reporterEnabled = true;
}

export function disableErrorReporting(): void {
  reporterEnabled = false;
}

/** Report the queued errors and flush the providers. */
export function flushErrors(): Promise<void> {
  return internals.getErrorReporter().flush();
}

/**
 * Same-module calls go through this object so tests can replace them with `vi.spyOn` (the Python
 * tests patch `error_reporter.flush_errors` / `get_error_reporter` by dotted path).
 */
export const internals: {
  getErrorReporter: typeof getErrorReporter;
  flushErrors: typeof flushErrors;
} = { getErrorReporter, flushErrors };

export const _CLEANUP_FLUSH_TIMEOUT_SECONDS = 5.0;

/**
 * Bounded flush on exit: a provider flush can hang when the upload queue cannot drain, and a
 * shutdown flush is best effort, so give up after {@link _CLEANUP_FLUSH_TIMEOUT_SECONDS}.
 */
export async function _cleanup(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, _CLEANUP_FLUSH_TIMEOUT_SECONDS * 1000);
      (timer as { unref?: () => void }).unref?.();
    });
    await Promise.race([internals.flushErrors(), timeout]);
  } catch {
    // never fail the exit
  } finally {
    clearTimeout(timer);
  }
}

// Python atexit.register(_cleanup). beforeExit does not fire on process.exit() or fatal signals
// (accepted, spec 06 §4); guarded for runtimes without `process`.
if (typeof process !== "undefined" && typeof process.once === "function") {
  process.once("beforeExit", () => void _cleanup());
}

/** Options of {@link ErrorReportingContext}. */
export interface ErrorReportingContextOptions {
  trace_id?: string | null;
  span_id?: string | null;
  user_id?: string | null;
  session_id?: string | null;
  metadata?: Record<string, unknown> | null;
  /** Rethrow after reporting (default true); false suppresses the error. */
  reraise?: boolean;
}

/**
 * Reports any error thrown inside {@link run} / {@link runSync} (the Python `with` block), then
 * rethrows it unless `reraise` is false.
 */
export class ErrorReportingContext {
  context: string;
  trace_id: string | null;
  span_id: string | null;
  user_id: string | null;
  session_id: string | null;
  metadata: Record<string, unknown>;
  reraise: boolean;

  constructor(context: string, options: ErrorReportingContextOptions = {}) {
    this.context = context;
    this.trace_id = options.trace_id ?? null;
    this.span_id = options.span_id ?? null;
    this.user_id = options.user_id ?? null;
    this.session_id = options.session_id ?? null;
    this.metadata = options.metadata || {};
    this.reraise = options.reraise ?? true;
  }

  runSync<R>(fn: () => R): R | undefined {
    try {
      return fn();
    } catch (e) {
      return this._exit(e);
    }
  }

  async run<R>(fn: () => R | Promise<R>): Promise<R | undefined> {
    try {
      return await fn();
    } catch (e) {
      return this._exit(e);
    }
  }

  private _exit(error: unknown): undefined {
    reportError(error, {
      context: this.context,
      trace_id: this.trace_id,
      span_id: this.span_id,
      user_id: this.user_id,
      session_id: this.session_id,
      metadata: this.metadata,
    });
    if (this.reraise) throw error;
    return undefined;
  }
}
