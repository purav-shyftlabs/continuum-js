// Ported from tests/unit/agent/test_workflow_memory_agent.py @ continuum 2.1.0 (fa2f7de)
// SequentialAgent passes its memoryAgent (not a hardcoded null) to runner.saveTurn, and the factory
// wires it through. The other orchestrators' classes land with 02-WP5..7. Inputs are generated.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createSequentialAgent, SequentialAgent } from "../../../src/workflow/index.js";
import { agent, agentName, context, FakeWorkflowRunner, runs, text } from "./fake-runner.js";

describe("TestSequentialMemoryAgent", () => {
  it("test_save_turn_agent_is_none_by_default", async () => {
    await fc.assert(
      fc.asyncProperty(agentName, text, async (name, input) => {
        const runner = new FakeWorkflowRunner();
        await new SequentialAgent({ name: "seq", agents: [agent(name)] }).execute(
          input,
          runner,
          context("sess-1"),
        );
        expect(runner.turns).toHaveLength(1);
        expect(runner.turns[0]?.agent).toBeNull();
      }),
      runs,
    );
  });

  it("test_save_turn_uses_memory_agent_when_set", async () => {
    await fc.assert(
      fc.asyncProperty(agentName, text, async (name, input) => {
        const mem = agent("mem");
        const runner = new FakeWorkflowRunner();
        await new SequentialAgent({ name: "seq", agents: [agent(name)], memoryAgent: mem }).execute(
          input,
          runner,
          context("sess-1"),
        );
        expect(runner.turns[0]?.agent).toBe(mem);
      }),
      runs,
    );
  });

  it("test_create_sequential_agent_passes_memory_agent", () => {
    const mem = agent("mem");
    expect(createSequentialAgent("seq", [agent("a")], { memoryAgent: mem }).memoryAgent).toBe(mem);
  });
});
