// TS-only: tracing object model and TracingManager (spec 06 §3.6, §5.3); the Python suite has no
// direct tests. Names, ids, payloads and errors are generated; each case runs in a fresh context.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import * as obs from "../../src/index.js";
import type { ProviderManager } from "../../src/provider-manager.js";
import * as tc from "../../src/trace-context.js";
import { GenerationSpan, type Span, SpanData, Trace, TraceData } from "../../src/tracing.js";
import { TracingManager, tracingManagerFactory } from "../../src/tracing-manager.js";

const id = fc.stringMatching(/^[a-z0-9-]{1,12}$/);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const runs = { numRuns: 30 };

function fresh<R>(fn: () => R): R {
  return tc.forkTraceContext(() => {
    tc.clearTraceContext();
    return fn();
  });
}

type Fn = ReturnType<typeof vi.fn>;
interface Sdk {
  span: Fn;
  generation: Fn;
  update: Fn;
  end: Fn;
  event: Fn;
  score: Fn;
  getTraceUrl: Fn;
}

/** A recording SDK client whose children are recording clients too. */
function sdkClient(): Sdk {
  return {
    update: vi.fn(),
    end: vi.fn(),
    event: vi.fn(),
    score: vi.fn(),
    getTraceUrl: vi.fn(),
    span: vi.fn(() => sdkClient()),
    generation: vi.fn(() => sdkClient()),
  };
}

function managerWith(traceResult: unknown, enabled = true): TracingManager {
  const pm = {
    isEnabled: enabled,
    trace: vi.fn(() => traceResult),
    flush: vi.fn(),
    shutdown: vi.fn(),
  };
  const m = new TracingManager();
  m._providerManager = pm as unknown as ProviderManager;
  return m;
}

const asClient = (c: unknown) => c as tc.ObservationClient;

describe("TracingManager.createTrace", () => {
  it("normal path: new uuid in context, not passed to the provider (id mismatch)", () => {
    fc.assert(
      fc.property(id, fc.option(id), fc.option(id), (name, user, session) =>
        fresh(() => {
          const lf = sdkClient();
          const m = managerWith(lf);
          const trace = m.createTrace(name, { user_id: user, session_id: session }) as Trace;
          expect(trace.id).toMatch(UUID);
          expect(trace.langfuseTrace).toBe(lf);
          const pm = m._providerManager as unknown as { trace: ReturnType<typeof vi.fn> };
          const [pmName, opts] = pm.trace.mock.calls[0] as [string, Record<string, unknown>];
          expect(pmName).toBe(name);
          expect(opts).not.toHaveProperty("id");
          expect(opts).not.toHaveProperty("release");
          expect(tc.getCurrentTraceId()).toBe(trace.id);
          expect(tc.getCurrentTraceClient()).toBe(lf);
          expect(tc.getCurrentUserId()).toBe(user);
        }),
      ),
      runs,
    );
  });

  it("guard: existing trace id with a client wraps it under a new uuid; without a client null", () => {
    fc.assert(
      fc.property(id, id, fc.boolean(), fc.option(id), (existing, name, hasClient, ctxUser) =>
        fresh(() => {
          const lf = sdkClient();
          tc.setTraceContext({
            trace_id: existing,
            trace_client: hasClient ? asClient(lf) : null,
            user_id: ctxUser,
          });
          const m = managerWith(sdkClient());
          const trace = m.createTrace(name);
          if (!hasClient) expect(trace).toBeNull();
          else {
            expect(trace?.langfuseTrace).toBe(lf);
            expect(trace?.id).not.toBe(existing);
            expect(trace?._data.user_id).toBe(ctxUser);
          }
          expect(tc.getCurrentTraceId()).toBe(existing);
          const forced = m.createTrace(name, { force: true });
          expect(tc.getCurrentTraceId()).toBe(forced?.id);
        }),
      ),
      runs,
    );
  });
});

