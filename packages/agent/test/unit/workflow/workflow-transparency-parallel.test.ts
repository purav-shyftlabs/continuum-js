// Ported from tests/unit/test_workflow_transparency.py @ continuum 2.1.0 (fa2f7de)
// ParallelAgent: every branch runs with context.suppressSessionLog (on its branch copy) and the
// sub-agents' own config is untouched; saveTurn runs once with the user's query. Agent names and
// queries are generated.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AgentConfig, BaseAgent, createRunContext } from "../../../src/index.js";
import { ParallelAgent, type WorkflowLlmClient } from "../../../src/workflow/index.js";
import { agentName, FakeWorkflowRunner, text } from "./fake-runner.js";

const makeAgent = (name: string) =>
  new BaseAgent({ name, instructions: "test", config: new AgentConfig({ logToSession: true }) });
// The default LLM_SUMMARIZE merge with an LLM that fails, as the keyless Python container does:
// the merge falls back to concatenation.
const llm = {
  chat: async () => {
    throw new Error("no LLM");
  },
} as unknown as WorkflowLlmClient;
const names = fc.uniqueArray(agentName, { minLength: 1, maxLength: 5 });

describe("TestParallelTransparency", () => {
  it("test_session_logging_suppressed_during_execution", async () => {
    await fc.assert(
      fc.asyncProperty(names, async (ns) => {
        const agents = ns.map(makeAgent);
        const runner = new FakeWorkflowRunner({ reply: (a) => `output-${a.name}` });
        const ctx = createRunContext({ sessionId: "sess-1" });
        await new ParallelAgent({ name: "par", agents }).execute("input", runner, ctx, llm);
        expect(runner.runs.map((r) => r.suppressSessionLog)).toEqual(ns.map(() => true));
        // Branches receive branch copies, never the parent context itself.
        for (const r of runner.runs) expect(r.context).not.toBe(ctx);
        for (const a of agents) expect(a.config.logToSession).toBe(true);
      }),
      { numRuns: 10 },
    );
  });

  it("test_log_to_session_restored_after_execution", async () => {
    await fc.assert(
      fc.asyncProperty(names, async (ns) => {
        const agents = ns.map(makeAgent);
        await new ParallelAgent({ name: "par", agents }).execute(
          "input",
          new FakeWorkflowRunner(),
          createRunContext({ sessionId: "sess-1" }),
          llm,
        );
        for (const a of agents) expect(a.config.logToSession).toBe(true);
      }),
      { numRuns: 10 },
    );
  });

  it("test_save_turn_called_once", async () => {
    await fc.assert(
      fc.asyncProperty(names, text, async (ns, query) => {
        const runner = new FakeWorkflowRunner({ reply: () => "parallel output" });
        await new ParallelAgent({ name: "par", agents: ns.map(makeAgent) }).execute(
          query,
          runner,
          createRunContext({ sessionId: "sess-1" }),
          llm,
        );
        expect(runner.turns).toHaveLength(1);
        expect(runner.turns[0]?.userMessage).toBe(query);
      }),
      { numRuns: 10 },
    );
  });
});
