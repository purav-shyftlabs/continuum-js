// Port of trace_agent from continuum/observability/decorators.py. The sync and async paths differ
// on purpose; both quirks are preserved (spec 06 §3.6).
import { getLogger, isPolicyDenied, pyStr } from "@shyftlabs/continuum-core";
import {
  _serializeOutput,
  type AnyFunction,
  captureFunctionInput,
  errorTypeName,
  type FunctionDecorator,
  type InputCaptureOptions,
} from "./decorators.js";
import * as errorReporter from "./error-reporter.js";
import { observabilityReady } from "./initialization.js";
import * as providerManager from "./provider-manager.js";
import {
  getCurrentTraceClient,
  getCurrentTraceId,
  SpanScope,
  setTraceContext,
  truncateData,
} from "./trace-context.js";

const logger = getLogger("continuum.observability.decorators");

/** `traceAgent` options (Python keyword arguments, camelCase). */
export interface TraceAgentOptions extends InputCaptureOptions {
  /** Span/trace name; defaults to the function name. */
  name?: string | null;
  agentType?: string;
  captureInput?: boolean;
  captureOutput?: boolean;
  metadata?: Record<string, unknown> | null;
  /** Always create a new trace (sync: only when no trace context exists). */
  createNewTrace?: boolean;
}

interface TraceLike {
  id?: string | null;
  update?: (body: Record<string, unknown>) => unknown;
}

/** Python `kwargs.get(key) or input_data.get(key)`: JS has no kwargs, so arg 0 stands in. */
function pick(args: unknown[], input: unknown, snake: string, camel: string): string | null {
  const first = args[0];
  const plain =
    first != null && typeof first === "object" && Object.getPrototypeOf(first) === Object.prototype;
  const fromArgs = plain
    ? (first as Record<string, unknown>)[snake] || (first as Record<string, unknown>)[camel]
    : null;
  const fromInput =
    input != null && typeof input === "object" ? (input as Record<string, unknown>)[snake] : null;
  return ((fromArgs || fromInput) as string | null | undefined) ?? null;
}

function flushQuietly(): void {
  try {
    void providerManager
      .getProviderManager()
      .flush()
      .catch(() => {});
  } catch {
    // parity: flush failures are swallowed
  }
}

/**
 * Trace an agent execution: a span under the existing trace by default. Sync functions create a
 * new trace only with `createNewTrace` and no trace context (else they run untraced with a
 * warning); async functions create one whenever there is no trace context or `createNewTrace`.
 */
export function traceAgent(options: TraceAgentOptions = {}): FunctionDecorator {
  const { name, agentType = "agent", captureInput = true, captureOutput = true } = options;
  const { metadata, createNewTrace = false } = options;
  return <F extends AnyFunction>(fn: F): F => {
    const traceName = name || fn.name;
    const agentMetadata = { agent_type: agentType, ...(metadata || {}) };
    const context = `agent.${traceName}`;
    const prepare = (args: unknown[]) => ({
      input: captureInput ? captureFunctionInput(fn, args, options) : null,
      existing: getCurrentTraceId(),
    });
    const newTrace = (args: unknown[], input: unknown) => {
      const user_id = pick(args, input, "user_id", "userId");
      const session_id = pick(args, input, "session_id", "sessionId");
      const manager = providerManager.getProviderManager();
      const trace = manager.isEnabled
        ? (manager.trace(traceName, {
            user_id,
            session_id,
            input,
            metadata: agentMetadata,
          }) as TraceLike | null)
        : null;
      return { trace: trace || null, user_id, session_id };
    };
    const spanScope = (input: unknown) =>
      new SpanScope(context, { input, metadata: { ...agentMetadata } });
    const spanFailed = (span: SpanScope, e: unknown, traceId: string): void => {
      span.setError(pyStr(e));
      span.addMetadata("error_type", errorTypeName(e));
      errorReporter.reportError(e, { context, trace_id: traceId });
    };
    const call = (self: unknown, args: unknown[]): unknown => fn.apply(self, args as never[]);
    let wrapper: (this: unknown, ...args: unknown[]) => unknown;

    if (fn.constructor.name === "AsyncFunction") {
      wrapper = async function (this: unknown, ...args: unknown[]) {
        const { input, existing } = prepare(args);
        if (existing && !createNewTrace) {
          return spanScope(input).runAsync(async (span) => {
            try {
              const result = await call(this, args);
              if (captureOutput) span.setOutput(truncateData(_serializeOutput(result)));
              return result;
            } catch (e) {
              spanFailed(span, e, existing);
              throw e;
            }
          });
        }
        // parity: a new trace even without createNewTrace, and no context is set.
        await observabilityReady(); // TS-only: the provider may still wait for the SDK import
        const { trace, user_id } = newTrace(args, input);
        try {
          const result = await call(this, args);
          if (trace && captureOutput) trace.update?.({ output: _serializeOutput(result) });
          return result;
        } catch (e) {
          trace?.update?.({
            metadata: { ...agentMetadata, error: pyStr(e), error_type: errorTypeName(e) },
          });
          errorReporter.reportError(e, { context, trace_id: trace?.id || null, user_id });
          throw e;
        } finally {
          flushQuietly();
        }
      };
    } else {
      wrapper = function (this: unknown, ...args: unknown[]) {
        const { input, existing } = prepare(args);
        if (createNewTrace && !existing) {
          const { trace, user_id, session_id } = newTrace(args, input);
          if (trace) {
            // parity: the *existing* trace client is set, not the new trace, and never restored.
            setTraceContext({
              trace_id: trace.id ?? null,
              trace_client: getCurrentTraceClient(),
              user_id,
              session_id,
            });
          }
          try {
            const result = call(this, args);
            if (trace && captureOutput) trace.update?.({ output: _serializeOutput(result) });
            return result;
          } catch (e) {
            const denied = isPolicyDenied(e);
            trace?.update?.({
              metadata: {
                ...agentMetadata,
                [denied ? "policy_denied" : "error"]: pyStr(e),
                error_type: errorTypeName(e),
              },
            });
            if (!denied) {
              errorReporter.reportError(e, { context, trace_id: trace?.id || null, user_id });
            }
            throw e;
          } finally {
            flushQuietly();
          }
        }
        if (existing) {
          return spanScope(input).run((span) => {
            try {
              const result = call(this, args);
              if (captureOutput) span.setOutput(truncateData(_serializeOutput(result)));
              return result;
            } catch (e) {
              spanFailed(span, e, existing);
              throw e;
            }
          });
        }
        logger.warning(
          "@trace_agent on '%s' called without trace context. Skipping trace creation (use create_new_trace=True to create trace). Function will execute without tracing.",
          traceName,
        );
        return call(this, args);
      };
    }
    Object.defineProperty(wrapper, "name", { value: fn.name });
    Object.defineProperty(wrapper, "length", { value: fn.length });
    return wrapper as unknown as F;
  };
}
