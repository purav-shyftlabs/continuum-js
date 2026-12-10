// Ported from tests/unit/test_decision_trace_data_label_gate.py @ continuum 2.1.0 (fa2f7de)
/**
 * The decision trace is a persistence sink like Langfuse telemetry, so it must honor the same
 * `telemetry` data-label policy: when a run's labels deny telemetry, the persisted trace is
 * content-redacted while the auditable skeleton (steps, decisions, tokens, timings, labels) is kept.
 * TestPersistGate (the run finalizer's gate) lands with 01-WP4.
 */
import { describe, expect, it } from "vitest";
import { DecisionStep, DecisionTrace, StepKind } from "../../src/index.js";

/**
 * A PHI-bearing trace: user query, final answer, an LLM turn, two tool calls (one a denied exfil
 * tool), a reasoning step — content in every content field.
 */
function sampleTrace(): DecisionTrace {
  const trace = new DecisionTrace({
    runId: "run-1",
    rootAgent: "clinic_agent",
    userQuery: "Summarize patient P-123 and email it to Dr. Smith",
    finalResponse: "Jane Doe, DOB 1984-02-11, A1c 8.2 …",
  });
  trace.add(
    new DecisionStep({
      stepId: "s1",
      kind: StepKind.LLM_CALL,
      agentName: "clinic_agent",
      turn: 1,
      output: "I'll look up P-123 then email it.",
      decision: "tool_call",
      promptTokens: 800,
      completionTokens: 120,
      totalTokens: 920,
      latencyMs: 900,
      messagesSnapshot: [{ role: "user", content: "Summarize P-123 …" }],
      dataLabels: ["phi"],
      spanId: "sp-1",
    }),
  );
  trace.add(
    new DecisionStep({
      stepId: "s2",
      kind: StepKind.TOOL_CALL,
      agentName: "clinic_agent",
      turn: 1,
      parentId: "s1",
      input: { tool: "lookup_patient", args: { patient_id: "P-123" } },
      decision: "call lookup_patient",
      output: "Jane Doe, DOB 1984-02-11, dx: type-2 diabetes, A1c 8.2",
      latencyMs: 42,
      spanId: "sp-2",
      dataLabels: ["phi"],
    }),
  );
  trace.add(
    new DecisionStep({
      stepId: "s3",
      kind: StepKind.REASONING,
      agentName: "clinic_agent",
      turn: 1,
      parentId: "s1",
      decision: "think",
      rationale: "The patient's A1c is high; I should flag it.",
      dataLabels: ["phi"],
    }),
  );
  return trace;
}

describe("TestRedactedCopy", () => {
  it("test_content_fields_blanked_skeleton_kept", () => {
    const red = sampleTrace().redactedCopy("phi-redact-telemetry");

    // trace-level content blanked, with the policy name in the marker
    expect(red.userQuery).toContain("phi-redact-telemetry");
    expect(red.userQuery).toContain("redacted");
    expect(red.finalResponse).toContain("redacted");

    const [s1, s2, s3] = red.steps as [DecisionStep, DecisionStep, DecisionStep];
    // content fields blanked
    expect(s1.output).toContain("redacted");
    expect(s1.messagesSnapshot).toBeNull(); // snapshot dropped → not forkable
    expect(s2.input).toContain("redacted");
    expect(s2.output).toContain("redacted");
    expect(s3.rationale).toContain("redacted");

    // skeleton preserved
    expect(s1.decision).toBe("tool_call");
    expect(s2.decision).toBe("call lookup_patient"); // tool NAME survives via decision
    expect(s3.decision).toBe("think");
    expect(s1.promptTokens).toBe(800);
    expect(s1.totalTokens).toBe(920);
    expect(s2.latencyMs).toBe(42);
    expect(s2.spanId).toBe("sp-2");
    expect(s2.parentId).toBe("s1");
    expect(s1.dataLabels).toEqual(["phi"]); // proves the run was governed
  });

  it("test_does_not_mutate_original", () => {
    const original = sampleTrace();
    original.redactedCopy("p");
    expect(original.userQuery.startsWith("Summarize patient")).toBe(true);
    expect(String(original.steps[1]?.output).startsWith("Jane Doe")).toBe(true);
    expect(original.steps[0]?.messagesSnapshot).not.toBeNull();
  });

  it("test_empty_fields_stay_empty_not_markered", () => {
    // a step with no content should not gain spurious markers
    const s2 = sampleTrace().redactedCopy().steps[1];
    expect(s2?.output).not.toBeNull(); // had content → markered
    // s2 had no rationale → stays None
    expect(s2?.rationale).toBeNull();
  });
});
