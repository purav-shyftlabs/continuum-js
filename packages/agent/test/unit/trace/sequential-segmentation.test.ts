// Ported from tests/unit/agent/trace/test_sequential_segmentation.py @ continuum 2.1.0 (fa2f7de)
// SequentialAgent.segmentStages: WORKFLOW_STEP markers keep adjacent stages that reuse an agent
// apart; traces without markers segment by agent-name transitions. Pipelines are generated.
import { TraceRecorder } from "@shyftlabs/continuum-trace";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { SequentialAgent } from "../../../src/workflow/index.js";
import { agent, agentName, runs } from "../workflow/fake-runner.js";

const pipeline = (names: string[]) =>
  new SequentialAgent({ name: "pipe", agents: names.map((n) => agent(n)) });

describe("test_sequential_segmentation", () => {
  it("test_adjacent_same_agent_stages_segment_correctly", () => {
    fc.assert(
      fc.property(fc.array(agentName, { minLength: 1, maxLength: 6 }), (names) => {
        // Repeat a stage's agent so adjacent stages share it (the bug merged them).
        const stages = [...names, names.at(-1) as string];
        const rec = new TraceRecorder("seg", "pipe");
        const firsts: string[] = [];
        stages.forEach((name, i) => {
          rec.recordWorkflowStep("pipe", { stage: i, label: name });
          firsts.push(rec.recordLlmCall(name, 1, { output: `out-${i}`, decision: "final_answer" }));
          rec.recordLlmCall(name, 2, { output: `more-${i}`, decision: "final_answer" });
        });
        const [stepStage, stageFirst] = pipeline(stages).segmentStages(rec.trace);
        firsts.forEach((id, i) => {
          expect(stepStage.get(id)).toBe(i);
          expect(stageFirst.get(i)?.stepId).toBe(id);
        });
      }),
      runs,
    );
  });

  it("test_fallback_segments_by_agent_name_without_markers", () => {
    fc.assert(
      fc.property(fc.uniqueArray(agentName, { minLength: 1, maxLength: 6 }), (names) => {
        const rec = new TraceRecorder("seg2", "pipe");
        const ids = names.map((n) =>
          rec.recordLlmCall(n, 1, { output: n, decision: "final_answer" }),
        );
        const [stepStage] = pipeline(names).segmentStages(rec.trace);
        expect(ids.map((id) => stepStage.get(id))).toEqual(names.map((_, i) => i));
      }),
      runs,
    );
  });
});
