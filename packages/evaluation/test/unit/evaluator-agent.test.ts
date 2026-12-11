// TS-only: EvaluatorAgent with a fake llm client (spec 07 §3.8). The exact prompt text, clamp and
// parse rules are also checked against Python-generated fixtures in conformance/fixtures/evaluation.
import {
  AgentConfigurationError,
  AgentRunner,
  ResponseStatus,
  RunContext,
  TokenUsage,
} from "@shyftlabs/continuum-agent";
import {
  getLogger,
  Handler,
  type IContainer,
  setContainerLocator,
  settings,
} from "@shyftlabs/continuum-core";
import { captureLogs } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  _DEFAULT_JUDGE_INSTRUCTIONS,
  createEvaluatorAgent,
  EvalCase,
  EvalResult,
  EvaluatorAgent,
  type JudgeLLMClient,
} from "../../src/index.js";

type Reply = { content?: string | null; usage?: Record<string, number> | null } | Error;

/** A fake llm client answering each call from `replies` in order (an Error rejects). */
function fakeLlm(replies: Reply[]) {
  const calls: Parameters<JudgeLLMClient["chat"]>[] = [];
  const client: JudgeLLMClient = {
    chat: async (...args) => {
      calls.push(args);
      const r = replies[calls.length - 1] ?? { content: "{}" };
      if (r instanceof Error) throw r;
      return r;
    },
  };
  return { client, calls };
}

function useLlm(client: JudgeLLMClient): void {
  setContainerLocator(() => ({ llmClient: client }) as unknown as IContainer);
}
afterEach(() => setContainerLocator(null));
// The judge logs a warning (with a stack) per failed criterion; keep them off the console.
const evalLogger = getLogger("continuum.evaluation");
const quiet = new (class extends Handler {
  emit(): void {}
})();
beforeAll(() => {
  evalLogger.addHandler(quiet);
  evalLogger.propagate = false;
});
afterAll(() => {
  evalLogger.removeHandler(quiet);
  evalLogger.propagate = true;
});

const judge = (init: Partial<ConstructorParameters<typeof EvaluatorAgent>[0]> = {}) =>
  new EvaluatorAgent({ name: "judge", ...init });
const c = new EvalCase({ input_text: "Q", case_id: "case_1" });
const unit = fc.double({ min: 0, max: 1, noNaN: true });

describe("EvaluatorAgent construction", () => {
  it("defaults, forced memory/session config and default instructions", () => {
    const a = judge({ instructions: "", config: undefined });
    expect([a.criteria, a.passThreshold, a.judgeModel, a.judgeTemperature, a.rubrics]).toEqual([
      ["correctness", "helpfulness"],
      0.7,
      null,
      0.0,
      {},
    ]);
    expect(a.memoryConfig.searchMemories).toBe(false);
    expect(a.memoryConfig.storeMemories).toBe(false);
    expect(a.config.logToSession).toBe(false);
    expect(a.instructions).toBe(_DEFAULT_JUDGE_INSTRUCTIONS);
    expect(judge({ instructions: "custom" }).instructions).toBe("custom");
    expect(judge({ judgeTemperature: null }).judgeTemperature).toBeNull();
  });

  it("requires a name but, like Python's __post_init__, skips the alphanumeric check", () => {
    expect(() => new EvaluatorAgent({ name: "" })).toThrow(AgentConfigurationError);
    expect(() => new EvaluatorAgent({ name: "" })).toThrow("Agent name is required");
    expect(new EvaluatorAgent({ name: "judge with spaces!" }).name).toBe("judge with spaces!");
  });

  it("the default prompt is the verbatim Python text", () => {
    expect(_DEFAULT_JUDGE_INSTRUCTIONS).toBe(
      `You are an objective, impartial evaluator. For the given criterion you will receive the user input, the agent response, and optionally the expected output and retrieved context.

Respond ONLY with valid JSON in exactly this format:
{"score": <float 0.0–1.0>, "passed": <true|false>, "reasoning": "<one sentence>"}

Scoring guide:
  1.0 — fully correct, complete, and satisfies the criterion
  0.7 – 0.9 — mostly correct, minor issues
  0.4 – 0.6 — partially correct, notable gaps
  0.0 – 0.3 — incorrect or fails the criterion
Do not include any text outside the JSON object.`,
    );
  });

  it("toDict adds the judge settings to the BaseAgent dict", () => {
    const a = judge({ criteria: ["x"], rubrics: { x: "r" }, judgeModel: "m" });
    expect(a.toDict()).toMatchObject({
      name: "judge",
      criteria: ["x"],
      pass_threshold: 0.7,
      judge_model: "m",
      judge_temperature: 0.0,
      rubrics: { x: "r" },
      workflow_type: "evaluator",
    });
  });

  it("createEvaluatorAgent passes its options through", () => {
    fc.assert(
      fc.property(fc.array(fc.string()), unit, (criteria, threshold) => {
        const a = createEvaluatorAgent("j", criteria, { passThreshold: threshold, rubrics: null });
        expect([a.name, a.criteria, a.passThreshold, a.rubrics]).toEqual([
          "j",
          criteria,
          threshold,
          {},
        ]);
        expect(a.judgeTemperature).toBe(0.0);
      }),
    );
  });
});

