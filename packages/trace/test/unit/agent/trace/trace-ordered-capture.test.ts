// Ported from tests/unit/agent/trace/test_trace_ordered_capture.py @ continuum 2.1.0 (fa2f7de)
/**
 * Phase 6 — ordered capture: TraceRecorder.absorb merges concurrent branches into one deterministic,
 * contiguous, re-numbered, segmentable trace.
 */
import { describe, expect, it } from "vitest";
import { StepKind, TraceRecorder } from "../../../../src/index.js";

function branch(root: string, agent: string, n: number): TraceRecorder {
  const rec = new TraceRecorder(`${root}:b`, root, "", { checkpoint: false });
  const parent = rec.recordLlmCall(agent, 1, { output: `${agent} llm`, agentStack: [agent] });
  rec.recordToolCall(agent, 1, "t", { q: 1 }, `${agent} tool out`, {
    parentId: parent,
    agentStack: [agent],
  });
  expect(rec.trace.steps.length).toBe(n);
  return rec;
}

describe("test_trace_ordered_capture", () => {
  it("test_absorb_orders_and_renumbers_branches", () => {
    const main = new TraceRecorder("par", "parallel", "", { checkpoint: false });
    const b0 = branch("parallel", "web", 2);
    const b1 = branch("parallel", "db", 2);

    // Branches finished in arbitrary real order; absorb in deterministic branch order.
    main.absorb(b1.trace.steps, { stage: 1, label: "db", orchestratorName: "parallel" }); // out of order on purpose
    main.absorb(b0.trace.steps, { stage: 0, label: "web", orchestratorName: "parallel" });

    const steps = main.trace.steps;
    // 2 markers + 2 + 2 branch steps
    expect(steps.filter((s) => s.kind === StepKind.WORKFLOW_STEP).length).toBe(2);
    // All step ids are unique after renumbering.
    const ids = steps.map((s) => s.stepId);
    expect(new Set(ids).size).toBe(ids.length);
    // Orchestrator prepended to every absorbed branch step's stack.
    for (const s of steps) {
      if (s.kind !== StepKind.WORKFLOW_STEP) expect(s.agentStack[0]).toBe("parallel");
    }
    // parent_id remap stayed internally consistent (the tool step points at the llm step's NEW id,
    // which exists in the merged trace).
    for (const ts of steps.filter((s) => s.kind === StepKind.TOOL_CALL)) {
      expect(ids).toContain(ts.parentId);
    }

    // Segmentation recovers the branches by stage index. segment_by_markers is 02-WP4
    // (packages/agent workflow/forkable.ts); until then read the markers' stages directly.
    const stageOf = new Map<string, number>();
    let cur = -1;
    const stageFirst = new Map<number, string>();
    for (const s of steps) {
      if (s.kind === StepKind.WORKFLOW_STEP) cur = (s.decision as { stage: number }).stage;
      else {
        stageOf.set(s.stepId, cur);
        if (!stageFirst.has(cur)) stageFirst.set(cur, s.stepId);
      }
    }
    expect(new Set(stageOf.values())).toEqual(new Set([0, 1]));
    expect(new Set(stageFirst.keys())).toEqual(new Set([0, 1]));
  });
});
