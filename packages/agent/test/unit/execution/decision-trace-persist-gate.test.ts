// Ported from tests/unit/test_decision_trace_data_label_gate.py @ continuum 2.1.0 (fa2f7de)
// TestPersistGate: RunFinalizer._gateDecisionTrace redacts the trace's content when the ambient
// run policy denies `telemetry` for the run's labels, and leaves it unchanged otherwise. The query
// and tool output are generated. TestRedactedCopy is ported in @shyftlabs/continuum-trace.
import { AccessPolicy, PolicyStore, useActivePolicy } from "@shyftlabs/continuum-core";
import { DecisionStep, DecisionTrace, StepKind } from "@shyftlabs/continuum-trace";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { RunFinalizer } from "../../../src/execution/run-finalizer.js";
import { runs, words } from "./fakes.js";

function sampleTrace(query: string, output: string): DecisionTrace {
  const trace = new DecisionTrace({
    runId: "run-1",
    rootAgent: "clinic_agent",
    userQuery: query,
    finalResponse: output,
  });
  trace.add(
    new DecisionStep({
      stepId: "s1",
      kind: StepKind.LLM_CALL,
      agentName: "clinic_agent",
      turn: 1,
      output: "I'll look it up.",
      decision: "tool_call",
      dataLabels: ["phi"],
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
      output,
      dataLabels: ["phi"],
    }),
  );
  return trace;
}

function denyTelemetry(): PolicyStore {
  const store = new PolicyStore();
  store.addPolicy(
    new AccessPolicy({
      name: "phi-redact-telemetry",
      subjects: ["phi"],
      resources: ["telemetry"],
      effect: "deny",
    }),
  );
  return store;
}

const gate = (store: PolicyStore, labels: string[], q: string, o: string) =>
  useActivePolicy(store, "clinic_agent", { dataLabels: new Set(labels) }, () =>
    RunFinalizer._gateDecisionTrace(sampleTrace(q, o)),
  );

describe("TestPersistGate", () => {
  it("test_tainted_and_denied_is_redacted", () => {
    fc.assert(
      fc.property(words, words, (q, o) => {
        const gated = gate(denyTelemetry(), ["phi"], q, o);
        expect(gated.userQuery).toContain("redacted");
        expect(String(gated.steps[1]?.output)).toContain("redacted");
        expect(gated.steps[1]?.decision).toBe("call lookup_patient");
      }),
      runs,
    );
  });

  it("test_clean_run_is_unchanged", () => {
    fc.assert(
      fc.property(words, words, (q, o) => {
        const gated = gate(denyTelemetry(), [], q, o);
        expect(gated.userQuery).toBe(q);
        expect(gated.steps[1]?.output).toBe(o);
      }),
      runs,
    );
  });

  it("test_tainted_but_no_policy_is_unchanged", () => {
    fc.assert(
      fc.property(words, words, (q, o) => {
        const gated = gate(new PolicyStore(), ["phi"], q, o);
        expect(gated.userQuery).toBe(q);
        expect(gated.steps[1]?.output).toBe(o);
      }),
      runs,
    );
  });

  it("test_no_ambient_policy_is_unchanged", () => {
    fc.assert(
      fc.property(words, words, (q, o) => {
        expect(RunFinalizer._gateDecisionTrace(sampleTrace(q, o)).userQuery).toBe(q);
      }),
      runs,
    );
  });
});