describe("TracingManager.traceScope", () => {
  it("leaks the createTrace context after the scope ends (sync and async)", async () => {
    await fc.assert(
      fc.asyncProperty(id, fc.boolean(), async (name, isAsync) =>
        fresh(async () => {
          const m = managerWith(sdkClient());
          let inside: string | null = null;
          const body = (t: Trace) => {
            inside = tc.getCurrentTraceId();
            return t.id;
          };
          const traceId = isAsync
            ? await m.traceScope(name, {}, async (t) => body(t))
            : m.traceScope(name, {}, body);
          expect(inside).toBe(traceId);
          expect(tc.getCurrentTraceId()).toBe(traceId);
        }),
      ),
      runs,
    );
  });

  it("records the error update and error event, then rethrows", async () => {
    await fc.assert(
      fc.asyncProperty(id, id, fc.boolean(), async (name, msg, isAsync) =>
        fresh(async () => {
          const lf = sdkClient();
          const m = managerWith(lf);
          const err = new TypeError(msg);
          const run = () =>
            isAsync
              ? m.traceScope(name, {}, async () => {
                  throw err;
                })
              : m.traceScope(name, {}, () => {
                  throw err;
                });
          await expect(async () => run()).rejects.toBe(err);
          expect(lf.update).toHaveBeenCalledWith(
            expect.objectContaining({ metadata: { error: msg, error_type: "TypeError" } }),
          );
          expect(lf.event).toHaveBeenCalledWith(
            expect.objectContaining({
              name: "error",
              output: { error: msg, type: "TypeError" },
              level: "ERROR",
            }),
          );
        }),
      ),
      runs,
    );
  });

  it("throws TypeError when createTrace returns null (Python AttributeError)", () => {
    fc.assert(
      fc.property(id, id, (existing, name) =>
        fresh(() => {
          tc.setTraceContext({ trace_id: existing });
          const m = managerWith(sdkClient());
          expect(() => m.traceScope(name, {}, () => 1)).toThrow(TypeError);
          expect(() => m.enterTrace(name)).toThrow(TypeError);
        }),
      ),
      runs,
    );
  });
});

describe("TracingManager.spanScope", () => {
  it("without a parent yields a dummy span and leaves the context alone", () => {
    fc.assert(
      fc.property(id, fc.jsonValue({ maxDepth: 2 }), (name, input) =>
        fresh(() => {
          const span = new TracingManager().spanScope(name, { input }, (s) => {
            expect(tc.getCurrentSpanId()).toBeNull();
            return s;
          });
          expect(span._langfuseSpan).toBeNull();
          expect(span._data.input).toEqual(input);
          expect(span._data.end_time).toBeInstanceOf(Date);
        }),
      ),
      runs,
    );
  });

  it("under a trace passes the data id to the SDK, sets and restores the context, ends on error", () => {
    fc.assert(
      fc.property(id, id, fc.option(id), (traceId, name, msg) =>
        fresh(() => {
          const lf = sdkClient();
          tc.setTraceContext({ trace_id: traceId, trace_client: asClient(lf) });
          const m = new TracingManager();
          const body = (s: Span) => {
            expect(tc.getCurrentSpanId()).toBe(s.id);
            if (msg !== null) throw new Error(msg);
            return s;
          };
          let span: Span | undefined;
          try {
            span = m.spanScope(name, {}, (s) => {
              span = s;
              return body(s);
            });
          } catch {}
          expect(lf.span.mock.calls[0]?.[0]).toMatchObject({
            id: span?.id,
            name,
            level: "DEFAULT",
          });
          const child = lf.span.mock.results[0]?.value as Sdk;
          expect(child.end).toHaveBeenCalledOnce();
          if (msg !== null)
            expect(child.end.mock.calls[0]?.[0]).toMatchObject({
              level: "ERROR",
              statusMessage: msg,
              metadata: { error: msg, error_type: "Error" },
            });
          expect(tc.getCurrentSpanId()).toBeNull();
          expect(tc.getCurrentTraceId()).toBe(traceId);
        }),
      ),
      runs,
    );
  });
});

