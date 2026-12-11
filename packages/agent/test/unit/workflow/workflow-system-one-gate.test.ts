// Ported from tests/unit/agent/test_workflow_system_one_gate.py @ continuum 2.1.0 (fa2f7de)
// A System One fast path in front of the reflection and supervised quality gates: with
// verdictMode "system_one_classifier" the classifier may only approve (P(pass) at or above
// systemOnePassThreshold, default 0.9). Anything else -- a lower score, a backend error, the kill
// switch -- goes to the LLM judge as before. Off by default. Probabilities and texts are generated.
import { SpanScope } from "@shyftlabs/continuum-observability";
import {
  registerBackend,
  SystemOneBackendError,
  type SystemOneClassifier,
  SystemOneNotConfiguredError,
} from "@shyftlabs/continuum-system-one";
import {
  FakeClassifier,
  overrideSettings,
  useCleanSystemOneState,
} from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { ReflectionConfig, type ReflectionConfigInit } from "../../../src/index.js";
import {
  ReflectionAgent,
  SupervisedConfig,
  type SupervisedConfigInit,
  SupervisedSequentialAgent,
} from "../../../src/workflow/index.js";
import { text } from "./fake-runner.js";
import {
  ctx,
  type FakeLlm,
  llm,
  logsOf,
  runnerOf,
  setClassifier,
  use,
  useWorkflowContainer,
  WARNING,
  worker,
} from "./iterative-fakes.js";

useCleanSystemOneState();
useWorkflowContainer();

const down = (): FakeClassifier => {
  const b = new FakeClassifier({
    answer: () => {
      throw new SystemOneBackendError("backend down");
    },
  });
  setClassifier(b);
  return b;
};

const reflector = (config: ReflectionConfigInit = {}) =>
  new ReflectionAgent({
    name: "reflector",
    agent: worker(),
    reflectionConfig: new ReflectionConfig(config),
  });
const reflect = (
  r: ReflectionAgent,
  runner: ReturnType<typeof runnerOf>,
  l: FakeLlm,
  request = "What is the capital of France?",
) => r.execute(request, runner, ctx(), l);

const atOrAbove = (t: number) => fc.double({ min: t, max: 1, noNaN: true });
const below = (t: number) => fc.double({ min: 0, max: t, maxExcluded: true, noNaN: true });
const runs = { numRuns: 10 };

describe("TestReflectionOffByDefault", () => {
  it("test_the_default_verdict_mode_is_llm", () => {
    expect(new ReflectionConfig().verdictMode).toBe("llm");
  });

  it("test_by_default_no_classifier_is_asked", async () => {
    const backend = use(0.99);
    const l = llm("PASS");
    await reflect(reflector(), runnerOf("Paris."), l);
    expect(backend.calls).toEqual([]);
    expect(l.chat).toHaveBeenCalledOnce();
  });
});

