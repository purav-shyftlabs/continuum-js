// Ported from tests/unit/agent/trace/test_trace_store.py @ continuum 2.1.0 (fa2f7de)
/**
 * Unit tests for the infra-free trace stores (Slice 2). The Redis backend is covered against real
 * Redis in test/integration/trace-store-redis.test.ts.
 */
import { describe, expect, it } from "vitest";
import {
  DecisionStep,
  DecisionTrace,
  InMemoryTraceStore,
  isTraceStore,
  NullTraceStore,
  RedisTraceStore,
  StepKind,
} from "../../../../src/index.js";

function trace(runId = "run_x"): DecisionTrace {
  const t = new DecisionTrace({ runId, rootAgent: "a", userQuery: "q" });
  t.add(
    new DecisionStep({
      stepId: "s1",
      kind: StepKind.LLM_CALL,
      agentName: "a",
      output: "hello",
      totalTokens: 10,
    }),
  );
  t.finalResponse = "hello";
  return t;
}

describe("TestProtocolConformance", () => {
  it("test_all_backends_satisfy_protocol", () => {
    expect(isTraceStore(new NullTraceStore())).toBe(true);
    expect(isTraceStore(new InMemoryTraceStore())).toBe(true);
    // Constructing with no client does not connect (the client is lazy), so this is safe offline.
    expect(isTraceStore(new RedisTraceStore())).toBe(true);
  });
});

describe("TestInMemoryTraceStore", () => {
  it("test_roundtrip_and_delete", async () => {
    const store = new InMemoryTraceStore();
    await store.save(trace("r"));
    const got = await store.get("r");
    expect(got).not.toBeNull();
    expect(got?.runId).toBe("r");
    expect(await store.delete("r")).toBe(true);
    expect(await store.get("r")).toBeNull();
    expect(await store.delete("r")).toBe(false);
  });
});

describe("TestNullTraceStore", () => {
  it("test_noop", async () => {
    const store = new NullTraceStore();
    await store.save(trace("r"));
    expect(await store.get("r")).toBeNull();
    expect(await store.delete("r")).toBe(false);
  });
});
