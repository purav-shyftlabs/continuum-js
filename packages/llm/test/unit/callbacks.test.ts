// TS-only: llm/callbacks.py has no Python tests. Langfuse metadata key order (part of the trace
// format, spec 03 §3.4), the trace-context helpers and LangfuseTraceContext against a fake client.
import { getLogContext, LogContext, settings, VERSION } from "@shyftlabs/continuum-core";
import {
  getCurrentTraceId,
  getProviderRegistry,
  type ObservabilityProvider,
  TraceScope,
} from "@shyftlabs/continuum-observability";
import { overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  getLangfuseCallback,
  getLangfuseMetadata,
  getTraceContext,
  LangfuseTraceContext,
  setupLangfuse,
  withTraceContext,
} from "../../src/callbacks.js";

const FIXED = ["environment", "sdk_version", "sdk_name", "timestamp"];
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{6})?\+00:00$/;

describe("getLangfuseMetadata", () => {
  it("emits keys in Python's order (snapshot)", () => {
    overrideSettings({ environment: "staging" });
    const meta = getLangfuseMetadata({
      traceId: "t",
      spanId: "s",
      sessionId: "sess",
      userId: "u",
      tags: ["a"],
      customMetadata: { custom: 1, environment: "ignored" },
    });
    expect(ISO.test(String(meta.timestamp))).toBe(true);
    expect({ ...meta, timestamp: "<ts>", sdk_version: "<v>" }).toMatchInlineSnapshot(`
      {
        "custom": 1,
        "environment": "staging",
        "parent_observation_id": "s",
        "sdk_name": "orchestrator",
        "sdk_version": "<v>",
        "session_id": "sess",
        "tags": [
          "a",
        ],
        "timestamp": "<ts>",
        "trace_id": "t",
        "trace_user_id": "u",
      }
    `);
    expect(Object.keys(meta)).toEqual([
      "trace_id",
      "parent_observation_id",
      "session_id",
      "trace_user_id",
      "tags",
      "custom",
      "environment",
      "sdk_version",
      "sdk_name",
      "timestamp",
    ]);
    expect(meta.sdk_version).toBe(VERSION);
  });

  it("orders context keys, then custom keys, then the fixed keys that always win", () => {
    const id = fc.option(fc.stringMatching(/^[a-z0-9]{1,6}$/), { nil: null });
    fc.assert(
      fc.property(
        id,
        id,
        id,
        id,
        fc.option(fc.array(fc.string(), { maxLength: 2 }), { nil: null }),
        fc.dictionary(
          fc.constantFrom("x", "y", "environment", "sdk_name", "trace_id"),
          fc.integer(),
        ),
        (traceId, spanId, sessionId, userId, tags, custom) => {
          const meta = getLangfuseMetadata({
            traceId,
            spanId,
            sessionId,
            userId,
            tags,
            customMetadata: custom,
          });
          const head = [
            traceId && "trace_id",
            spanId && "parent_observation_id",
            sessionId && "session_id",
            userId && "trace_user_id",
            tags?.length && "tags",
          ].filter((k): k is string => typeof k === "string");
          const expected = [...head];
          for (const k of Object.keys(custom)) if (!expected.includes(k)) expected.push(k);
          for (const k of FIXED) if (!expected.includes(k)) expected.push(k);
          expect(Object.keys(meta)).toEqual(expected);
          expect(meta.environment).toBe(settings.environment);
          expect(meta.sdk_name).toBe("orchestrator");
          if (traceId) expect(meta.trace_id).toBe(custom.trace_id ?? traceId);
        },
      ),
      { numRuns: 80 },
    );
  });

  it("falls back to the observability context, then the log context", () => {
    const meta = new LogContext({ traceId: "log-trace", spanId: "log-span" }).run(() =>
      getLangfuseMetadata(),
    );
    expect(meta.trace_id).toBe("log-trace");
    expect(meta.parent_observation_id).toBe("log-span");
    const fromObs = new TraceScope({ trace_id: "obs-trace" }).run(() =>
      new LogContext({ traceId: "log-trace" }).run(() => getLangfuseMetadata()),
    );
    expect(fromObs.trace_id).toBe("obs-trace");
    expect(fromObs.parent_observation_id).toBe("obs-trace"); // span falls back to the trace
  });
});