describe("TestReflectionFastPath", () => {
  it("test_a_confident_pass_skips_the_critic", async () => {
    await fc.assert(
      fc.asyncProperty(atOrAbove(0.9), text, async (p, draft) => {
        use(p);
        const l = llm("NEEDS IMPROVEMENT: should never be asked");
        const runner = runnerOf(draft, "unused");
        const result = await reflect(
          reflector({ verdictMode: "system_one_classifier" }),
          runner,
          l,
        );
        expect(result.content).toBe(draft);
        expect(runner.runs).toHaveLength(1);
        expect(l.chat).not.toHaveBeenCalled();
      }),
      runs,
    );
  });

  it("test_below_the_threshold_the_critic_decides", async () => {
    await fc.assert(
      fc.asyncProperty(below(0.9), async (p) => {
        use(p);
        const l = llm("NEEDS IMPROVEMENT: name the capital", "PASS");
        const runner = runnerOf("France is in Europe.", "Paris is the capital of France.");
        const result = await reflect(
          reflector({ verdictMode: "system_one_classifier" }),
          runner,
          l,
        );
        // The classifier never fails a draft on its own.
        expect(l.chat).toHaveBeenCalledTimes(2);
        expect(runner.runs[1]?.input).toContain("name the capital");
        expect(result.content).toBe("Paris is the capital of France.");
      }),
      runs,
    );
  });

  it("test_the_threshold_is_configurable", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.double({ min: 0.01, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        async (t, p) => {
          use(p);
          const l = llm("NEEDS IMPROVEMENT: x");
          await reflect(
            reflector({ verdictMode: "system_one_classifier", systemOnePassThreshold: t }),
            runnerOf("Paris."),
            l,
          );
          expect(l.chat.mock.calls.length === 0).toBe(p >= t);
        },
      ),
      runs,
    );
  });

  it("test_the_default_threshold_is_conservative", async () => {
    expect(new ReflectionConfig().systemOnePassThreshold).toBeCloseTo(0.9);
    use(0.89);
    const l = llm("PASS");
    await reflect(reflector({ verdictMode: "system_one_classifier" }), runnerOf("Paris."), l);
    expect(l.chat).toHaveBeenCalledOnce();
  });

  it("test_the_classifier_sees_the_request_and_the_draft", async () => {
    await fc.assert(
      fc.asyncProperty(text, text, async (request, draft) => {
        const backend = use(0.95);
        await reflect(
          reflector({ verdictMode: "system_one_classifier" }),
          runnerOf(draft),
          llm(),
          request,
        );
        const [state, questions] = backend.calls[0] as [Record<string, unknown>, object];
        expect(state.request).toBe(request);
        expect(state.draft).toBe(draft);
        const qs = Object.values(questions);
        expect(qs).toHaveLength(1);
        expect(qs[0].kind).toBe("binary");
        expect(qs[0].true_criteria && qs[0].false_criteria).toBeTruthy();
      }),
      runs,
    );
  });

  it("test_a_retry_is_judged_against_the_original_request", async () => {
    const backend = use(0.5);
    await reflect(
      reflector({ verdictMode: "system_one_classifier" }),
      runnerOf("France.", "Paris."),
      llm("NEEDS IMPROVEMENT: name the capital", "PASS"),
    );
    const [second] = backend.calls[1] as unknown as [Record<string, unknown>];
    expect(second.request).toBe("What is the capital of France?");
    expect(second.draft).toBe("Paris.");
  });

  it("test_a_custom_critique_prompt_reaches_the_classifier", async () => {
    // A task-specific checklist is what "good enough" means here; the default prompt is only
    // reply-format instructions, so it is not sent.
    await fc.assert(
      fc.asyncProperty(fc.string({ minLength: 1 }), async (checklist) => {
        const backend = use(0.95);
        await reflect(
          reflector({ verdictMode: "system_one_classifier", critiquePrompt: checklist }),
          runnerOf("Paris."),
          llm(),
        );
        expect((backend.calls[0] as unknown as [Record<string, unknown>])[0].review_criteria).toBe(
          checklist,
        );
      }),
      runs,
    );
    const def = use(0.95);
    await reflect(reflector({ verdictMode: "system_one_classifier" }), runnerOf("Paris."), llm());
    expect((def.calls[0] as unknown as [Record<string, unknown>])[0]).not.toHaveProperty(
      "review_criteria",
    );
  });

  it("test_the_reflectors_own_backend_is_used", async () => {
    const own = new FakeClassifier({ answer: () => ({ true: 0.97, false: 0.03 }) });
    const def = use(0.1);
    const specs: unknown[] = [];
    registerBackend("reflfake", (model) => {
      specs.push(model);
      return own as unknown as SystemOneClassifier;
    });
    const l = llm("PASS");
    await reflect(
      reflector({ verdictMode: "system_one_classifier", systemOneBackend: "reflfake:x" }),
      runnerOf("Paris."),
      l,
    );
    expect(specs).toEqual(["x"]);
    expect(own.calls.length > 0 && def.calls.length === 0).toBe(true);
    expect(l.chat).not.toHaveBeenCalled();
  });
});

