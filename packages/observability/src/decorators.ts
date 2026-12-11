// Port of continuum/observability/decorators.py: observe and traceTool as higher-order functions
// that also work as TS 5 method decorators (spec 06 §3.6, §4.4). traceAgent and
// ObservationContext live in decorators-agent.ts and decorators-context.ts.
import { getLogger, isPolicyDenied, pySlice, pyStr } from "@shyftlabs/continuum-core";
import * as errorReporter from "./error-reporter.js";
import {
  forkTraceContext,
  getCurrentTraceId,
  restoreTraceContext,
  SpanScope,
  setTraceContext,
  truncateData,
} from "./trace-context.js";
import { SpanLevel } from "./tracing-data.js";
import type { TracingManager } from "./tracing-manager.js";

const logger = getLogger("continuum.observability.decorators");

/** Any function a decorator can wrap. */
export type AnyFunction = (...args: never[]) => unknown;

/** Input-capture options: JS has no `inspect.signature`, so names come from the caller. */
export interface InputCaptureOptions {
  /** Parameter names, bound positionally like `signature.bind` (spec 06 §4.4). */
  argNames?: string[];
  /**
   * TS-only: Python keyword parameters that the TS method takes in one trailing options object.
   * Each snake_case name is read from that object under its camelCase key; absent values fall back
   * to `defaults`, then null. Keys follow `argNames` then `kwNames` (the Python signature order).
   */
  kwNames?: string[];
  /** Defaults for trailing parameters, like `apply_defaults`. */
  defaults?: Record<string, unknown>;
  /** Full control over the captured input; wins over `argNames`. */
  inputMapper?: (...args: never[]) => unknown;
  /** Arg 0 is the receiver (a Python method's `self`/`cls`), so it is dropped when so named. */
  isMethod?: boolean;
}

/** `observe` options (Python keyword arguments, camelCase). */
export interface ObserveOptions extends InputCaptureOptions {
  /** Span name; defaults to the function name. */
  name?: string | null;
  captureInput?: boolean;
  captureOutput?: boolean;
  metadata?: Record<string, unknown> | null;
  level?: SpanLevel | string;
  /** Accepted and ignored, as in Python. */
  manager?: TracingManager | null;
}

/** A wrapper factory usable as `observe(opts)(fn)` or as a `@observe(opts)` method decorator. */
export type FunctionDecorator = <F extends AnyFunction>(
  fn: F,
  context?: ClassMethodDecoratorContext,
) => F;

let observeEnabled = true;

/**
 * Turn `observe` wrapping on or off for wrappers created afterwards (the TS stand-in for the
 * Python tests patching `decorators.observe` to the identity function).
 */
export function setObserveEnabled(enabled: boolean): void {
  observeEnabled = enabled;
}

/**
 * Record an exception on the span before it re-raises. Expected access-control denials
 * (`PolicyDeniedError`) are a WARNING-level "policy denied" audit event and are not reported;
 * every other exception keeps the normal ERROR + report path.
 */
export function _recordObserveException(span: SpanScope, spanName: string, e: unknown): void {
  span.addMetadata("error_type", errorTypeName(e));
  if (isPolicyDenied(e)) {
    span.level = "WARNING";
    span.addMetadata("policy_denied", true);
    span.addMetadata("denial", pyStr(e));
    return;
  }
  span.setError(pyStr(e));
  errorReporter.reportError(e, { context: `observe.${spanName}`, trace_id: getCurrentTraceId() });
}

/**
 * Whether a Python `__qualname__` names a function defined in a class body: `Owner.name` is a
 * method, `...<locals>.name` is a nested plain function.
 */
export function _isMethod(qualname: string): boolean {
  const parts = qualname.split(".");
  return parts.length > 1 && parts[parts.length - 2] !== "<locals>";
}

/**
 * Extract function input as a dictionary. The receiver (`self`/`cls`) is dropped only when the
 * function is a method and parameter 0 has that name: it is a live handle, not input. Without
 * `argNames` the input is `{args}`.
 */
