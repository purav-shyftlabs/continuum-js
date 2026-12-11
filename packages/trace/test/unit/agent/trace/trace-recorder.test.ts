// Ported from tests/unit/agent/trace/test_trace_recorder.py @ continuum 2.1.0 (fa2f7de)
/** Unit tests for TraceRecorder (Slice 3). Replays a scripted run — no LLM. */
import { describe, expect, it, vi } from "vitest";
import { DecisionTrace, StepKind, TraceRecorder } from "../../../../src/index.js";
import * as spanContext from "../../../../src/span-context.js";

// 06-WP4: mock @shyftlabs/continuum-observability's getCurrentSpanId instead once it exists.
vi.mock("../../../../src/span-context.js", () => ({ getCurrentSpanId: vi.fn(() => null) }));

describe("test_trace_recorder", () => {
  /** Replay the 'Is my order delayed?' decision sequence and assert the trace. */
  it("test_records_scripted_order_query_run", () => {
    const rec = new TraceRecorder("run_a1b2c3", "support_agent", "Is my order delayed?");

    const think = rec.recordReasoning("support_agent", 1, "I'll look up the order first.");
    const tool = rec.recordToolCall(
      "support_agent",
      1,
      "lookup_order",
      { order_id: 123 },
      { status: "shipped", eta: "tomorrow" },
      { parentId: think, latencyMs: 1200 },
    );
    rec.recordLlmCall("support_agent", 2, {
      output: "No, ships tomorrow as planned.",
      parentId: tool,
      totalTokens: 240,
      latencyMs: 1000,
    });

    const trace = rec.buildTrace({ finalResponse: "No, ships tomorrow as planned." });

    expect(trace.steps.map((s) => s.kind)).toEqual([
      StepKind.REASONING,
      StepKind.TOOL_CALL,
      StepKind.LLM_CALL,
    ]);
    // ids auto-increment and nest correctly
    expect(trace.steps.map((s) => s.stepId)).toEqual(["s1", "s2", "s3"]);
    expect(trace.steps[1]?.parentId).toBe("s1");
    expect(trace.steps[2]?.parentId).toBe("s2");
    expect(trace.finalResponse).toBe("No, ships tomorrow as planned.");
    expect(trace.metrics().total_tokens).toBe(240);
  });

  it("test_handoff_appends_to_chain", () => {
    const rec = new TraceRecorder("r", "triage");
    rec.recordHandoff("triage", "billing", 1, "user asked about an invoice");
    const trace = rec.buildTrace();
    expect(trace.handoffChain).toEqual(["billing"]);
    expect(trace.steps[0]?.kind).toBe(StepKind.HANDOFF);
    expect(trace.steps[0]?.decision).toEqual({ handoff_to: "billing", return_to_parent: false });
  });

  it("test_span_id_stamped_from_context", () => {
    vi.mocked(spanContext.getCurrentSpanId).mockReturnValue("span-xyz");
    const rec = new TraceRecorder("r", "a");
    rec.recordLlmCall("a", 1, { output: "hi" });
    expect(rec.trace.steps[0]?.spanId).toBe("span-xyz");
  });

  it("test_error_step_recorded", () => {
    const rec = new TraceRecorder("r", "a");
    rec.recordToolCall("a", 1, "bad_tool", {}, null, { status: "error", error: "boom" });
    const trace = rec.buildTrace({ status: "error" });
    expect(trace.status).toBe("error");
    expect(trace.metrics().error_count).toBe(1);
  });

  it("test_last_step_id_helper", () => {
    const rec = new TraceRecorder("r", "a");
    expect(rec.lastStepId()).toBeNull();
    const sid = rec.recordLlmCall("a", 1);
    expect(rec.lastStepId()).toBe(sid);
  });

  /**
   * MEMORY_WRITE / GUARDRAIL / WORKFLOW_STEP kinds exist and their recorder helpers produce steps of
   * the right kind that round-trip.
   */
  it("test_new_step_kinds_and_recorders", () => {
    const rec = new TraceRecorder("run_k", "wf");

    const mw = rec.recordMemoryWrite("agent-a", ["user likes dark mode"]);
    const gr = rec.recordGuardrail("agent-a", "pii_scanner", { blocked: false, modified: true });
    const ws = rec.recordWorkflowStep("pipeline", { stage: 2, label: "assessor" });

    const byId = new Map(rec.trace.steps.map((s) => [s.stepId, s]));
    expect(byId.get(mw)?.kind).toBe(StepKind.MEMORY_WRITE);
    expect(byId.get(gr)?.kind).toBe(StepKind.GUARDRAIL);
    expect(byId.get(gr)?.decision).toMatchObject({ modified: true });
    expect(byId.get(ws)?.kind).toBe(StepKind.WORKFLOW_STEP);
    expect(byId.get(ws)?.decision).toEqual({ stage: 2, label: "assessor" });

    // round-trip through dict (persistence) preserves the new kinds
    const restored = DecisionTrace.fromDict(rec.trace.toDict());
    const kinds = new Map(restored.steps.map((s) => [s.stepId, s.kind]));
    expect(kinds.get(mw)).toBe(StepKind.MEMORY_WRITE);
    expect(kinds.get(gr)).toBe(StepKind.GUARDRAIL);
    expect(kinds.get(ws)).toBe(StepKind.WORKFLOW_STEP);
  });
});
