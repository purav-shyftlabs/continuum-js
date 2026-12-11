// TS-only: ErrorReporter wire format and queueing (spec 06 §3.5, §5.3). Errors, ids, contexts and
// metadata are generated; a recording fake stands in for the provider manager.
import {
  ErrorCategory,
  ErrorSeverity,
  LogContext,
  ModelAccessDeniedError,
  OrchestratorError,
  redactDict,
  redactSensitiveValues,
  setErrorReporter,
} from "@shyftlabs/continuum-core";
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  disableErrorReporting,
  ErrorReporter,
  ErrorReportingContext,
  enableErrorReporting,
  flushErrors,
  reportError,
  reportException,
} from "../../src/error-reporter.js";
import { __setForTests, type ProviderManager } from "../../src/provider-manager.js";

function fakeManager(isEnabled = true) {
  const errorTrace = { event: vi.fn() };
  const m = {
    isEnabled,
    trace: vi.fn((_name: string, _opts: Record<string, unknown>) => errorTrace as unknown),
    event: vi.fn((_opts: Record<string, unknown>) => null),
    flush: vi.fn(async () => {}),
    errorTrace,
  };
  __setForTests(m as unknown as ProviderManager);
  return m;
}

const word = fc.stringMatching(/^[a-z][a-z_]{0,10}$/);
const maybe = <T>(a: fc.Arbitrary<T>) => fc.option(a, { nil: undefined });
const severity = fc.constantFrom(...Object.values(ErrorSeverity));
const orchestratorError = fc
  .record({
    msg: fc.string(),
    errorCode: fc.stringMatching(/^[A-Z][A-Z_]{0,12}$/),
    category: fc.constantFrom(...Object.values(ErrorCategory)),
    severity,
    context: fc.dictionary(word, fc.string(), { maxKeys: 3 }),
    cause: maybe(fc.string()),
  })
  .map(
    (r) =>
      new OrchestratorError(r.msg, {
        errorCode: r.errorCode,
        category: r.category,
        severity: r.severity,
        context: r.context,
        originalError: r.cause === undefined ? null : new TypeError(r.cause),
      }),
  );
const plainError = fc
  .tuple(fc.constantFrom(Error, TypeError, RangeError, SyntaxError), fc.string())
  .map(([C, m]) => new C(m));
const anyError = fc.oneof(orchestratorError, plainError);

beforeEach(async () => {
  setErrorReporter(null);
  enableErrorReporting();
  fakeManager(false);
  await flushErrors(); // drain whatever an earlier test queued
});
afterEach(() => {
  __setForTests(null);
  enableErrorReporting();
});