export function _getFunctionInput(
  _fn: AnyFunction,
  args: readonly unknown[],
  kwargs: Record<string, unknown> = {},
  options: InputCaptureOptions = {},
): Record<string, unknown> {
  const { kwNames, defaults = {}, inputMapper, isMethod = false } = options;
  if (inputMapper) return inputMapper(...(args as never[])) as Record<string, unknown>;
  if (!options.argNames && !kwNames) return { args: [...args], ...kwargs };
  const argNames = options.argNames ?? [];
  // With kwNames, one extra trailing argument is the options object.
  if (args.length > argNames.length + (kwNames ? 1 : 0)) {
    throw new TypeError("too many positional arguments");
  }
  const out: Record<string, unknown> = {};
  argNames.forEach((name, i) => {
    if (i < args.length && args[i] !== undefined) out[name] = args[i];
    else if (name in kwargs) out[name] = kwargs[name];
    else if (name in defaults) out[name] = defaults[name];
    else if (i < args.length)
      out[name] = null; // an explicit undefined is Python's None
    else throw new TypeError(`missing a required argument: '${name}'`);
  });
  if (kwNames) {
    const bag = args[argNames.length];
    const opts = bag !== null && typeof bag === "object" ? (bag as Record<string, unknown>) : {};
    for (const name of kwNames) {
      const key = snakeToCamel(name);
      const value = Object.hasOwn(opts, key) ? opts[key] : undefined;
      out[name] = value !== undefined ? value : name in defaults ? defaults[name] : null;
    }
  }
  const first = argNames[0];
  if (first !== undefined && (first === "self" || first === "cls") && isMethod) delete out[first];
  return out;
}

/** `trace_id` -> `traceId`: the TS options key of a Python keyword parameter. */
function snakeToCamel(name: string): string {
  return name.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
}

/**
 * Serialize output for tracing. A zero-argument `toDict()` (the snake_case dict every ported model
 * has) stands in for pydantic's `model_dump`, then `toJSON`, then the public own fields.
 */
export function _serializeOutput(output: unknown): unknown {
  if (output == null) return null;
  const t = typeof output;
  if (t === "string" || t === "number" || t === "boolean") return output;
  if (Array.isArray(output)) return output.slice(0, 100).map(_serializeOutput);
  if (t === "object") {
    const obj = output as Record<string, unknown> & { toJSON?: () => unknown };
    const proto = Object.getPrototypeOf(obj);
    if (proto === Object.prototype || proto === null) {
      return Object.fromEntries(
        Object.entries(obj)
          .slice(0, 50)
          .map(([k, v]) => [k, _serializeOutput(v)]),
      );
    }
    const toDict = (obj as { toDict?: unknown }).toDict;
    if (typeof toDict === "function" && toDict.length === 0) {
      try {
        return toDict.call(obj);
      } catch {
        // a failing toDict must not fail the traced call; fall back below
      }
    }
    if (typeof obj.toJSON === "function") return obj.toJSON();
    return Object.fromEntries(Object.entries(obj).filter(([k]) => !k.startsWith("_")));
  }
  return pySlice(String(output), 0, 1000);
}

/** Python `type(e).__name__`. */
export function errorTypeName(e: unknown): string {
  return e instanceof Error ? e.name : typeof e;
}

/** Truncated input, or null when capture fails (Python: debug log, no input). */
export function captureFunctionInput(
  fn: AnyFunction,
  args: readonly unknown[],
  options: InputCaptureOptions,
): unknown {
  try {
    return truncateData(internals._getFunctionInput(fn, args, {}, options));
  } catch (e) {
    logger.debug("Failed to capture input: %s", e);
    return null;
  }
}

function isThenable(x: unknown): x is PromiseLike<unknown> {
  return x != null && typeof (x as { then?: unknown }).then === "function";
}

/** Drop the span's context token now, in the caller's frame; the span ends on settle. */
function detachContext(span: SpanScope): void {
  if (span._token) restoreTraceContext(span._token);
  span._token = null;
}

/**
 * Trace a function execution: a span with input/output capture. Sync, async, Promise-returning,
 * generator and async-generator functions keep the span open until they finish.
 */
