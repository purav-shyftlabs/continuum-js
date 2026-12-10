// Ported from tests/unit/agent/test_workflow_memory_agent.py @ continuum 2.1.0 (fa2f7de)
// DebateAgent and PlannerAgent pass their memoryAgent (not a hardcoded null) to runner.saveTurn,
// createPlannerAgent wires it through, and createDebateAgent leaves it null (the code, not the
// docstring). Inputs are generated.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { AgentResponse, TokenUsage } from "../../../src/index.js";
import {
  createDebateAgent,
  createPlannerAgent,
  DebateAgent,
  PlannerAgent,
} from "../../../src/workflow/index.js";
import { FakeWorkflowRunner, text } from "./fake-runner.js";
import { ctx, llm, setContainerLlm, useWorkflowContainer, worker } from "./iterative-fakes.js";

useWorkflowContainer();
const runs = { numRuns: 10 };
const okRunner = () =>
  new FakeWorkflowRunner({
    reply: () =>
      new AgentResponse({
        content: "ok",
        turnCount: 1,
        usage: new TokenUsage({ promptTokens: 3, completionTokens: 2, totalTokens: 5 }),
      }),
  });

/** Runs `make(mem)` on generated input and checks the agent passed to saveTurn. */
async function savesWith(
  make: (mem: ReturnType<typeof worker> | null) => DebateAgent | PlannerAgent,
  withMem: boolean,
) {
  await fc.assert(
    fc.asyncProperty(text, async (input) => {
      const mem = withMem ? worker("mem") : null;
      const runner = okRunner();
      await make(mem).execute(input, runner, ctx("sess-1"));
      expect(runner.turns).toHaveLength(1);
      expect(runner.turns[0]?.agent).toBe(mem);
    }),
    runs,
  );
}

const debate = (mem: ReturnType<typeof worker> | null) =>
  new DebateAgent({
    name: "debate",
    proAgent: worker("pro"),
    conAgent: worker("con"),
    judgeAgent: worker("judge"),
    memoryAgent: mem,
  });

/** A planner whose plan generation is patched to one step (no LLM call). */
const planner = (mem: ReturnType<typeof worker> | null) => {
  setContainerLlm(llm("unused"));
  const sub = worker("sub");
  const p = new PlannerAgent({ name: "plan", agent: sub, memoryAgent: mem });
  vi.spyOn(p, "generatePlan").mockResolvedValue([
    [{ step_id: "1", instruction: "do it", agent_name: sub.name }],
    new TokenUsage(),
  ]);
  return p;
};

describe("TestPlannerMemoryAgent", () => {
  it("test_save_turn_agent_is_none_by_default", async () => {
    await savesWith(planner, false);
  });

  it("test_save_turn_uses_memory_agent_when_set", async () => {
    await savesWith(planner, true);
  });

  it("test_create_planner_agent_passes_memory_agent", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z]{1,8}$/), (name) => {
        const mem = worker(name);
        expect(
          createPlannerAgent("plan", { agent: worker("sub"), memoryAgent: mem }).memoryAgent,
        ).toBe(mem);
      }),
      runs,
    );
  });
});

describe("TestDebateMemoryAgent", () => {
  it("test_save_turn_agent_is_none_by_default", async () => {
    await savesWith(debate, false);
  });

  it("test_save_turn_uses_memory_agent_when_set", async () => {
    await savesWith(debate, true);
  });

  it("test_create_debate_agent_memory_agent_defaults_to_judge", () => {
    fc.assert(
      fc.property(text, text, (pro, con) => {
        expect(
          createDebateAgent("debate", { proStance: pro, conStance: con }).memoryAgent,
        ).toBeNull();
      }),
      runs,
    );
  });
});
