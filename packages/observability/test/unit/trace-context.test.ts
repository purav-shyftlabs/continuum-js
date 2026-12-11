// TS-only: trace context semantics (spec 06 §3.1, §3.6, §5.3); the Python suite has no direct tests.
// Context values, payloads and errors are generated; every case runs in a fresh forked context.
import { ModelAccessDeniedError } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { ProviderManager } from "../../src/provider-manager.js";
import * as tc from "../../src/trace-context.js";

const KEYS = [
  "trace_id",
  "trace_client",
  "span_id",
  "span_client",
  "user_id",
  "session_id",
  "agent_name",
  "run_id",
] as const;
type Key = (typeof KEYS)[number];

const read = (): Record<Key, unknown> => ({
  trace_id: tc.getCurrentTraceId(),
  trace_client: tc.getCurrentTraceClient(),
  span_id: tc.getCurrentSpanId(),
  span_client: tc.getCurrentSpanClient(),
  user_id: tc.getCurrentUserId(),
  session_id: tc.getCurrentSessionId(),
  agent_name: tc.getCurrentAgentName(),
  run_id: tc.getCurrentRunId(),
});

const id = fc.stringMatching(/^[a-z0-9-]{1,12}$/);
const client = id.map((name) => ({ name }) as unknown as tc.ObservationClient);
const values = fc.record(
  {
    trace_id: fc.option(id),
    trace_client: fc.option(client),
    span_id: fc.option(id),
    span_client: fc.option(client),
    user_id: fc.option(id),
    session_id: fc.option(id),
    agent_name: fc.option(id),
    run_id: fc.option(id),
  },
  { requiredKeys: [] },
);
const runs = { numRuns: 40 };

/** Runs `fn` in a fresh forked context with every trace var cleared. */
function fresh<R>(fn: () => R): R {
  return tc.forkTraceContext(() => {
    tc.clearTraceContext();
    return fn();
  });
}

function fakeManager(result: unknown, enabled = true) {
  const manager = { isEnabled: enabled, span: vi.fn(() => result) };
  vi.spyOn(tc.internals, "getProviderManager").mockReturnValue(
    manager as unknown as ProviderManager,
  );
  vi.spyOn(tc.internals, "getParentClient").mockImplementation(() => tc.getParentClient());
  return manager;
}

describe("trace context vars", () => {
  it("token restores all 8 vars and a null argument never clears a var", () => {
    fc.assert(
      fc.property(values, values, (before, update) =>
        fresh(() => {
          tc.setTraceContext(before);
          const start = read();
          const token = tc.setTraceContext(update);
          const now = read();
          for (const k of KEYS) expect(now[k]).toBe(update[k] ?? start[k]);
          tc.restoreTraceContext(token);
          expect(read()).toEqual(start);
        }),
      ),
      runs,
    );
  });

  it("clearTraceContext clears every var but leaves sampling alone", () => {
    fc.assert(
      fc.property(values, fc.boolean(), (v, sampling) =>
        fresh(() => {
          tc.setTraceContext(v);
          tc.setSamplingEnabled(sampling);
          tc.clearTraceContext();
          for (const x of Object.values(read())) expect(x).toBeNull();
          expect(tc.isSamplingEnabled()).toBe(sampling);
        }),
      ),
      runs,
    );
  });

  it("parent observation id and client prefer the span over the trace", () => {
    fc.assert(
      fc.property(values, (v) =>
        fresh(() => {
          tc.setTraceContext(v);
          expect(tc.getParentObservationId()).toBe(v.span_id || v.trace_id || null);
          expect(tc.getParentClient()).toBe(v.span_client || v.trace_client || null);
          const md = tc.buildLangfuseMetadata({ extra: v.agent_name });
          expect(Object.values(md)).not.toContain(null);
          expect(md.trace_id).toBe(v.trace_id ?? undefined);
          expect(tc.getTraceMetadata().parent_observation_id).toBe(tc.getParentObservationId());
        }),
      ),
      runs,
    );
  });

  it("an imperative set survives later awaits in the same flow (test_workflow_trace_grouping)", async () => {
    await fc.assert(
      fc.asyncProperty(id, id, fc.nat({ max: 3 }), async (parent, spanName, ticks) =>
        fresh(async () => {
          tc.setTraceContext({ trace_id: parent });
          // A non-owning nested step: opens and closes its own span scope across awaits.
          const nested = async () => {
            for (let i = 0; i < ticks; i++) await Promise.resolve();
            await new tc.SpanScope(spanName).runAsync(async () => {
              await Promise.resolve();
              expect(tc.getCurrentTraceId()).toBe(parent);
            });
          };
          await nested();
          expect(tc.getCurrentTraceId()).toBe(parent);
          // An owning step sets context before its first await (as start_trace does): the caller sees it.
          const start = async (traceId: string) => {
            tc.setTraceContext({ trace_id: traceId });
            await Promise.resolve();
          };
          await start(`${parent}-own`);
          expect(tc.getCurrentTraceId()).toBe(`${parent}-own`);
        }),
      ),
      { numRuns: 20 },
    );
  });

  it("a child promise's sets after its first await do not leak to the parent", async () => {
    await fc.assert(
      fc.asyncProperty(id, id, async (parent, child) =>
        fresh(async () => {
          tc.setTraceContext({ trace_id: parent });
          const work = async () => {
            await Promise.resolve();
            tc.setTraceContext({ trace_id: child });
            return tc.getCurrentTraceId();
          };
          expect(await Promise.all([work(), work()])).toEqual([child, child]);
          expect(tc.getCurrentTraceId()).toBe(parent);
        }),
      ),
      { numRuns: 20 },
    );
  });
});

