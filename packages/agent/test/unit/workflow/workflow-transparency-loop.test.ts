// Ported from tests/unit/test_workflow_transparency.py @ continuum 2.1.0 (fa2f7de)
// LoopAgent: sub-agent session logging is suppressed through context.suppressSessionLog for every
// iteration while the sub-agent's own config stays untouched. Iteration counts are generated.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AgentConfig,
  BaseAgent,
  createRunContext,
  TerminationConfig,
  TerminationType,
} from "../../../src/index.js";
import { LoopAgent } from "../../../src/workflow/index.js";
import { FakeWorkflowRunner } from "./fake-runner.js";

const looper = () =>
  new BaseAgent({
    name: "looper",
    instructions: "test",
    config: new AgentConfig({ logToSession: true }),
  });
const loopOf = (sub: BaseAgent) =>
  new LoopAgent({
    name: "loop-agent",
    agent: sub,
    termination: new TerminationConfig({
      type: TerminationType.OUTPUT_MATCH,
      pattern: "COMPLETE",
      maxIterations: 5,
    }),
  });

describe("TestLoopTransparency", () => {
  it("test_session_logging_suppressed_during_loop", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 5 }), async (doneAt) => {
        const sub = looper();
        const runner = new FakeWorkflowRunner({
          reply: (a, _i, n) => {
            expect(a.config.logToSession).toBe(true);
            return n + 1 >= doneAt ? "COMPLETE: final output" : "still going";
          },
        });
        await loopOf(sub).execute("input", runner, createRunContext({ sessionId: "sess-1" }));
        expect(runner.runs.length).toBeGreaterThanOrEqual(2);
        expect(runner.runs.every((r) => r.suppressSessionLog)).toBe(true);
      }),
      { numRuns: 10 },
    );
  });

  it("test_log_to_session_restored_after_loop", async () => {
    const sub = looper();
    const runner = new FakeWorkflowRunner({ reply: () => "COMPLETE: done" });
    await loopOf(sub).execute("input", runner, createRunContext({ sessionId: "sess-1" }));
    expect(sub.config.logToSession).toBe(true);
  });
});
