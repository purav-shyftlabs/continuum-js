// Ported from tests/unit/agent/trace/test_trace_types.py @ continuum 2.1.0 (fa2f7de)
/** Unit tests for the decision-trace data model (Slice 1). */
import { pyJsonDumps } from "@shyftlabs/continuum-core";
import { describe, expect, it } from "vitest";
import {
  DecisionStep,
  DecisionTrace,
  SCHEMA_VERSION,
  StepKind,
  TraceDetail,
} from "../../../../src/index.js";

function sampleTrace(): DecisionTrace {
  const trace = new DecisionTrace({
    runId: "run_a1b2c3",
    rootAgent: "support_agent",
    userQuery: "Is my order delayed?",
  });
  const s1 = trace.add(
    new DecisionStep({
      stepId: "s1",
      kind: StepKind.REASONING,
      agentName: "support_agent",
      turn: 1,
      decision: "call lookup_order",
      rationale: "I don't know the order state yet",
    }),
  );
  trace.add(
    new DecisionStep({
      stepId: "s2",
      kind: StepKind.TOOL_CALL,
      agentName: "support_agent",
      turn: 1,
      parentId: s1.stepId,
      input: { tool: "lookup_order", args: { order_id: 123 } },
      output: { status: "shipped", eta: "tomorrow" },
      latencyMs: 1200,
    }),
  );
  trace.add(
    new DecisionStep({
      stepId: "s3",
      kind: StepKind.LLM_CALL,
      agentName: "support_agent",
      turn: 2,
      parentId: "s2",
      output: "No, your order ships tomorrow as planned.",
      promptTokens: 210,
      completionTokens: 30,
      totalTokens: 240,
      latencyMs: 1000,
    }),
  );
  trace.finalResponse = "No, your order ships tomorrow as planned.";
  return trace;
}

describe("TestDecisionStep", () => {
  it("test_roundtrips_exactly", () => {
    const step = new DecisionStep({
      stepId: "s2",
      kind: StepKind.TOOL_CALL,
      agentName: "a",
      turn: 1,
      input: { tool: "x" },
      decision: { call: "x" },
      output: { ok: true },
      totalTokens: 5,
      spanId: "span-123",
    });
    const restored = DecisionStep.fromDict(step.toDict());
    expect(restored).toEqual(step);
  });

  it("test_to_dict_is_json_serializable", () => {
    const step = new DecisionStep({ stepId: "s1", kind: StepKind.LLM_CALL, agentName: "a" });
    // Must not raise — kind/datetime are encoded as primitives.
    pyJsonDumps(step.toDict());
  });

  it("test_kind_serialized_as_value", () => {
    const step = new DecisionStep({ stepId: "s1", kind: StepKind.HANDOFF, agentName: "a" });
    expect(step.toDict().kind).toBe("handoff");
  });
});

describe("TestDecisionTrace", () => {
  it("test_roundtrips_exactly", () => {
    const trace = sampleTrace();
    const restored = DecisionTrace.fromDict(JSON.parse(pyJsonDumps(trace.toDict())));
    expect(restored.runId).toBe(trace.runId);
    expect(restored.rootAgent).toBe(trace.rootAgent);
    expect(restored.steps.map((s) => s.stepId)).toEqual(trace.steps.map((s) => s.stepId));
    expect(restored.steps.map((s) => s.kind)).toEqual(trace.steps.map((s) => s.kind));
  });

  it("test_schema_version_present", () => {
    expect(sampleTrace().toDict().schema_version).toBe(SCHEMA_VERSION);
  });

  it("test_tree_parent_ids_resolve", () => {
    const trace = sampleTrace();
    const ids = new Set(trace.steps.map((s) => s.stepId));
    for (const step of trace.steps) {
      if (step.parentId !== null) {
        expect(ids.has(step.parentId), `dangling parent_id on ${step.stepId}`).toBe(true);
      }
    }
  });

  it("test_metrics_aggregate", () => {
    const m = sampleTrace().metrics();
    expect(m.step_count).toBe(3);
    expect(m.turn_count).toBe(2);
    expect(m.total_tokens).toBe(240);
    expect(m.total_latency_ms).toBe(2200);
    expect(m.error_count).toBe(0);
    expect(m.agents).toEqual(["support_agent"]);
  });

  it("test_error_count", () => {
    const trace = sampleTrace();
    trace.add(
      new DecisionStep({
        stepId: "s4",
        kind: StepKind.TOOL_CALL,
        agentName: "support_agent",
        status: "error",
        error: "boom",
      }),
    );
    expect(trace.metrics().error_count).toBe(1);
  });
});

describe("TestTraceDetail", () => {
  it("test_full_is_default", () => {
    const trace = sampleTrace();
    expect(trace.toDict()).toEqual(trace.toDict(TraceDetail.FULL));
  });
});
