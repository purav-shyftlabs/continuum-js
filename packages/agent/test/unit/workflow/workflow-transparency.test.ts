// Ported from tests/unit/test_workflow_transparency.py @ continuum 2.1.0 (fa2f7de)
// SequentialAgent: sub-agent session logging is suppressed through context.suppressSessionLog (the
// sub-agent's own config is untouched), saveTurn runs once with the final output, and background
// steps (1..N-2) reach context.metadata.pipeline_context from step 3 on, then are removed. The
// Parallel and Loop classes land with 02-WP5/6. Pipelines and outputs are generated.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AgentConfig, BaseAgent, FailStrategy, SequentialConfig } from "../../../src/index.js";
import { SequentialAgent } from "../../../src/workflow/index.js";
import { agentName, context, FakeWorkflowRunner, runs, text } from "./fake-runner.js";

const makeAgent = (name: string) =>
  new BaseAgent({ name, instructions: "test", config: new AgentConfig({ logToSession: true }) });
const names = fc.uniqueArray(agentName, { minLength: 1, maxLength: 5 });

describe("TestSequentialTransparency", () => {
  it("test_session_logging_suppressed_during_execution", async () => {
    await fc.assert(
      fc.asyncProperty(names, text, async (ns, input) => {
        const agents = ns.map(makeAgent);
        const runner = new FakeWorkflowRunner({ reply: (a) => `output-${a.name}` });
        await new SequentialAgent({ name: "seq", agents }).execute(
          input,
          runner,
          context("sess-1"),
        );
        expect(runner.runs.map((r) => r.suppressSessionLog)).toEqual(ns.map(() => true));
        for (const a of agents) expect(a.config.logToSession).toBe(true);
      }),
      runs,
    );
  });

  it("test_log_to_session_restored_after_execution", async () => {
    await fc.assert(
      fc.asyncProperty(names, async (ns) => {
        const agents = ns.map(makeAgent);
        await new SequentialAgent({ name: "seq", agents }).execute(
          "input",
          new FakeWorkflowRunner(),
          context("sess-1"),
        );
        for (const a of agents) expect(a.config.logToSession).toBe(true);
      }),
      runs,
    );
  });

  it("test_log_to_session_restored_even_on_exception", async () => {
    const a = makeAgent("a");
    const pipeline = new SequentialAgent({
      name: "seq",
      agents: [a],
      sequentialConfig: new SequentialConfig({ failStrategy: FailStrategy.FAIL_FAST }),
    });
    const runner = new FakeWorkflowRunner({ reply: () => new Error("step failed") });
    await expect(pipeline.execute("input", runner, context("sess-1"))).rejects.toThrow();
    expect(a.config.logToSession).toBe(true);
  });

  it("test_save_turn_called_once_with_final_output", async () => {
    await fc.assert(
      fc.asyncProperty(names, text, text, async (ns, query, last) => {
        const runner = new FakeWorkflowRunner({
          reply: (_a, _i, n) => (n === ns.length - 1 ? last : `step${n + 1} output`),
        });
        await new SequentialAgent({ name: "seq", agents: ns.map(makeAgent) }).execute(
          query,
          runner,
          context("sess-1"),
        );
        expect(runner.turns).toEqual([
          { sessionId: "sess-1", userMessage: query, assistantMessage: last, agent: null },
        ]);
      }),
      runs,
    );
  });

  it("test_save_turn_not_called_without_session_id", async () => {
    const runner = new FakeWorkflowRunner();
    await new SequentialAgent({ name: "seq", agents: [makeAgent("a")] }).execute(
      "input",
      runner,
      context(),
    );
    expect(runner.turns).toEqual([]);
  });

  it("test_pipeline_context_injected_from_step_3", async () => {
    await fc.assert(
      fc.asyncProperty(fc.uniqueArray(agentName, { minLength: 3, maxLength: 6 }), async (ns) => {
        const runner = new FakeWorkflowRunner({ reply: (a) => `output-${a.name}` });
        await new SequentialAgent({ name: "seq", agents: ns.map(makeAgent) }).execute(
          "original input",
          runner,
          context("sess-1"),
        );
        const seen = runner.runs.map((r) => r.metadata);
        expect(seen).toHaveLength(ns.length);
        expect(seen[0]).not.toHaveProperty("pipeline_context");
        expect(seen[1]).not.toHaveProperty("pipeline_context");
        for (let i = 2; i < ns.length; i++) {
          const [head, ...lines] = String(seen[i]?.pipeline_context).split("\n");
          expect(head).toBe("Prior pipeline steps in this request:");
          // Background steps only: the immediately preceding step is already the input.
          expect(lines).toEqual(ns.slice(0, i - 1).map((n) => `${n}: output-${n}`));
        }
      }),
      runs,
    );
  });

  it("test_pipeline_context_cleaned_from_metadata_after_run", async () => {
    await fc.assert(
      fc.asyncProperty(names, async (ns) => {
        const ctx = context("sess-1");
        await new SequentialAgent({ name: "seq", agents: ns.map(makeAgent) }).execute(
          "input",
          new FakeWorkflowRunner({ reply: () => "done" }),
          ctx,
        );
        expect(ctx.metadata).not.toHaveProperty("pipeline_context");
      }),
      runs,
    );
  });
});