export function observe(options: ObserveOptions = {}): FunctionDecorator {
  const { name, captureInput = true, captureOutput = true, metadata } = options;
  const level = options.level ?? SpanLevel.DEFAULT;
  return <F extends AnyFunction>(fn: F): F => {
    if (!observeEnabled) return fn;
    const spanName = name || fn.name;
    const open = (args: unknown[]): SpanScope =>
      new SpanScope(spanName, {
        input: captureInput ? captureFunctionInput(fn, args, options) : null,
        metadata: metadata || {},
        level,
      });
    const setOutput = (span: SpanScope, result: unknown): void => {
      if (captureOutput) span.setOutput(truncateData(_serializeOutput(result)));
    };
    const fail = (span: SpanScope, e: unknown): never => {
      _recordObserveException(span, spanName, e);
      throw e;
    };
    const failExit = (span: SpanScope, e: unknown): never => {
      _recordObserveException(span, spanName, e);
      span.exit(e);
      throw e;
    };
    const call = (self: unknown, args: unknown[]): unknown => fn.apply(self, args as never[]);
    const kind = fn.constructor.name;
    let wrapper: (this: unknown, ...args: unknown[]) => unknown;

    if (kind === "AsyncGeneratorFunction") {
      wrapper = async function* (this: unknown, ...args: unknown[]) {
        const span = open(args);
        // Drive the inner generator in a forked context holding the span, so the consumer's
        // context is never changed and nothing leaks after the stream ends.
        const it = forkTraceContext(() => {
          span.enter();
          span._token = null;
          return call(this, args) as AsyncIterator<unknown>;
        });
        const step = () =>
          forkTraceContext(() => {
            if (span._spanClient)
              setTraceContext({ span_id: span._spanId, span_client: span._spanClient });
            return it.next();
          });
        const collected: unknown[] = [];
        let finished = false;
        let error: unknown;
        try {
          for (let r = await step(); !r.done; r = await step()) {
            if (captureOutput) collected.push(r.value);
            yield r.value;
          }
          finished = true;
          if (captureOutput && collected.length) setOutput(span, collected);
        } catch (e) {
          finished = true;
          error = e;
          fail(span, e);
        } finally {
          if (!finished) await it.return?.();
          span.exit(error);
        }
      };
    } else if (kind === "GeneratorFunction") {
      wrapper = function* (this: unknown, ...args: unknown[]) {
        const span = open(args).enter();
        const collected: unknown[] = [];
        let error: unknown;
        try {
          for (const item of call(this, args) as Iterable<unknown>) {
            if (captureOutput) collected.push(item);
            yield item;
          }
          if (captureOutput && collected.length) setOutput(span, collected);
        } catch (e) {
          error = e;
          fail(span, e);
        } finally {
          span.exit(error);
        }
      };
    } else if (kind === "AsyncFunction") {
      wrapper = function (this: unknown, ...args: unknown[]) {
        return open(args).runAsync(async (span) => {
          try {
            const result = await call(this, args);
            setOutput(span, result);
            return result;
          } catch (e) {
            return fail(span, e);
          }
        });
      };
    } else {
      wrapper = function (this: unknown, ...args: unknown[]) {
        const span = open(args).enter();
        let result: unknown;
        try {
          result = call(this, args);
          if (!isThenable(result)) setOutput(span, result);
        } catch (e) {
          return failExit(span, e);
        }
        if (!isThenable(result)) {
          span.exit();
          return result;
        }
        // A plain function that returned a Promise: keep the span open until it settles.
        detachContext(span);
        return Promise.resolve(result).then(
          (value) => {
            try {
              setOutput(span, value);
            } catch (e) {
              return failExit(span, e);
            }
            span.exit();
            return value;
          },
          (e: unknown) => failExit(span, e),
        );
      };
    }
    Object.defineProperty(wrapper, "name", { value: fn.name });
    Object.defineProperty(wrapper, "length", { value: fn.length });
    return wrapper as unknown as F;
  };
}

/** `traceTool` options. */
export interface TraceToolOptions extends Omit<ObserveOptions, "level"> {
  /** Type of tool (function, api, database, ...). */
  toolType?: string;
}

/** Trace a tool/function call: `observe` with `{tool_type, ...metadata}` at DEFAULT level. */
export function traceTool(options: TraceToolOptions = {}): FunctionDecorator {
  const { toolType = "function", metadata, ...rest } = options;
  return observe({
    ...rest,
    metadata: { tool_type: toolType, ...(metadata || {}) },
    level: SpanLevel.DEFAULT,
  });
}

/**
 * Same-module calls go through this object so tests can replace them with `vi.spyOn` (the Python
 * tests monkey-replace `decorators._get_function_input`).
 */
export const internals: { _getFunctionInput: typeof _getFunctionInput } = { _getFunctionInput };
