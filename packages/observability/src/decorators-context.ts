// Port of ObservationContext from continuum/observability/decorators.py (spec 06 §3.6).
import { pyStr } from "@shyftlabs/continuum-core";
import { errorTypeName } from "./decorators.js";
import type { Span } from "./tracing.js";
import { SpanLevel } from "./tracing-data.js";
import { TracingManager } from "./tracing-manager.js";

/** `ObservationContext` options (Python keyword arguments, camelCase). */
export interface ObservationContextOptions {
  spanType?: string;
  metadata?: Record<string, unknown> | null;
  manager?: TracingManager | null;
}

/**
 * Manual observation control, for when decorators do not fit: `enter()`/`exit(error?)` stand in
 * for `with`; `run(fn)` and `using` work too.
 */
export class ObservationContext {
  name: string;
  spanType: string;
  _metadata: Record<string, unknown>;
  _manager: TracingManager | null;
  _input: unknown = null;
  _output: unknown = null;
  _span: Span | null = null;

  constructor(name: string, options: ObservationContextOptions = {}) {
    this.name = name;
    this.spanType = options.spanType ?? "span";
    this._metadata = options.metadata || {};
    this._manager = options.manager ?? null;
  }

  /** Set the input data for this observation. */
  setInput(inputData: unknown): void {
    this._input = inputData;
    this._span?.update({ input: inputData });
  }

  /** Set the output data for this observation. */
  setOutput(outputData: unknown): void {
    this._output = outputData;
  }

  /** Add metadata to this observation. */
  addMetadata(metadata: Record<string, unknown>): void {
    Object.assign(this._metadata, metadata);
    this._span?.update({ metadata });
  }

  /** Set the log level for this observation. */
  setLevel(level: SpanLevel): void {
    this._span?.update({ level });
  }

  /** Mark this observation as an error. */
  setError(error: unknown): void {
    this._metadata.error = pyStr(error);
    this._metadata.error_type = errorTypeName(error);
    this._span?.update({
      level: SpanLevel.ERROR,
      status_message: pyStr(error),
      metadata: this._metadata,
    });
  }

  /** `__enter__`: a child of the current span or trace, if there is one. */
  enter(): this {
    this._manager ??= new TracingManager();
    const parent = this._manager.getCurrentSpan() ?? this._manager.getCurrentTrace();
    if (parent) {
      this._span = parent.span(this.name, { input: this._input, metadata: this._metadata });
    }
    return this;
  }

  /** `__exit__` with the propagating error, if any. */
  exit(error?: unknown): void {
    if (!this._span) return;
    if (error !== undefined) {
      this._span.end({
        output: this._output,
        level: SpanLevel.ERROR,
        status_message: pyStr(error),
        metadata: { ...this._metadata, error_type: errorTypeName(error) },
      });
    } else {
      this._span.end({ output: this._output, metadata: this._metadata });
    }
  }

  /** Runs `fn` inside the observation (sync). */
  run<R>(fn: (ctx: this) => R): R {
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

  [Symbol.dispose](): void {
    this.exit();
  }
}
