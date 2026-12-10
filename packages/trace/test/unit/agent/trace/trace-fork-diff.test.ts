// Ported from tests/unit/agent/trace/test_trace_fork_diff.py @ continuum 2.1.0 (fa2f7de)
/** Unit tests for the pure fork/diff helpers (Phase 4). */
import { describe, expect, it } from "vitest";
import {
  applyOverride,
  DecisionStep,
  DecisionTrace,
  diffTraces,
  StepKind,
} from "../../../../src/index.js";

type Msg = Record<string, unknown>;

const msgs = (): Msg[] => [
  { role: "system", content: "You are helpful." },
  { role: "user", content: "Is my order delayed?" },
  { role: "assistant", content: "", tool_calls: [{ id: "c1" }] },
  { role: "tool", tool_call_id: "c1", content: '{"status": "shipped"}' },
];

describe("TestApplyOverride", () => {
  it("test_none_returns_copy_unchanged", () => {
    const m = msgs();
    const out = applyOverride(m, null);
    expect(out).toEqual(m);
    expect(out).not.toBe(m); // never mutate the input
  });

  it("test_set_tool_result", () => {
    const out = applyOverride(msgs(), {
      set_tool_result: { tool_call_id: "c1", content: '{"status": "DELAYED"}' },
    });
    const toolMsg = out.find((m) => m.role === "tool");
    expect(toolMsg?.content).toBe('{"status": "DELAYED"}');
  });

  it("test_replace_last_user", () => {
    const out = applyOverride(msgs(), { replace_last_user: "Is order #999 delayed?" });
    const users = out.filter((m) => m.role === "user");
    expect(users.at(-1)?.content).toBe("Is order #999 delayed?");
  });

  it("test_replace_system", () => {
    const out = applyOverride(msgs(), { system: "You are terse." });
    expect(out[0]).toEqual({ role: "system", content: "You are terse." });
  });

  it("test_prepend_system_when_absent", () => {
    const out = applyOverride([{ role: "user", content: "hi" }], { system: "Be nice." });
    expect(out[0]).toEqual({ role: "system", content: "Be nice." });
  });

  it("test_append", () => {
    const out = applyOverride(msgs(), { append: { role: "user", content: "also check carrier" } });
    expect(out.at(-1)).toEqual({ role: "user", content: "also check carrier" });
  });

  it("test_does_not_mutate_input", () => {
    const m = msgs();
    applyOverride(m, {
      replace_last_user: "x",
      set_tool_result: { tool_call_id: "c1", content: "y" },
    });
    expect(m[1]?.content).toBe("Is my order delayed?"); // original intact
    expect(m[3]?.content).toBe('{"status": "shipped"}');
  });
});

function trace(runId: string, final: string, toolOut: string): DecisionTrace {
  const t = new DecisionTrace({ runId, rootAgent: "a", finalResponse: final });
  t.add(
    new DecisionStep({
      stepId: "s1",
      kind: StepKind.LLM_CALL,
      agentName: "a",
      decision: "tool_call",
    }),
  );
  t.add(
    new DecisionStep({
      stepId: "s2",
      kind: StepKind.TOOL_CALL,
      agentName: "a",
      decision: "call lookup_order",
      output: toolOut,
    }),
  );
  t.add(
    new DecisionStep({
      stepId: "s3",
      kind: StepKind.LLM_CALL,
      agentName: "a",
      decision: "final_answer",
      output: final,
    }),
  );
  return t;
}

describe("TestDiffTraces", () => {
  it("test_detects_changed_final_response", () => {
    const a = trace("A", "not delayed", '{"status":"shipped"}');
    const b = trace("B", "delayed 2 days", '{"status":"DELAYED"}');
    const d = diffTraces(a, b);
    expect(d.final_response.changed).toBe(true);
    expect(d.final_response.before).toBe("not delayed");
    expect(d.final_response.after).toBe("delayed 2 days");
  });

  it("test_identical_traces_show_no_changes", () => {
    const d = diffTraces(trace("A", "same", "out"), trace("B", "same", "out"));
    expect(d.final_response.changed).toBe(false);
    expect(d.steps_changed).toBe(0);
  });

  it("test_pinpoints_diverging_step", () => {
    const a = trace("A", "not delayed", '{"status":"shipped"}');
    const b = trace("B", "delayed 2 days", '{"status":"DELAYED"}');
    const d = diffTraces(a, b);
    const changed = new Set(d.step_diffs.map((sd) => sd.index));
    expect(changed.has(1)).toBe(true); // the tool-output step diverged
    expect(changed.has(2)).toBe(true); // and the final answer
    const toolDiff = d.step_diffs.find((sd) => sd.index === 1);
    expect(toolDiff?.kind).toBe("changed");
    if (toolDiff?.kind !== "changed") return;
    expect(toolDiff.before.output).toBe('{"status":"shipped"}');
    expect(toolDiff.after.output).toBe('{"status":"DELAYED"}');
  });

  it("test_added_and_removed_steps", () => {
    const a = trace("A", "x", "o");
    const b = trace("B", "x", "o");
    b.add(new DecisionStep({ stepId: "s4", kind: StepKind.LLM_CALL, agentName: "a" }));
    const d = diffTraces(a, b);
    expect(d.step_diffs.some((sd) => sd.kind === "added" && sd.index === 3)).toBe(true);
  });
});
