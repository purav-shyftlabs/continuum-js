// Ported from tests/e2e/test_decision_trace_multi_agent.py @ continuum 2.1.0 (fa2f7de)
//
// Multi-agent decision trace with a real LLM and Redis: a handoff run records one trace spanning
// every agent, and forking a handed-off (non-root) agent's step resumes that agent only.
// Terminal handoffs (return_to_parent=False) only, matching current fork support.
import { getTraceStore } from "@shyftlabs/continuum-trace";
import { describe, expect, it } from "vitest";
import { AgentRunner, BaseAgent, createRunContext, Handoff } from "../../src/index.js";
import { live, noMemory, noSession, traceCheckpointEnabled } from "./live.js";

function buildRunner(): { runner: AgentRunner; triage: BaseAgent } {
  const specialist = new BaseAgent({
    name: "specialist",
    instructions: "You are a haiku specialist. Reply with a short haiku about the topic.",
    memoryConfig: noMemory(),
    config: noSession(),
  });
  const triage = new BaseAgent({
    name: "triage",
    instructions:
      "You route requests. Immediately hand off to 'specialist' for every request. Do not answer yourself.",
    handoffs: [
      new Handoff({
        targetAgent: "specialist",
        description: "Hand off all requests to the specialist.",
        returnToParent: false,
      }),
    ],
    memoryConfig: noMemory(),
    config: noSession(),
  });
  const runner = new AgentRunner();
  runner.registerAgent(triage);
  runner.registerAgent(specialist);
  return { runner, triage };
}

describe("TestMultiAgentTraceE2E", () => {
  it(
    "test_handoff_capture_and_non_root_fork",
    live(async () => {
      traceCheckpointEnabled();
      const { runner, triage } = buildRunner();
      const store = getTraceStore();

      await runner.run(triage, "Write about the ocean.", {
        context: createRunContext({ runId: "e2e-multi-parent" }),
      });
      const parent = await store.get("e2e-multi-parent");
      expect(parent).not.toBeNull();
      if (!parent) return;
      const agents = new Set(parent.steps.map((s) => s.agentName));
      expect(agents).toContain("triage");
      expect(agents).toContain("specialist");

      const specSteps = parent.steps.filter((s) => s.agentName === "specialist");
      expect(specSteps.length).toBeGreaterThan(0);
      const first = specSteps[0];
      if (!first) return;
      expect(first.agentStack.at(-1)).toBe("specialist");
      expect(first.agentStack).toContain("triage");

      const forked = await runner.fork("e2e-multi-parent", first.stepId, {
        override: { system: "Reply with exactly one word: OVERRIDDEN." },
        label: "non-root fork",
      });
      const child = await store.get(forked.runId);
      expect(child).not.toBeNull();
      if (!child) return;
      expect(new Set(child.steps.map((s) => s.agentName))).toEqual(new Set(["specialist"]));
      expect(child.parentRunId).toBe("e2e-multi-parent");
      expect(child.forkedFromStep).toBe(first.stepId);

      await store.delete("e2e-multi-parent");
      await store.delete(forked.runId);
    }),
  );
});
