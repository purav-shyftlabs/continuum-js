// Ported from tests/unit/agent/test_workflow_memory_agent.py @ continuum 2.1.0 (fa2f7de)
// SupervisedSequentialAgent, LoopAgent and ReflectionAgent pass their memoryAgent (not a hardcoded
// null) to runner.saveTurn, and each factory wires it through. Inputs are generated.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  AgentResponse,
  ReflectionConfig,
  TerminationConfig,
  TerminationType,
  TokenUsage,
} from "../../../src/index.js";
import {
  createLoopAgent,
  createReflectionAgent,
  createSupervisedAgent,
  LoopAgent,
  ReflectionAgent,
  SupervisedSequentialAgent,
} from "../../../src/workflow/index.js";
import { FakeWorkflowRunner, text } from "./fake-runner.js";
import { ctx, llm, worker } from "./iterative-fakes.js";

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

/** Runs `make(mem)` on generated input and returns the agent passed to saveTurn. */
async function savedAgents(
  make: (
    mem: ReturnType<typeof worker> | null,
  ) => LoopAgent | ReflectionAgent | SupervisedSequentialAgent,
  withMem: boolean,
) {
  await fc.assert(
    fc.asyncProperty(text, async (input) => {
      const mem = withMem ? worker("mem") : null;
      const runner = okRunner();
      await make(mem).execute(input, runner, ctx("sess-1"), llm());
      expect(runner.turns).toHaveLength(1);
      expect(runner.turns[0]?.agent).toBe(mem);
    }),
    runs,
  );
}

const supervised = (mem: ReturnType<typeof worker> | null) => {
  const sup = new SupervisedSequentialAgent({
    name: "sup",
    agents: [worker("a")],
    memoryAgent: mem,
  });
  vi.spyOn(sup, "scoreOutput").mockResolvedValue([1.0, "perfect", new TokenUsage()]);
  vi.spyOn(sup, "getLlm").mockReturnValue(llm());
  return sup;
};

// OUTPUT_MATCH termination avoids the LLM termination check.
const loop = (mem: ReturnType<typeof worker> | null) =>
  new LoopAgent({
    name: "loop",
    agent: worker("a"),
    termination: new TerminationConfig({
      type: TerminationType.OUTPUT_MATCH,
      pattern: "ok",
      maxIterations: 1,
    }),
    memoryAgent: mem,
  });

// maxReflections 0 skips the critique call.
const reflection = (mem: ReturnType<typeof worker> | null) =>
  new ReflectionAgent({
    name: "ref",
    agent: worker("a"),
    reflectionConfig: new ReflectionConfig({ maxReflections: 0 }),
    memoryAgent: mem,
  });

describe("TestSupervisedMemoryAgent", () => {
  it("test_save_turn_agent_is_none_by_default", () => savedAgents(supervised, false));
  it("test_save_turn_uses_memory_agent_when_set", () => savedAgents(supervised, true));
  it("test_create_supervised_agent_passes_memory_agent", () => {
    const mem = worker("mem");
    expect(createSupervisedAgent("sup", [worker("a")], { memoryAgent: mem }).memoryAgent).toBe(mem);
  });
});

describe("TestLoopMemoryAgent", () => {
  it("test_save_turn_agent_is_none_by_default", () => savedAgents(loop, false));
  it("test_save_turn_uses_memory_agent_when_set", () => savedAgents(loop, true));
  it("test_create_loop_agent_passes_memory_agent", () => {
    const mem = worker("mem");
    expect(createLoopAgent("loop", worker("a"), { memoryAgent: mem }).memoryAgent).toBe(mem);
  });
});

describe("TestReflectionMemoryAgent", () => {
  it("test_save_turn_agent_is_none_by_default", () => savedAgents(reflection, false));
  it("test_save_turn_uses_memory_agent_when_set", () => savedAgents(reflection, true));
  it("test_create_reflection_agent_passes_memory_agent", () => {
    const mem = worker("mem");
    expect(createReflectionAgent("ref", worker("a"), { memoryAgent: mem }).memoryAgent).toBe(mem);
  });
});