describe("Span, GenerationSpan and Trace wrappers", () => {
  it("apply only truthy values locally, merge metadata, extend tags, send camelCase to the SDK", () => {
    fc.assert(
      fc.property(
        fc.dictionary(id, id, { maxKeys: 3 }),
        fc.dictionary(id, id, { maxKeys: 3 }),
        fc.array(id, { maxLength: 3 }),
        fc.array(id, { maxLength: 3 }),
        (m1, m2, t1, t2) => {
          const lf = sdkClient();
          const trace = new Trace(asClient(lf), TraceData({ name: "n", metadata: m1, tags: t1 }));
          trace.update({ metadata: m2, tags: t2, user_id: "u", name: "" });
          expect(trace._data.metadata).toEqual({ ...m1, ...m2 });
          expect(trace._data.tags).toEqual([...t1, ...t2]);
          expect(trace.name).toBe("n");
          expect(lf.update.mock.calls[0]?.[0]).toMatchObject({ userId: "u", tags: t2 });
        },
      ),
      runs,
    );
  });

  it("generation usage is sent only when a token count is truthy, nulls dropped", () => {
    const count = fc.option(fc.nat({ max: 5 }));
    fc.assert(
      fc.property(count, count, count, (p, c, t) => {
        const lf = sdkClient();
        const gen = new Trace(asClient(lf), TraceData({ name: "t" })).generation("g", {
          model: "m",
          model_parameters: { temperature: 0 },
        });
        expect(gen).toBeInstanceOf(GenerationSpan);
        expect(lf.generation.mock.calls[0]?.[0]).toMatchObject({
          id: gen.id,
          modelParameters: { temperature: 0 },
        });
        gen.end({ usage_prompt_tokens: p, usage_completion_tokens: c, usage_total_tokens: t });
        const sdk = lf.generation.mock.results[0]?.value as Record<
          string,
          ReturnType<typeof vi.fn>
        >;
        const usage = sdk.end?.mock.calls[0]?.[0].usage;
        if (!(p || c || t)) expect(usage).toBeNull();
        else
          expect(usage).toEqual(
            Object.fromEntries(
              Object.entries({ promptTokens: p, completionTokens: c, totalTokens: t }).filter(
                ([, v]) => v !== null,
              ),
            ),
          );
        expect(gen._data.end_time).toBeInstanceOf(Date);
      }),
      runs,
    );
  });

  it("SDK failures are logged, never thrown; getTraceUrl returns null on error", () => {
    fc.assert(
      fc.property(id, (msg) => {
        const boom = () => {
          throw new Error(msg);
        };
        const lf = { span: boom, update: boom, event: boom, score: boom, getTraceUrl: boom };
        const trace = new Trace(asClient(lf), TraceData({ name: "t" }));
        expect(trace.span("s")._langfuseSpan).toBeNull();
        expect(() => trace.update({ name: "x" })).not.toThrow();
        expect(() => trace.event("e")).not.toThrow();
        expect(() => trace.score("s", 1, { data_type: "NUMERIC" })).not.toThrow();
        expect(trace.getTraceUrl()).toBeNull();
        expect(() => SpanData({ name: "x", level: "BAD" as never })).toThrow();
      }),
      runs,
    );
  });
});

describe("exports", () => {
  it("tracingManagerFactory creates TracingManagers and is replaceable", async () => {
    expect(obs.tracingManagerFactory).toBe(tracingManagerFactory);
    expect(tracingManagerFactory.create()).toBeInstanceOf(TracingManager);
    const fake = new TracingManager();
    vi.spyOn(tracingManagerFactory, "create").mockReturnValue(fake);
    expect(obs.tracingManagerFactory.create()).toBe(fake);
    const m = managerWith(null);
    await expect(m.shutdown()).resolves.toBeUndefined();
  });
});
