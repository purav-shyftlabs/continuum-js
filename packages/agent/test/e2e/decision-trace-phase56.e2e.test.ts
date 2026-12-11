// Ported from tests/e2e/test_decision_trace_phase56.py @ continuum 2.1.0 (fa2f7de)
//
// Record -> persist -> fork -> resume with a real LLM and Redis for one linear orchestrator
// (LoopAgent) and one concurrent orchestrator (ParallelAgent, ordered capture).
import { getTraceStore, StepKind } from "@shyftlabs/continuum-trace";
import { describe, expect, it } from "vitest";
import {
  AgentRunner,
  BaseAgent,
  createRunContext,
  LoopAgent,
  MergeStrategy,
  ParallelAgent,
  ParallelConfig,
  TerminationConfig,
  TerminationType,
} from "../../src/index.js";
import { live, noMemory, noSession, traceCheckpointEnabled } from "./live.js";

type Dict = Record<string, unknown>;
const stage = (d: unknown) => (d as Dict).stage;

describe("TestPhase56ForkE2E", () => {
  it(
    "test_loop_fork_resumes_from_iteration",
    live(async () => {
      traceCheckpointEnabled();
      const refiner = new BaseAgent({
        name: "refiner",
        instructions: "Rewrite the given line to be slightly shorter. Output only the line.",
        memoryConfig: noMemory(),
        config: noSession(),
      });
      // Exactly 2 iterations: the pattern never matches, so max_iterations ends the loop.
      const loop = new LoopAgent({
        name: "refiner-loop",
        agent: refiner,
        termination: new TerminationConfig({
          type: TerminationType.OUTPUT_MATCH,
          pattern: "ZZZ_NEVER",
          maxIterations: 2,
        }),
      });
      const runner = new AgentRunner();
      runner.registerAgent(loop);
      await loop.execute(
        "The quick brown fox jumps over the lazy dog.",
        runner,
        createRunContext({ runId: "e2e-loop-fork" }),
      );

      const store = getTraceStore();
      const parent = await store.get("e2e-loop-fork");
      expect(parent).not.toBeNull();
      if (!parent) return;
      expect(parent.rootAgent).toBe("refiner-loop");
      const markers = parent.steps.filter((s) => s.kind === StepKind.WORKFLOW_STEP);
      expect(markers.map((m) => stage(m.decision))).toEqual([0, 1]);

      const after = parent.steps.indexOf(markers[1] as (typeof markers)[number]);
      const stage1Step = parent.steps.find(
        (s, i) => s.kind !== StepKind.WORKFLOW_STEP && s.messagesSnapshot?.length && i > after,
      );
      if (!stage1Step) throw new Error("no checkpointed step after the stage-1 marker");
      const forked = await runner.fork("e2e-loop-fork", stage1Step.stepId, {
        agent: loop,
        override: { replace_last_user: "A very very very long sentence to compress now." },
        label: "resume at iteration 2",
      });
      const child = await store.get(forked.runId);
      expect(child).not.toBeNull();
      if (!child) return;
      expect(child.parentRunId).toBe("e2e-loop-fork");
      expect(child.forkedFromStep).toBe(stage1Step.stepId);
      const childMarkers = child.steps.filter((s) => s.kind === StepKind.WORKFLOW_STEP);
      expect(childMarkers.length).toBeGreaterThan(0);
      expect(stage(childMarkers[0]?.decision)).toBe(1);
      expect(child.finalResponse).toBeTruthy();

      await store.delete("e2e-loop-fork");
      await store.delete(forked.runId);
    }),
  );

  it(
    "test_parallel_ordered_capture_and_branch_fork",
    live(async () => {
      traceCheckpointEnabled();
      const haiku = new BaseAgent({
        name: "haiku-writer",
        instructions: "Write a one-line haiku about the topic.",
        memoryConfig: noMemory(),
        config: noSession(),
      });
      const fact = new BaseAgent({
        name: "fact-writer",
        instructions: "State one terse fact about the topic.",
        memoryConfig: noMemory(),
        config: noSession(),
      });
      const parallel = new ParallelAgent({
        name: "parallel-writers",
        agents: [haiku, fact],
        parallelConfig: new ParallelConfig({ mergeStrategy: MergeStrategy.CONCATENATE }),
      });
      const runner = new AgentRunner();
      runner.registerAgent(parallel);
      await parallel.execute("the ocean", runner, createRunContext({ runId: "e2e-parallel-fork" }));

      const store = getTraceStore();
      const parent = await store.get("e2e-parallel-fork");
      expect(parent).not.toBeNull();
      if (!parent) return;
      expect(parent.rootAgent).toBe("parallel-writers");
      const markers = parent.steps.filter((s) => s.kind === StepKind.WORKFLOW_STEP);
      expect(markers.map((m) => stage(m.decision))).toEqual([0, 1, 2]);
      expect((markers[2]?.decision as Dict | undefined)?.label).toBe("merge");
      const parentAgents = new Set(parent.steps.map((s) => s.agentName));
      expect(parentAgents).toContain("haiku-writer");
      expect(parentAgents).toContain("fact-writer");

      const branch0 = parent.steps.find(
        (s) => s.agentName === "haiku-writer" && s.messagesSnapshot?.length,
      );
      if (!branch0) throw new Error("no checkpointed haiku-writer step");
      const forked = await runner.fork("e2e-parallel-fork", branch0.stepId, {
        agent: parallel,
        override: { replace_last_user: "the desert" },
        label: "re-run haiku branch on the desert",
      });
      const child = await store.get(forked.runId);
      expect(child).not.toBeNull();
      if (!child) return;
      expect(child.parentRunId).toBe("e2e-parallel-fork");
      const childAgents = new Set(child.steps.map((s) => s.agentName));
      expect(childAgents).toContain("haiku-writer");
      expect(childAgents).not.toContain("fact-writer");
      expect(child.finalResponse).toBeTruthy();

      await store.delete("e2e-parallel-fork");
      await store.delete(forked.runId);
    }),
  );
});