describe("withTraceContext", () => {
  it("scopes the trace context to fn, sync or async, and leaves the caller untouched", async () => {
    await fc.assert(
      fc.asyncProperty(fc.uuid(), fc.uuid(), fc.boolean(), async (traceId, spanId, async) => {
        const before = getTraceContext();
        const inside = await withTraceContext({ traceId, spanId }, () =>
          async ? Promise.resolve(getTraceContext()) : getTraceContext(),
        );
        expect(inside).toEqual([traceId, spanId]);
        expect(getTraceContext()).toEqual(before);
        expect(getLogContext().trace_id).toBe(null);
      }),
      { numRuns: 30 },
    );
  });
});

/** Register a fake "langfuse" provider whose raw client records trace calls. */
function fakeLangfuse() {
  const trace = {
    id: "trace-1",
    update: vi.fn(),
    span: vi.fn(() => ({ id: "span" })),
    event: vi.fn(),
    score: vi.fn(),
    generation: vi.fn(),
    end: vi.fn(),
    getTraceUrl: () => "http://langfuse/trace-1",
  };
  const raw = { trace: vi.fn(() => trace) };
  const provider = { isEnabled: true, client: { isEnabled: true, client: raw } };
  getProviderRegistry().register("langfuse", provider as unknown as ObservabilityProvider, true);
  onTestFinished(() => {
    getProviderRegistry().unregister("langfuse");
  });
  return { raw, trace };
}

describe("LangfuseTraceContext", () => {
  it("publishes the trace inside run() and restores the context after", async () => {
    const { raw, trace } = fakeLangfuse();
    expect(getLangfuseCallback()).toBe(raw);
    const ctx = new LangfuseTraceContext("wf", { userId: "u", sessionId: "s", tags: ["t"] });
    const seen = await ctx.run(async (c) => {
      c.update("out", { k: 1 });
      c.event("e");
      c.score("quality", 0.5, "ok");
      return [getCurrentTraceId(), getLogContext().trace_id, c.getTraceUrl()];
    });
    expect(seen).toEqual(["trace-1", "trace-1", "http://langfuse/trace-1"]);
    expect(getCurrentTraceId()).toBeNull();
    expect(raw.trace).toHaveBeenCalledWith({
      name: "wf",
      userId: "u",
      sessionId: "s",
      metadata: { k: 1 },
      tags: ["t"],
      input: null,
    });
    expect(trace.update).toHaveBeenCalledWith({ output: "out", metadata: { k: 1 } });
    expect(trace.score).toHaveBeenCalledWith({ name: "quality", value: 0.5, comment: "ok" });
  });

  it("flags the trace with the error and rethrows", async () => {
    const { trace } = fakeLangfuse();
    const ctx = new LangfuseTraceContext("wf", { metadata: { a: 1 } });
    await expect(
      ctx.run(() => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(trace.update).toHaveBeenCalledWith({
      metadata: { a: 1, error: "boom" },
      level: "ERROR",
    });
  });

  it("is a no-op without a Langfuse provider", async () => {
    getProviderRegistry().unregister("langfuse");
    const ctx = new LangfuseTraceContext("wf");
    expect(await ctx.run(() => ctx.getTraceId())).toBeNull();
    expect(ctx.span("s")).toBeNull();
    expect(ctx.getTraceUrl()).toBeNull();
    expect(getLangfuseCallback()).toBeNull();
  });
});

describe("setupLangfuse", () => {
  it("returns false when observability is not configured", () => {
    overrideSettings({ langfusePublicKey: null, langfuseSecretKey: null });
    expect(setupLangfuse()).toBe(false);
  });
});