describe("TestReflectionFallsBackToTheCritic", () => {
  it("test_a_backend_error_goes_to_the_critic", async () => {
    down();
    const l = llm("PASS");
    const logs = logsOf("continuum.agent.workflow._quality_gate");
    const result = await reflect(
      reflector({ verdictMode: "system_one_classifier" }),
      runnerOf("Paris."),
      l,
    );
    expect(l.chat).toHaveBeenCalledOnce();
    expect(result.content).toBe("Paris.");
    expect(logs.messages(WARNING).some((m) => m.includes("using the LLM"))).toBe(true);
  });

  it("test_the_kill_switch_goes_to_the_critic_without_asking", async () => {
    const backend = use(0.99);
    overrideSettings({ systemOneDisabled: true });
    const l = llm("PASS");
    await reflect(reflector({ verdictMode: "system_one_classifier" }), runnerOf("Paris."), l);
    expect(backend.calls).toEqual([]);
    expect(l.chat).toHaveBeenCalledOnce();
  });

  it("test_the_last_attempt_is_still_not_judged", async () => {
    // With maxReflections 0 there is nothing to retry into.
    const backend = use(0.1);
    const l = llm();
    await reflect(
      reflector({ verdictMode: "system_one_classifier", maxReflections: 0 }),
      runnerOf("Paris."),
      l,
    );
    expect(backend.calls).toEqual([]);
    expect(l.chat).not.toHaveBeenCalled();
  });
});

describe("TestReflectionConstruction", () => {
  it("test_opting_in_with_no_backend_is_an_error", () => {
    expect(() => reflector({ verdictMode: "system_one_classifier" })).toThrow(
      SystemOneNotConfiguredError,
    );
    expect(() => reflector({ verdictMode: "system_one_classifier" })).toThrow(
      /ReflectionAgent 'reflector'/,
    );
  });

  it("test_a_container_backend_or_own_spec_satisfies_it", () => {
    reflector({ verdictMode: "system_one_classifier", systemOneBackend: "local:x" });
    use(0.5);
    reflector({ verdictMode: "system_one_classifier" });
  });

  it.each([
    ["0.0", 0.0],
    ["-0.1", -0.1],
    ["1.5", 1.5],
  ])("test_the_threshold_must_be_a_probability[%s]", (_id, t) => {
    expect(() => new ReflectionConfig({ systemOnePassThreshold: t })).toThrow(
      expect.objectContaining({ name: "ValueError" }),
    );
  });

  it("test_an_unknown_verdict_mode_is_rejected", () => {
    expect(() => new ReflectionConfig({ verdictMode: "jev" as never })).toThrow(
      expect.objectContaining({ name: "ValueError" }),
    );
  });

  it("test_the_settings_are_serialised", () => {
    use(0.5);
    const d = reflector({
      verdictMode: "system_one_classifier",
      systemOneBackend: "local:x",
      systemOnePassThreshold: 0.95,
    }).toDict().reflection_config as Record<string, unknown>;
    expect(d.verdict_mode).toBe("system_one_classifier");
    expect(d.system_one_backend).toBe("local:x");
    expect(d.system_one_pass_threshold).toBeCloseTo(0.95);
  });
});

const supervised = (config: SupervisedConfigInit = {}) =>
  new SupervisedSequentialAgent({
    name: "sup",
    agents: [worker("step-a")],
    supervisedConfig: new SupervisedConfig(config),
  });

async function supervise(
  sup: SupervisedSequentialAgent,
  runner: ReturnType<typeof runnerOf>,
  l: FakeLlm,
  request = "Write a haiku about autumn.",
) {
  vi.spyOn(sup, "getLlm").mockReturnValue(l);
  const setOutput = vi.spyOn(SpanScope.prototype, "setOutput");
  const result = await sup.execute(request, runner, ctx());
  const outputs = setOutput.mock.calls.map((c) => c[0] as Record<string, unknown>);
  setOutput.mockRestore();
  return { result, outputs };
}

describe("TestSupervisedOffByDefault", () => {
  it("test_the_default_verdict_mode_is_llm", () => {
    expect(new SupervisedConfig().verdictMode).toBe("llm");
  });

  it("test_by_default_no_classifier_is_asked", async () => {
    const backend = use(0.99);
    const l = llm("SCORE: 0.9\nFEEDBACK: good");
    await supervise(supervised(), runnerOf("haiku"), l);
    expect(backend.calls).toEqual([]);
    expect(l.chat).toHaveBeenCalledOnce();
  });
});