describe("ErrorReporter", () => {
  it("reports onto the trace as an event, else as a new error-<code> trace", () => {
    fc.assert(
      fc.property(
        anyError,
        maybe(word),
        maybe(word),
        maybe(fc.dictionary(word, fc.string(), { maxKeys: 3 })),
        word,
        (error, context, traceId, metadata, environment) => {
          overrideSettings({ environment });
          const m = fakeManager();
          reportError(error, { context, trace_id: traceId, metadata, immediate: true });

          const isOrch = error instanceof OrchestratorError;
          const code = isOrch ? error.errorCode : "UNKNOWN_ERROR";
          const category = isOrch ? error.category : "unknown";
          const eventName = context ? `error.${context}.${error.name}` : `error.${error.name}`;
          const expectedMeta: Record<string, unknown> = {
            error_code: code,
            category,
            severity: isOrch ? error.severity : "high",
            environment,
            timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*\+00:00$/),
          };
          if (isOrch && Object.keys(error.context).length > 0) {
            expectedMeta.context_data = redactDict(error.context);
          }
          if (isOrch && error.originalError) {
            expectedMeta.original_error = {
              type: "TypeError",
              message: redactSensitiveValues(error.originalError.message),
            };
          }
          Object.assign(expectedMeta, redactDict(metadata ?? {}));
          const input = { message: redactSensitiveValues(error.message), traceback: error.stack };
          const event = { name: eventName, input, metadata: expectedMeta, level: "ERROR" };

          if (traceId) {
            expect(m.trace).not.toHaveBeenCalled();
            expect(m.event).toHaveBeenCalledExactlyOnceWith({ trace_id: traceId, ...event });
          } else {
            expect(m.event).not.toHaveBeenCalled();
            expect(m.trace).toHaveBeenCalledExactlyOnceWith(`error-${code}`, {
              user_id: null,
              session_id: null,
              input,
              metadata: expectedMeta,
              tags: ["error", category],
            });
            expect(m.errorTrace.event).toHaveBeenCalledExactlyOnceWith(event);
          }
        },
      ),
    );
  });

  it("ids fall back to the log context, then to the OrchestratorError's own", () => {
    fc.assert(
      fc.property(maybe(word), maybe(word), maybe(word), (explicit, logged, own) => {
        const error = new OrchestratorError("x", { traceId: own ?? null, spanId: own ?? null });
        const data = new LogContext({ traceId: logged, spanId: logged, userId: logged }).run(() =>
          new ErrorReporter()._buildErrorData(error, { trace_id: explicit, span_id: explicit }),
        );
        const expected = explicit || logged || own;
        expect(data.trace_id).toBe(expected);
        expect(data.span_id).toBe(expected);
        expect(data.user_id).toBe(logged);
        expect("session_id" in data).toBe(false); // optional keys only when truthy
      }),
    );
  });

  it("immediate defaults to HIGH/CRITICAL for OrchestratorError and true otherwise", async () => {
    await fc.assert(
      fc.asyncProperty(anyError, maybe(fc.boolean()), async (error, immediate) => {
        const m = fakeManager();
        reportError(error, { trace_id: "t", immediate });
        const queued =
          immediate === false ||
          (immediate == null &&
            error instanceof OrchestratorError &&
            (error.severity === "low" || error.severity === "medium"));
        expect(m.event).toHaveBeenCalledTimes(queued ? 0 : 1);
        await flushErrors();
        expect(m.event).toHaveBeenCalledTimes(1);
        expect(m.flush).toHaveBeenCalledOnce();
      }),
    );
  });

  it("the queue keeps the newest 1000 errors", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 2500 }), async (n) => {
        const m = fakeManager();
        const reporter = new ErrorReporter();
        // A preset stack: formatting thousands of real stacks (source-mapped under vitest) costs
        // ~10x the queue work and timed out on loaded runners.
        const error = (i: number) => Object.assign(new Error(String(i)), { stack: `Error: ${i}` });
        for (let i = 0; i < n; i++) reporter.report(error(i), { immediate: false });
        expect(m.trace).not.toHaveBeenCalled();
        await flushErrors();
        const kept = m.trace.mock.calls.map(([, o]) => (o.input as { message: string }).message);
        const first = Math.max(0, n - 1000);
        expect(kept).toEqual(Array.from({ length: n - first }, (_, i) => String(first + i)));
      }),
      { numRuns: 15 },
    );
  });

  it("disable stops report and flush; enable restores them", async () => {
    await fc.assert(
      fc.asyncProperty(anyError, async (error) => {
        const m = fakeManager();
        disableErrorReporting();
        reportError(error, { immediate: true });
        reportError(error, { immediate: false });
        await flushErrors();
        expect(new ErrorReporter().isEnabled).toBe(false);
        expect(m.trace).not.toHaveBeenCalled();
        expect(m.flush).not.toHaveBeenCalled();
        enableErrorReporting();
        expect(new ErrorReporter().isEnabled).toBe(true);
        reportError(error, { immediate: true });
        expect(m.trace).toHaveBeenCalledOnce();
      }),
    );
  });

  it("a disabled manager or a throwing provider never reaches the caller", () => {
    fc.assert(
      fc.property(anyError, fc.boolean(), (error, enabled) => {
        const m = fakeManager(enabled);
        m.trace.mockImplementation(() => {
          throw new Error("provider down");
        });
        expect(() => reportError(error, { immediate: true })).not.toThrow();
        expect(m.trace).toHaveBeenCalledTimes(enabled ? 1 : 0);
      }),
    );
  });

  it("policy denials are dropped at reportError", () => {
    fc.assert(
      fc.property(word, (model) => {
        const m = fakeManager();
        reportError(new ModelAccessDeniedError({ model }), { immediate: true });
        expect(m.trace).not.toHaveBeenCalled();
      }),
    );
  });
});

describe("reportException", () => {
  it("reports the given error with its context and no session id", () => {
    fc.assert(
      fc.property(plainError, word, word, (error, context, user) => {
        const m = fakeManager();
        reportException(context, error, { user_id: user });
        expect(m.trace).toHaveBeenCalledOnce();
        expect(m.trace.mock.calls[0]?.[1]).toMatchObject({ session_id: null });
        expect(m.errorTrace.event.mock.calls[0]?.[0]).toMatchObject({
          name: `error.${context}.${error.name}`,
        });
        reportException(context, null);
        expect(m.trace).toHaveBeenCalledOnce();
      }),
    );
  });
});

describe("ErrorReportingContext", () => {
  it("reports once, then rethrows unless reraise is false", async () => {
    await fc.assert(
      fc.asyncProperty(
        plainError,
        word,
        fc.boolean(),
        fc.boolean(),
        async (error, ctx, reraise, sync) => {
          const m = fakeManager();
          const scope = new ErrorReportingContext(ctx, { trace_id: "t", reraise });
          const fail = (): never => {
            throw error;
          };
          const outcome = sync
            ? (() => {
                try {
                  return { value: scope.runSync(fail) };
                } catch (e) {
                  return { thrown: e };
                }
              })()
            : await scope
                .run(async () => fail())
                .then(
                  (value) => ({ value }),
                  (thrown: unknown) => ({ thrown }),
                );
          expect(outcome).toEqual(reraise ? { thrown: error } : { value: undefined });
          expect(m.event).toHaveBeenCalledOnce();
          expect(m.event.mock.calls[0]?.[0]).toMatchObject({ name: `error.${ctx}.${error.name}` });
        },
      ),
    );
  });

  it("passes the value through when nothing throws", async () => {
    await fc.assert(
      fc.asyncProperty(fc.anything(), async (v) => {
        const m = fakeManager();
        const scope = new ErrorReportingContext("c");
        expect(scope.runSync(() => v)).toBe(v);
        expect(await scope.run(async () => v)).toBe(v);
        expect(m.trace).not.toHaveBeenCalled();
      }),
    );
  });
});
