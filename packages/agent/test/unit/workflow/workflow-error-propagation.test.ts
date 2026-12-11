// Ported from tests/unit/agent/test_workflow_error_propagation.py @ continuum 2.1.0 (fa2f7de)
// Workflow drivers must not launder a returned ERROR (e.g. an open circuit breaker) into SUCCESS:
// it is a failed step, never relabeled SUCCESS and never written to memory. The Supervised, Loop
// Reflection and Planner classes. Error prose is generated.
import { type IContainer, setContainerLocator } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  AgentResponse,
  FailStrategy,
  LoopWorkflowError,
  PlannerWorkflowError,
  PlanningConfig,
  ReflectionConfig,
  ResponseStatus,
  SequentialWorkflowError,
  TerminationConfig,
  TerminationType,
  TokenUsage,
} from "../../../src/index.js";
import {
  LoopAgent,
  PlannerAgent,
  ReflectionAgent,
  SupervisedConfig,
  SupervisedSequentialAgent,
} from "../../../src/workflow/index.js";
import { FakeWorkflowRunner } from "./fake-runner.js";
import { ctx, llm, worker } from "./iterative-fakes.js";

const prose = fc.stringMatching(/^[A-Za-z][A-Za-z .:0-9]{0,40}$/);
const runs = { numRuns: 10 };

/** A real ERROR response, mirroring the runner's breaker path. */
const errorRunner = (content: string) =>
  new FakeWorkflowRunner({
    reply: () =>
      new AgentResponse({
        content,
        agentName: "sub",
        status: ResponseStatus.ERROR,
        error: "Circuit breaker is open. Retry after 22.3s",
        usage: new TokenUsage(),
        turnCount: 0,
        runArtifacts: { retry_after_s: 22.3 },
      }),
  });

describe("TestSupervisedErrorPropagation", () => {
  it("test_returned_error_raises_and_is_not_saved", async () => {
    await fc.assert(
      fc.asyncProperty(prose, async (text) => {
        const sup = new SupervisedSequentialAgent({
          name: "sup",
          agents: [worker("a")],
          supervisedConfig: new SupervisedConfig({
            maxRetries: 0,
            failStrategy: FailStrategy.FAIL_FAST,
          }),
        });
        vi.spyOn(sup, "getLlm").mockReturnValue(llm());
        const score = vi.spyOn(sup, "scoreOutput").mockResolvedValue([1.0, "ok", new TokenUsage()]);
        const runner = errorRunner(text);
        await expect(sup.execute("input", runner, ctx("sess-1"))).rejects.toThrow(
          SequentialWorkflowError,
        );
        // The error prose was never scored as an answer.
        expect(score).not.toHaveBeenCalled();
        expect(runner.turns).toEqual([]);
      }),
      runs,
    );
  });
});

describe("TestLoopErrorPropagation", () => {
  it("test_returned_error_raises_and_is_not_saved", async () => {
    await fc.assert(
      fc.asyncProperty(prose, async (text) => {
        const loop = new LoopAgent({
          name: "loop",
          agent: worker("a"),
          termination: new TerminationConfig({
            type: TerminationType.OUTPUT_MATCH,
            pattern: "ok",
            maxIterations: 3,
          }),
        });
        const runner = errorRunner(text);
        await expect(loop.execute("input", runner, ctx("sess-1"), llm())).rejects.toThrow(
          LoopWorkflowError,
        );
        expect(runner.turns).toEqual([]);
      }),
      runs,
    );
  });
});

describe("TestReflectionErrorPropagation", () => {
  it("test_returned_error_propagates_status_and_is_not_saved", async () => {
    await fc.assert(
      fc.asyncProperty(prose, async (text) => {
        const ref = new ReflectionAgent({
          name: "ref",
          agent: worker("a"),
          reflectionConfig: new ReflectionConfig({ maxReflections: 1 }),
        });
        const runner = errorRunner(text);
        const result = await ref.execute("input", runner, ctx("sess-1"), llm());
        // Not laundered into SUCCESS, and the error prose is not persisted.
        expect(result.status).toBe(ResponseStatus.ERROR);
        expect(runner.turns).toEqual([]);
      }),
      runs,
    );
  });
});

describe("TestPlannerErrorPropagation", () => {
  it("test_returned_error_raises_and_is_not_saved", async () => {
    setContainerLocator(() => ({ llmClient: llm() }) as unknown as IContainer);
    try {
      await fc.assert(
        fc.asyncProperty(prose, async (text) => {
          const sub = worker("sub");
          const planner = new PlannerAgent({
            name: "plan",
            agent: sub,
            // Deterministic: no replan LLM call, fail-fast on the ERROR step.
            planningConfig: new PlanningConfig({
              replanOnFailure: false,
              failStrategy: FailStrategy.FAIL_FAST,
            }),
          });
          vi.spyOn(planner, "generatePlan").mockResolvedValue([
            [{ step_id: "1", instruction: "do it", agent_name: sub.name }],
            new TokenUsage(),
          ]);
          const runner = errorRunner(text);
          await expect(planner.execute("goal", runner, ctx("sess-1"))).rejects.toThrow(
            PlannerWorkflowError,
          );
          // The error prose must never reach long-term memory.
          expect(runner.turns).toHaveLength(0);
        }),
        runs,
      );
    } finally {
      setContainerLocator(null);
    }
  });
});
