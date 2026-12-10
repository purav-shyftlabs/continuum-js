// Ported from tests/unit/agent/test_workflow_memory_agent.py @ continuum 2.1.0 (fa2f7de)
// ParallelAgent and ScatterAgent pass `memoryAgent` (not a hardcoded null) to runner.saveTurn, and
// their factories wire it through. CONCATENATE avoids an LLM merge; explicit slices skip the split.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MergeStrategy, ParallelConfig } from "../../../src/index.js";
import {
  createParallelAgent,
  createScatterAgent,
  ParallelAgent,
  ScatterAgent,
  ScatterConfig,
} from "../../../src/workflow/index.js";
import { agent, agentName, context, FakeWorkflowRunner, runs, text } from "./fake-runner.js";

const concat = () => new ParallelConfig({ mergeStrategy: MergeStrategy.CONCATENATE });
const scatterConcat = () => new ScatterConfig({ mergeStrategy: MergeStrategy.CONCATENATE });

describe("TestParallelMemoryAgent", () => {
  it("test_save_turn_agent_is_none_by_default", async () => {
    await fc.assert(
      fc.asyncProperty(text, async (input) => {
        const pa = new ParallelAgent({
          name: "par",
          agents: [agent("a")],
          parallelConfig: concat(),
        });
        const runner = new FakeWorkflowRunner();
        await pa.execute(input, runner, context("sess-1"));
        expect(runner.turns).toHaveLength(1);
        expect(runner.turns[0]?.agent).toBeNull();
      }),
      runs,
    );
  });

  it("test_save_turn_uses_memory_agent_when_set", async () => {
    await fc.assert(
      fc.asyncProperty(agentName, async (memName) => {
        const mem = agent(memName);
        const pa = new ParallelAgent({
          name: "par",
          agents: [agent("a")],
          parallelConfig: concat(),
          memoryAgent: mem,
        });
        const runner = new FakeWorkflowRunner();
        await pa.execute("input", runner, context("sess-1"));
        expect(runner.turns[0]?.agent).toBe(mem);
      }),
      runs,
    );
  });

  it("test_create_parallel_agent_passes_memory_agent", () => {
    const mem = agent("mem");
    const pa = createParallelAgent("par", [agent("a")], {
      mergeStrategy: MergeStrategy.CONCATENATE,
      memoryAgent: mem,
    });
    expect(pa.memoryAgent).toBe(mem);
  });
});

describe("TestScatterMemoryAgent", () => {
  it("test_save_turn_agent_is_none_by_default", async () => {
    await fc.assert(
      fc.asyncProperty(text, async (input) => {
        const sc = new ScatterAgent({
          name: "scat",
          agents: [agent("a")],
          inputSlices: ["slice-a"],
          scatterConfig: scatterConcat(),
        });
        const runner = new FakeWorkflowRunner();
        await sc.execute(input, runner, context("sess-1"));
        expect(runner.turns).toHaveLength(1);
        expect(runner.turns[0]?.agent).toBeNull();
      }),
      runs,
    );
  });

  it("test_save_turn_uses_memory_agent_when_set", async () => {
    const mem = agent("mem");
    const sc = new ScatterAgent({
      name: "scat",
      agents: [agent("a")],
      inputSlices: ["slice-a"],
      scatterConfig: scatterConcat(),
      memoryAgent: mem,
    });
    const runner = new FakeWorkflowRunner();
    await sc.execute("input", runner, context("sess-1"));
    expect(runner.turns[0]?.agent).toBe(mem);
  });

  it("test_create_scatter_agent_passes_memory_agent", () => {
    const mem = agent("mem");
    const sc = createScatterAgent("scat", [agent("a")], {
      mergeStrategy: MergeStrategy.CONCATENATE,
      memoryAgent: mem,
    });
    expect(sc.memoryAgent).toBe(mem);
  });
});