describe("TestSupervisedFastPath", () => {
  it("test_a_confident_pass_skips_the_supervisor", async () => {
    await fc.assert(
      fc.asyncProperty(atOrAbove(0.9), async (p) => {
        use(p);
        const l = llm("SCORE: 0.1\nFEEDBACK: should never be asked");
        const runner = runnerOf("haiku 1", "unused");
        const { result, outputs } = await supervise(
          supervised({ verdictMode: "system_one_classifier" }),
          runner,
          l,
        );
        expect(result.content).toBe("haiku 1");
        expect(runner.runs).toHaveLength(1);
        expect(l.chat).not.toHaveBeenCalled();
        const step = outputs.find((o) => "attempts" in o) as Record<string, unknown>;
        expect(step.success).toBe(true);
        expect(step.decided_by).toBe("system_one");
        expect(step.p_pass).toBeCloseTo(p);
      }),
      runs,
    );
  });

  it("test_below_the_threshold_the_supervisor_scores_it", async () => {
    await fc.assert(
      fc.asyncProperty(below(0.9), async (p) => {
        use(p);
        const l = llm("SCORE: 0.3\nFEEDBACK: needs a season word", "SCORE: 0.9\nFEEDBACK: good");
        const runner = runnerOf("haiku 1", "haiku 2");
        const { result } = await supervise(
          supervised({ verdictMode: "system_one_classifier" }),
          runner,
          l,
        );
        expect(l.chat).toHaveBeenCalledTimes(2);
        expect(runner.runs[1]?.input).toContain("needs a season word");
        expect(result.content).toBe("haiku 2");
      }),
      runs,
    );
  });

  it("test_the_classifier_sees_the_steps_task_and_output", async () => {
    await fc.assert(
      fc.asyncProperty(text, fc.stringMatching(/^[a-z][a-z ]{0,12}$/), async (request, output) => {
        const backend = use(0.95);
        await supervise(
          supervised({ verdictMode: "system_one_classifier" }),
          runnerOf(output),
          llm(),
          request,
        );
        const [state] = backend.calls[0] as unknown as [Record<string, unknown>];
        expect(state.request).toBe(request);
        expect(state.draft).toBe(output);
      }),
      runs,
    );
  });

  it("test_the_threshold_is_configurable", async () => {
    use(0.8);
    const l = llm("SCORE: 0.9\nFEEDBACK: good");
    await supervise(
      supervised({ verdictMode: "system_one_classifier", systemOnePassThreshold: 0.75 }),
      runnerOf("haiku 1"),
      l,
    );
    expect(l.chat).not.toHaveBeenCalled();
  });
});

describe("TestSupervisedFallsBackToTheSupervisor", () => {
  it("test_a_backend_error_goes_to_the_supervisor", async () => {
    down();
    const l = llm("SCORE: 0.9\nFEEDBACK: good");
    await supervise(supervised({ verdictMode: "system_one_classifier" }), runnerOf("h"), l);
    expect(l.chat).toHaveBeenCalledOnce();
  });

  it("test_the_kill_switch_goes_to_the_supervisor_without_asking", async () => {
    const backend = use(0.99);
    overrideSettings({ systemOneDisabled: true });
    const l = llm("SCORE: 0.9\nFEEDBACK: good");
    await supervise(supervised({ verdictMode: "system_one_classifier" }), runnerOf("h"), l);
    expect(backend.calls).toEqual([]);
    expect(l.chat).toHaveBeenCalledOnce();
  });
});

describe("TestSupervisedConstruction", () => {
  it("test_opting_in_with_no_backend_is_an_error", () => {
    expect(() => supervised({ verdictMode: "system_one_classifier" })).toThrow(
      SystemOneNotConfiguredError,
    );
    expect(() => supervised({ verdictMode: "system_one_classifier" })).toThrow(
      /SupervisedSequentialAgent 'sup'/,
    );
  });

  it.each([
    ["0.0", 0.0],
    ["1.5", 1.5],
  ])("test_the_threshold_must_be_a_probability[%s]", (_id, t) => {
    expect(() => new SupervisedConfig({ systemOnePassThreshold: t })).toThrow(
      expect.objectContaining({ name: "ValueError" }),
    );
  });

  it("test_an_unknown_verdict_mode_is_rejected", () => {
    expect(() => new SupervisedConfig({ verdictMode: "jev" as never })).toThrow(
      expect.objectContaining({ name: "ValueError" }),
    );
  });

  it("test_the_settings_are_serialised", () => {
    const d = new SupervisedConfig({
      verdictMode: "system_one_classifier",
      systemOneBackend: "local:x",
      systemOnePassThreshold: 0.95,
    }).toDict();
    expect(d.verdict_mode).toBe("system_one_classifier");
    expect(d.system_one_backend).toBe("local:x");
    expect(d.system_one_pass_threshold).toBeCloseTo(0.95);
  });
});