describe("EvaluatorAgent._judgeCriterion", () => {
  it("builds the user message and the LLM call", async () => {
    const { client, calls } = fakeLlm([{ content: '{"score": 1}' }]);
    const a = judge({
      judgeModel: "judge-model",
      judgeTemperature: null,
      rubrics: { tone: "Be kind." },
    });
    const rich = new EvalCase({ input_text: "in", expected_output: "exp", context: ["a", "b"] });
    await a._judgeCriterion("tone", rich, "resp", client);
    await a._judgeCriterion("x", c, "resp", client);
    const [[m1, o1], [m2]] = calls as [(typeof calls)[0], (typeof calls)[0]];
    expect(m1).toEqual([
      { role: "system", content: _DEFAULT_JUDGE_INSTRUCTIONS },
      {
        role: "user",
        content:
          "Criterion: tone\n\nRubric: Be kind.\n\nUser input:\nin\n\nAgent response:\nresp\n\n" +
          "Expected output:\nexp\n\nRetrieved context:\na\n---\nb",
      },
    ]);
    expect(m2[1]?.content).toBe(
      "Criterion: x\n\nRubric: Evaluate whether the response satisfies the criterion: 'x'.\n\n" +
        "User input:\nQ\n\nAgent response:\nresp",
    );
    expect([o1.config.model, o1.config.temperature, o1.config.maxTokens, o1.autoSession]).toEqual([
      "judge-model",
      null,
      300,
      false,
    ]);
  });

  it("uses settings.defaultLlmModel when no judge model is set", async () => {
    const { client, calls } = fakeLlm([{ content: "{}" }]);
    await judge()._judgeCriterion("x", c, "r", client);
    expect(calls[0]?.[1].config.model).toBe(settings.defaultLlmModel);
  });

  it("valid and fenced JSON: clamped score, passed, reasoning and usage", async () => {
    const wraps = fc.constantFrom(
      (s: string) => s,
      (s: string) => `\`\`\`json\n${s}\n\`\`\``,
      (s: string) => `Here is my evaluation:\n${s}\n`,
    );
    await fc.assert(
      fc.asyncProperty(
        fc.double({ min: -5, max: 5, noNaN: true }),
        fc.option(fc.boolean(), { nil: undefined }),
        fc.string(),
        fc.nat(1000),
        wraps,
        async (raw, passed, reasoning, n, wrap) => {
          const body = JSON.stringify({ score: raw, passed, reasoning });
          const usage = { prompt_tokens: n, completion_tokens: 1, total_tokens: n + 1 };
          const { client } = fakeLlm([{ content: wrap(body), usage }]);
          const [s, u] = await judge()._judgeCriterion("c", c, "r", client);
          const clamped = Math.max(0, Math.min(1, raw));
          expect(s.score).toBe(clamped);
          expect(s.passed).toBe(passed ?? clamped >= 0.7);
          expect(s.reasoning).toBe(reasoning);
          expect(s.metadata).toEqual({});
          expect([u.promptTokens, u.completionTokens, u.totalTokens]).toEqual([n, 1, n + 1]);
        },
      ),
    );
  });

  it("an explicit null reasoning becomes 'None'; a missing one is empty", async () => {
    const { client } = fakeLlm([
      { content: '{"score": 0.5, "reasoning": null}' },
      { content: '{"score": 0.5}' },
    ]);
    expect((await judge()._judgeCriterion("c", c, "r", client))[0].reasoning).toBe("None");
    expect((await judge()._judgeCriterion("c", c, "r", client))[0].reasoning).toBe("");
  });

  it("a parse failure scores 0 with json_parse_failure metadata and keeps the usage", async () => {
    const logs = captureLogs({ logger: "continuum.evaluation" });
    await fc.assert(
      fc.asyncProperty(
        fc.string().filter((s) => !s.includes("{")),
        async (text) => {
          const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
          const { client } = fakeLlm([{ content: text, usage }]);
          const [s, u] = await judge()._judgeCriterion("c", c, "r", client);
          expect([s.score, s.passed]).toEqual([0, false]);
          expect(s.reasoning).toMatch(/^JSON parse error: Could not extract valid JSON/);
          expect(s.metadata).toEqual({
            error: "json_parse_failure",
            raw_response: [...text].slice(0, 500).join(""),
          });
          expect(u.totalTokens).toBe(5);
        },
      ),
    );
    expect(logs.records.at(-1)?.getMessage()).toMatch(/criterion 'c' JSON parse failed/);
  });

  it("an exception scores 0 with the error text and zero usage", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string(), async (msg) => {
        const { client } = fakeLlm([new Error(msg)]);
        const [s, u] = await judge()._judgeCriterion("c", c, "r", client);
        expect(s.toDict()).toEqual({
          criterion: "c",
          score: 0,
          passed: false,
          reasoning: `Evaluation error: ${msg}`,
          metadata: { error: msg },
        });
        expect(u.toDict()).toEqual(new TokenUsage().toDict());
      }),
    );
    const { client } = fakeLlm([{ content: '{"score": "high"}' }]);
    const [s] = await judge()._judgeCriterion("c", c, "r", client);
    expect(s.reasoning).toBe("Evaluation error: could not convert string to float: 'high'");
  });
});

