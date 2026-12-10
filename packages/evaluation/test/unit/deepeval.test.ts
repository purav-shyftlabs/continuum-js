// TS-only: DeepEvalEvaluator over a fake deepeval module (spec 07 WP8; no Python test covers it).
import fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DeepEvalEvaluator } from "../../src/deepeval.js";
import { EvalCase, EvalStatus } from "../../src/types.js";
import { FakeMetric, LLMTestCase, resetFake } from "./fake-deepeval.js";

vi.mock("deepeval", () => import("./fake-deepeval.js"));

class UnnamedMetric extends FakeMetric {
  constructor(outcome: ConstructorParameters<typeof FakeMetric>[1], threshold?: number | null) {
    super({ threshold }, outcome);
    this.name = undefined;
  }
}

const score = fc.double({ min: 0, max: 1, noNaN: true });
const metricSpec = fc.record({
  name: fc.option(fc.string({ minLength: 1 }), { nil: undefined }),
  threshold: fc.option(score, { nil: undefined }),
  score: fc.option(score, { nil: null }),
  success: fc.boolean(),
  reason: fc.option(fc.string(), { nil: null }),
});
type Spec = typeof metricSpec extends fc.Arbitrary<infer T> ? T : never;

const build = (s: Spec): FakeMetric => {
  const outcome = { score: s.score, success: s.success, reason: s.reason };
  return s.name === undefined
    ? new UnnamedMetric(outcome, s.threshold)
    : new FakeMetric({ name: s.name, threshold: s.threshold }, outcome);
};

const evalCase = fc.record({
  input_text: fc.string(),
  expected_output: fc.option(fc.string(), { nil: null }),
  context: fc.array(fc.string(), { maxLength: 3 }),
});

beforeEach(resetFake);

describe("DeepEvalEvaluator", () => {
  it("defaults", () => {
    const evaluator = new DeepEvalEvaluator();
    expect(evaluator.metrics).toEqual([]);
    expect(evaluator.name).toBe("deepeval-evaluator");
  });

  it("maps each metric's result by name, in configured order", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(metricSpec, { maxLength: 5 }), evalCase, async (specs, init) => {
        const metrics = specs.map(build);
        const c = new EvalCase(init);
        const result = await new DeepEvalEvaluator({ metrics, name: "de" }).evaluate(c, "answer");

        expect(result.evaluator_name).toBe("de");
        expect(result.case_id).toBe(c.case_id);
        expect(result.agent_response).toBe("answer");
        expect(result.scores.map((s) => s.toDict())).toEqual(
          specs.map((s) => {
            const value = s.score ?? 0;
            return {
              criterion: s.name ?? "UnnamedMetric",
              score: value,
              // computeOverall() with the default 0.7 overwrites deepeval's success.
              passed: value >= 0.7,
              reasoning: s.reason ?? "",
              metadata: s.threshold === undefined ? {} : { threshold: s.threshold },
            };
          }),
        );
        if (specs.length === 0) expect(result.status).toBe(EvalStatus.SKIPPED);
        else {
          const passed = result.scores.every((s) => s.passed);
          expect(result.overall_passed).toBe(passed);
          expect(result.status).toBe(passed ? EvalStatus.PASSED : EvalStatus.FAILED);
        }
      }),
    );
  });

  it("builds one test case and silences every metric's indicator", async () => {
    await fc.assert(
      fc.asyncProperty(evalCase, fc.integer({ min: 1, max: 4 }), async (init, n) => {
        const metrics = Array.from({ length: n }, () => new FakeMetric({ name: "m" }));
        const c = new EvalCase(init);
        await new DeepEvalEvaluator({ metrics }).evaluate(c, "out");

        const tc = metrics[0]?.testCase as LLMTestCase;
        expect(tc).toBeInstanceOf(LLMTestCase);
        expect(tc.params).toEqual({
          input: c.input_text,
          actualOutput: "out",
          expectedOutput: c.expected_output ?? undefined,
          retrievalContext: c.context.length ? c.context : undefined,
        });
        for (const m of metrics) {
          expect(m.testCase).toBe(tc);
          expect(m.showIndicator).toBe(false);
        }
      }),
    );
  });

  it("returns an ERROR result with no scores when any metric throws", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(metricSpec, { minLength: 1, maxLength: 4 }),
        fc.nat(),
        fc.string(),
        async (specs, at, message) => {
          const metrics = specs.map(build);
          const failing = at % metrics.length;
          metrics[failing] = new FakeMetric({ name: "boom" }, new Error(message));
          const c = new EvalCase({ input_text: "q" });
          const result = await new DeepEvalEvaluator({ metrics }).evaluate(c, "a");

          expect(result.status).toBe(EvalStatus.ERROR);
          expect(result.scores).toEqual([]);
          expect(result.metadata).toEqual({ error: message });
          expect(result.case_id).toBe(c.case_id);
          expect(result.agent_response).toBe("a");
          expect(metrics.slice(failing + 1).some((m) => m.measured)).toBe(false);
        },
      ),
    );
  });

  it("a metric without measure() gives an ERROR result", async () => {
    const metrics = [{ name: "no-measure" } as unknown as FakeMetric];
    const result = await new DeepEvalEvaluator({ metrics }).evaluate(
      new EvalCase({ input_text: "q" }),
      "a",
    );
    expect(result.status).toBe(EvalStatus.ERROR);
    expect(result.metadata.error).toMatch(/measure/);
  });

  it("create() resolves when deepeval is installed", async () => {
    await expect(DeepEvalEvaluator.create({ name: "x" })).resolves.toMatchObject({ name: "x" });
  });
});