describe("SpanScope", () => {
  it("skips the span when there is no trace context (never creates a trace)", () => {
    fc.assert(
      fc.property(id, fc.jsonValue({ maxDepth: 2 }), (name, input) =>
        fresh(() => {
          const manager = fakeManager({ end: vi.fn() });
          new tc.SpanScope(name, { input }).run((scope) => {
            expect(scope._spanClient).toBeNull();
            expect(tc.getCurrentSpanId()).toBeNull();
          });
          expect(manager.span).not.toHaveBeenCalled();
        }),
      ),
      runs,
    );
  });

  it("the manager path passes no id, so the context span id is not the provider's", () => {
    fc.assert(
      fc.property(id, id, id, (traceId, name, providerId) =>
        fresh(() => {
          const providerSpan = { id: providerId, end: vi.fn() };
          const manager = fakeManager(providerSpan);
          tc.setTraceContext({ trace_id: traceId });
          new tc.SpanScope(name).run((scope) => {
            expect(tc.getCurrentSpanClient()).toBe(providerSpan);
            expect(tc.getCurrentSpanId()).toBe(scope._spanId);
            expect(tc.getCurrentSpanId()).not.toBe(providerId);
          });
          const [opts] = manager.span.mock.calls[0] as unknown as [Record<string, unknown>];
          expect(opts).not.toHaveProperty("id");
          expect(opts).toMatchObject({ trace_id: traceId, parent_observation_id: traceId, name });
          expect(tc.getCurrentSpanId()).toBeNull();
          expect(providerSpan.end).toHaveBeenCalledOnce();
        }),
      ),
      runs,
    );
  });

  it("a PolicyDeniedError does not mark the span ERROR; other errors do", () => {
    const failure = fc.oneof(
      id.map((m) => ({ err: new ModelAccessDeniedError({ model: m }) as Error, denied: true })),
      id.map((m) => ({ err: new Error(m), denied: false })),
    );
    fc.assert(
      fc.property(id, failure, fc.constantFrom("DEFAULT", "WARNING"), (traceId, f, level) =>
        fresh(() => {
          const end = vi.fn();
          const parent = { span: vi.fn(() => ({ end })) };
          tc.setTraceContext({ trace_id: traceId, trace_client: parent as never });
          const scope = new tc.SpanScope("op", { level });
          expect(() =>
            scope.run(() => {
              throw f.err;
            }),
          ).toThrow(f.err);
          const [body] = end.mock.calls[0] as [Record<string, unknown>];
          expect(body.level).toBe(f.denied ? level : "ERROR");
          expect(body.statusMessage).toBe(f.denied ? null : f.err.message);
          expect((body.metadata as Record<string, unknown>).latency_ms).toBeTypeOf("number");
          expect(tc.getCurrentSpanId()).toBeNull();
        }),
      ),
      runs,
    );
  });

  it("parent client path passes the span id and restores the context on exit", () => {
    fc.assert(
      fc.property(id, fc.jsonValue({ maxDepth: 2 }), (name, output) =>
        fresh(() => {
          const child = { end: vi.fn() };
          const parent = { span: vi.fn(() => child) };
          tc.setTraceContext({ trace_id: "t", trace_client: parent as never });
          new tc.SpanScope(name).run((scope) => {
            expect(tc.getCurrentSpanClient()).toBe(child);
            scope.setOutput(output);
          });
          const [kw] = parent.span.mock.calls[0] as unknown as [Record<string, unknown>];
          expect(kw.id).toMatch(/^[0-9a-f-]{36}$/);
          expect(child.end.mock.calls[0]?.[0].output).toEqual(tc.truncateData(output));
          expect(tc.getCurrentSpanClient()).toBeNull();
        }),
      ),
      runs,
    );
  });
});

describe("truncateData and tracedOperation", () => {
  it("non-finite floats round-trip like json.loads", () => {
    fc.assert(
      fc.property(fc.constantFrom(Number.NaN, Infinity, -Infinity), id, (x, s) => {
        expect(tc.truncateData({ x, s: `NaN ${s}`, l: [x] })).toEqual({ x, s: `NaN ${s}`, l: [x] });
      }),
      runs,
    );
  });

  it("captures str(args) up to 500 chars and the output, sync and async", async () => {
    const parent = { span: vi.fn(() => ({ end: vi.fn() })) };
    await fresh(async () => {
      tc.setTraceContext({ trace_id: "t", trace_client: parent as never });
      const add = tc.tracedOperation("op.add")((a: number, b: number) => a + b);
      const echo = tc.tracedOperation()(async function echo(s: string) {
        return s;
      });
      expect(add(1, 2)).toBe(3);
      expect(await echo("x".repeat(600))).toHaveLength(600);
      expect(echo.name).toBe("echo");
      const calls = parent.span.mock.calls as unknown as [Record<string, unknown>][];
      expect(calls.map(([kw]) => kw.name)).toEqual(["op.add", "echo"]);
      expect(calls[0]?.[0].input).toEqual({ args: "(1, 2)", kwargs: {} });
      expect(String((calls[1]?.[0].input as { args?: string } | undefined)?.args)).toHaveLength(
        500,
      );
    });
  });
});