describe("EvaluatorAgent.evaluate", () => {
  it("judges criteria sequentially, sums usage and applies the pass threshold", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(unit, { minLength: 1, maxLength: 5 }), unit, async (xs, th) => {
        const { client, calls } = fakeLlm(
          xs.map((x) => ({
            content: JSON.stringify({ score: x, passed: true }),
            usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
          })),
        );
        useLlm(client);
        const criteria = xs.map((_, i) => `c${i}`);
        const r = await judge({ criteria, passThreshold: th }).evaluate(c, "resp");
        expect(calls.map((call) => call[1].config.maxTokens)).toEqual(xs.map(() => 300));
        expect(r.scores.map((s) => s.criterion)).toEqual(criteria);
        expect(r.scores.map((s) => s.passed)).toEqual(xs.map((x) => x >= th));
        expect([r.evaluator_name, r.case_id, r.agent_response]).toEqual([
          "judge",
          "case_1",
          "resp",
        ]);
        expect((r.metadata._usage as TokenUsage).totalTokens).toBe(3 * xs.length);
        expect(Number.isInteger(r.latency_ms)).toBe(true);
      }),
    );
  });
});

describe("EvaluatorAgent.execute", () => {
  const runner = {} as AgentRunner;
  const ctx = new RunContext({ runId: "run-1" });

  it("is dispatched by AgentRunner as a workflow agent", () => {
    expect(AgentRunner._isWorkflowAgent(judge())).toBe(true);
  });

  it("a JSON payload is evaluated; content is the Python json.dumps of the result", async () => {
    const { client, calls } = fakeLlm([
      { content: '{"score": 0.5, "reasoning": "ok"}', usage: { prompt_tokens: 4 } },
    ]);
    useLlm(client);
    const payload = JSON.stringify({ case: c.toDict(), agent_response: "Paris." });
    const res = await judge({ criteria: ["x"] }).execute(payload, runner, ctx);
    expect(calls[0]?.[0][1]?.content).toContain("User input:\nQ\n\nAgent response:\nParis.");
    expect(res.status).toBe(ResponseStatus.SUCCESS);
    expect(res.agentName).toBe("judge");
    expect(res.usage.promptTokens).toBe(4);
    expect(res.content).toContain('"case_id": "case_1", "evaluator_name": "judge"');
    const parsed = EvalResult.fromDict(JSON.parse(res.content));
    expect([parsed.status, parsed.overall_score, parsed.agent_response]).toEqual([
      "failed",
      0.5,
      "Paris.",
    ]);
    expect(res.runArtifacts?.eval_result).toEqual(JSON.parse(res.content));
    expect(Object.keys(JSON.parse(res.content).metadata)).toEqual([]);
  });

  it("non-JSON input is evaluated as both the case input and the response", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string().filter((s) => {
          try {
            JSON.parse(s);
            return false;
          } catch {
            return true;
          }
        }),
        async (text) => {
          const { client, calls } = fakeLlm([{ content: '{"score": 1}' }]);
          useLlm(client);
          const res = await judge({ criteria: ["x"] }).execute(text, runner, ctx);
          expect(calls[0]?.[0][1]?.content).toContain(
            `User input:\n${text}\n\nAgent response:\n${text}`,
          );
          expect(JSON.parse(res.content).agent_response).toBe(text);
        },
      ),
    );
  });

  it("a non-object JSON payload raises (Python AttributeError), not the fallback", async () => {
    useLlm(fakeLlm([]).client);
    for (const payload of ["[1]", "1", '"s"', "null"]) {
      await expect(judge().execute(payload, runner, ctx)).rejects.toThrow(TypeError);
    }
  });
});
