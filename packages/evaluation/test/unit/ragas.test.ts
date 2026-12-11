// TS-only: RagasEvaluator on the deepeval metrics, over a fake deepeval module (spec 07 §3.7, WP8).
import { captureLogs } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { _ALL_METRIC_NAMES, RagasEvaluator } from "../../src/ragas.js";
import { EvalCase, EvalStatus } from "../../src/types.js";
import { created, type LLMTestCase, outcomes, resetFake } from "./fake-deepeval.js";

vi.mock("deepeval", () => import("./fake-deepeval.js"));

const CLASS: Record<string, string> = {
  faithfulness: "FaithfulnessMetric",
  answer_relevancy: "AnswerRelevancyMetric",
  context_precision: "ContextualPrecisionMetric",
  context_recall: "ContextualRecallMetric",
};
const known = fc.constantFrom(..._ALL_METRIC_NAMES);
const unknown = fc.string().filter((s) => !Object.hasOwn(CLASS, s));
const score = fc.double({ min: 0, max: 1, noNaN: true });
const threshold = fc.double({ min: 0, max: 1, noNaN: true });
const withContext = new EvalCase({ input_text: "q", context: ["doc"] });

beforeEach(() => {
  resetFake();
  vi.stubEnv("OPENAI_API_KEY", "test-key");
});

describe("RagasEvaluator", () => {
  it("defaults", () => {
    const e = new RagasEvaluator();
    expect(e.metricNames).toEqual([
      "faithfulness",
      "answer_relevancy",
      "context_precision",
      "context_recall",
    ]);
    expect(e.name).toBe("ragas-evaluator");
    expect(e.passThreshold).toBe(0.7);
    expect(e.metricThresholds).toEqual({});
  });

  it("returns an ERROR result when OPENAI_API_KEY is not set", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    const result = await new RagasEvaluator({ name: "r" }).evaluate(withContext, "a");
    expect(result.status).toBe(EvalStatus.ERROR);
    expect(result.metadata).toEqual({ error: "OPENAI_API_KEY not set" });
    expect(result.latency_ms).toBe(0);
    expect(result.evaluator_name).toBe("r");
    expect(result.case_id).toBe(withContext.case_id);
    expect(created).toEqual([]);
  });

  it("skips unknown metric names with a warning", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.oneof(known, unknown), { maxLength: 6 }), async (names) => {
        resetFake();
        const logs = captureLogs({ logger: "continuum.evaluation.ragas_eval" });
        const result = await new RagasEvaluator({ metricNames: names }).evaluate(withContext, "a");
        const valid = names.filter((n) => Object.hasOwn(CLASS, n));
        const skipped = names.filter((n) => !Object.hasOwn(CLASS, n));

        expect(logs.records.map((r) => r.getMessage())).toEqual(
          skipped.map((n) => `RagasEvaluator: unknown metric '${n}', skipping`),
        );
        expect(created.map((m) => m.constructor.name)).toEqual(valid.map((n) => CLASS[n]));
        if (valid.length === 0) {
          expect(result.status).toBe(EvalStatus.ERROR);
          expect(result.metadata).toEqual({ error: "No valid metrics to evaluate" });
        } else {
          expect(result.scores.map((s) => s.criterion)).toEqual(valid);
        }
      }),
    );
  });

  it("builds gpt-4o-mini metrics with per-metric thresholds and a RAGAS-shaped test case", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.dictionary(known, threshold),
        threshold,
        fc.option(fc.string(), { nil: null }),
        async (metricThresholds, passThreshold, expected) => {
          resetFake();
          const c = new EvalCase({ input_text: "q", expected_output: expected, context: ["x"] });
          await new RagasEvaluator({ metricThresholds, passThreshold }).evaluate(c, "a");
          for (const [i, name] of _ALL_METRIC_NAMES.entries()) {
            expect(created[i]?.options).toMatchObject({
              model: "gpt-4o-mini",
              threshold: metricThresholds[name] ?? passThreshold,
              showIndicator: false,
            });
            expect((created[i]?.testCase as LLMTestCase | undefined)?.params).toEqual({
              input: "q",
              actualOutput: "a",
              expectedOutput: expected ?? "",
              retrievalContext: ["x"],
            });
          }
        },
      ),
    );
  });

  it("scores: NaN or null become 0, metadata carries the metric threshold, overall uses passThreshold", async () => {
    const raw = fc.oneof(score, fc.constant(Number.NaN), fc.constant(null));
    await fc.assert(
      fc.asyncProperty(
        fc.tuple(raw, raw, raw, raw),
        fc.dictionary(known, threshold),
        threshold,
        async (raws, metricThresholds, passThreshold) => {
          resetFake();
          for (const [i, name] of _ALL_METRIC_NAMES.entries()) {
            outcomes.set(CLASS[name] as string, { score: raws[i] });
          }
          const result = await new RagasEvaluator({ metricThresholds, passThreshold }).evaluate(
            withContext,
            "a",
          );
          expect(result.scores.map((s) => s.toDict())).toEqual(
            _ALL_METRIC_NAMES.map((name, i) => {
              const r = raws[i];
              const value = r === null || r === undefined || Number.isNaN(r) ? 0 : r;
              return {
                criterion: name,
                score: value,
                // computeOverall(passThreshold) overwrites the per-metric verdict.
                passed: value >= passThreshold,
                reasoning: "",
                metadata: {
                  ragas_metric: name,
                  threshold: metricThresholds[name] ?? passThreshold,
                },
              };
            }),
          );
          expect(result.overall_passed).toBe(result.scores.every((s) => s.passed));
        },
      ),
    );
  });

  it("returns an ERROR result when a metric throws", async () => {
    await fc.assert(
      fc.asyncProperty(known, fc.string(), async (name, message) => {
        resetFake();
        outcomes.set(CLASS[name] as string, new Error(message));
        const result = await new RagasEvaluator().evaluate(withContext, "a");
        expect(result.status).toBe(EvalStatus.ERROR);
        expect(result.metadata).toEqual({ error: message });
        expect(result.scores).toEqual([]);
      }),
    );
  });

  it("warns when the context is empty", async () => {
    const logs = captureLogs({ logger: "continuum.evaluation.ragas_eval" });
    await new RagasEvaluator().evaluate(new EvalCase({ input_text: "q" }), "a");
    expect(logs.records.map((r) => r.getMessage())).toEqual([
      "RagasEvaluator: EvalCase.context is empty — RAGAS metrics will be unreliable without retrieved documents.",
    ]);
  });
});
