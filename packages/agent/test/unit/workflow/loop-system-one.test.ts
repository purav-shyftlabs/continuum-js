// Ported from tests/unit/agent/test_loop_system_one.py @ continuum 2.1.0 (fa2f7de)
// LoopAgent with TerminationType.SYSTEM_ONE_CLASSIFIER: the classifier answers "is the task
// complete?" as a probability and the loop stops at a configurable threshold. Off unless a loop
// opts in; a missing backend is a construction error; the kill switch and a failing classifier fall
// back to the LLM check. Probabilities, thresholds, tasks and outputs are generated.
import {
  SystemOneNotConfiguredError,
  SystemOneTimeoutError,
} from "@shyftlabs/continuum-system-one";
import {
  captureLogs,
  FakeClassifier,
  overrideSettings,
  useCleanSystemOneState,
} from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AgentResponse,
  TerminationConfig,
  type TerminationConfigInit,
  TerminationType,
} from "../../../src/index.js";
import { LoopAgent } from "../../../src/workflow/index.js";
import { text } from "./fake-runner.js";
import {
  ctx,
  type FakeLlm,
  llm,
  runnerOf,
  setClassifier,
  use,
  useWorkflowContainer,
  worker,
} from "./iterative-fakes.js";

useCleanSystemOneState();
useWorkflowContainer();

const loop = (termination: TerminationConfigInit = {}) =>
  new LoopAgent({
    name: "refiner",
    agent: worker(),
    termination: new TerminationConfig({
      type: TerminationType.SYSTEM_ONE_CLASSIFIER,
      ...termination,
    }),
  });

const check = (
  l: LoopAgent,
  content = "draft",
  client?: FakeLlm,
  originalInput = "Write a haiku.",
) =>
  l.checkTermination(
    new AgentResponse({ content }),
    1,
    [{ iteration: 1, input: originalInput, output: content }],
    client ?? llm("CONTINUE"),
    originalInput,
  );

const prob = fc.double({ min: 0, max: 1, noNaN: true });
const runs = { numRuns: 15 };

describe("TestOffByDefault", () => {
  it("test_the_default_termination_is_still_the_llm_decision", () => {
    expect(new TerminationConfig().type).toBe(TerminationType.LLM_DECISION);
  });
});

describe("TestConstruction", () => {
  it("test_opting_in_with_no_backend_is_an_error", () => {
    expect(() => loop()).toThrow(SystemOneNotConfiguredError);
    expect(() => loop()).toThrow(/refiner/);
  });

  it("test_the_loops_own_backend_spec_satisfies_it", () => {
    loop({ systemOneBackend: "jev:jev-latest" });
  });

  it("test_a_threshold_outside_zero_to_one_is_refused", () => {
    use(0.5);
    fc.assert(
      fc.property(
        fc.oneof(fc.double({ min: 1, minExcluded: true }), fc.double({ max: 0 })),
        (t) => {
          expect(() => loop({ systemOneThreshold: t })).toThrow(
            expect.objectContaining({ name: "ValueError" }),
          );
        },
      ),
    );
  });
});

describe("TestTheDecision", () => {
  it("test_it_stops_when_p_complete_reaches_the_threshold", async () => {
    await fc.assert(
      fc.asyncProperty(fc.double({ min: 0.5, max: 1, noNaN: true }), async (p) => {
        use(p);
        expect(await check(loop())).toBe(true);
      }),
      runs,
    );
  });

  it("test_it_continues_below_the_threshold", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.double({ min: 0, max: 0.5, maxExcluded: true, noNaN: true }),
        async (p) => {
          use(p);
          expect(await check(loop())).toBe(false);
        },
      ),
      runs,
    );
  });

  it("test_the_default_threshold_is_one_half", () => {
    expect(new TerminationConfig().systemOneThreshold).toBe(0.5);
  });

  it("test_the_threshold_is_configurable", async () => {
    await fc.assert(
      fc.asyncProperty(prob, fc.double({ min: 0.01, max: 1, noNaN: true }), async (p, t) => {
        use(p);
        expect(await check(loop({ systemOneThreshold: t }))).toBe(p >= t);
      }),
      runs,
    );
  });

  it("test_the_classifier_sees_the_task_and_the_latest_output", async () => {
    await fc.assert(
      fc.asyncProperty(text, text, async (task, output) => {
        const backend = use(0.8);
        await check(loop(), output, undefined, task);
        const [state, questions] = backend.calls[0] as [Record<string, unknown>, object];
        expect(state.task).toBe(task);
        expect(state.latest_output).toBe(output);
        const qs = Object.values(questions);
        expect(qs).toHaveLength(1);
        expect(qs[0].kind).toBe("binary");
        // Local NLI backends need a statement to test.
        expect(qs[0].true_criteria).toBeTruthy();
      }),
      runs,
    );
  });

  it("test_the_llm_check_is_not_called", async () => {
    use(0.8);
    const l = llm("CONTINUE");
    await check(loop(), "draft", l);
    expect(l.chat).not.toHaveBeenCalled();
  });

  it("test_the_decision_is_logged_with_its_source", async () => {
    const logs = captureLogs({ logger: "continuum.agent.workflow.loop" });
    use(0.8);
    await check(loop());
    expect(logs.text().some((m) => m.includes("decided_by=system_one"))).toBe(true);
  });
});

describe("TestFallbacks", () => {
  it("test_a_failing_classifier_falls_back_to_the_llm_check", async () => {
    class Down extends FakeClassifier {
      override async classify(): Promise<never> {
        throw new SystemOneTimeoutError("slow", { backend: "fake" });
      }
    }
    setClassifier(new Down());
    const l = llm("COMPLETE");
    expect(await check(loop(), "draft", l)).toBe(true);
    expect(l.chat).toHaveBeenCalledOnce();
  });

  it("test_the_kill_switch_uses_the_llm_check", async () => {
    const backend = use(0.9);
    overrideSettings({ systemOneDisabled: true });
    const l = llm("CONTINUE");
    expect(await check(loop(), "draft", l)).toBe(false);
    expect(l.chat).toHaveBeenCalledOnce();
    expect(backend.calls).toEqual([]);
  });
});

describe("TestEndToEnd", () => {
  it("test_the_loop_runs_until_the_classifier_says_complete", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 5 }), async (stopAt) => {
        // Below the threshold until the `stopAt`-th check.
        use(Array.from({ length: 5 }, (_, k) => (k + 1 < stopAt ? 0.2 : 0.9)));
        const runner = runnerOf(...[1, 2, 3, 4, 5].map((k) => `draft ${k}`));
        const result = await loop({ maxIterations: 5 }).execute(
          "Write a haiku.",
          runner,
          ctx(),
          llm("CONTINUE"),
        );
        expect(result.turnCount).toBe(stopAt);
        expect(result.content).toBe(`draft ${stopAt}`);
      }),
      { numRuns: 10 },
    );
  });
});
