// TS-only: opt-in live runs of DeepEvalEvaluator and RagasEvaluator on the real deepeval package
// (judge gpt-4o-mini). Skipped unless OPENAI_API_KEY is set; credential failures skip.
//
//   OPENAI_API_KEY=... pnpm exec vitest run --project integration packages/evaluation
import { skipOnApiError } from "@shyftlabs/continuum-test-utils";
import { describe, expect, it, vi } from "vitest";
import { DeepEvalEvaluator } from "../../src/deepeval.js";
import { RagasEvaluator } from "../../src/ragas.js";
import { EvalCase, EvalStatus } from "../../src/types.js";

const evalCase = new EvalCase({
  input_text: "What is the capital of France?",
  expected_output: "Paris",
  context: ["France is a country in Europe. Its capital is Paris."],
});

describe.skipIf(!process.env.OPENAI_API_KEY)("evaluators live", () => {
  it(
    "DeepEvalEvaluator scores AnswerRelevancyMetric",
    skipOnApiError(async () => {
      vi.stubEnv("DEEPEVAL_TELEMETRY_OPT_OUT", "1");
      const { metrics } = await import("deepeval");
      const evaluator = await DeepEvalEvaluator.create({
        metrics: [new metrics.AnswerRelevancyMetric({ threshold: 0.7, model: "gpt-4o-mini" })],
      });
      const result = await evaluator.evaluate(evalCase, "The capital of France is Paris.");
      if (result.status === EvalStatus.ERROR) throw new Error(String(result.metadata.error));
      expect(result.scores.map((s) => s.criterion)).toEqual(["Answer Relevancy"]);
      expect(result.scores[0]?.score).toBeGreaterThanOrEqual(0);
      expect(result.scores[0]?.score).toBeLessThanOrEqual(1);
    }),
  );

  it(
    "RagasEvaluator scores faithfulness",
    skipOnApiError(async () => {
      vi.stubEnv("DEEPEVAL_TELEMETRY_OPT_OUT", "1");
      const evaluator = await RagasEvaluator.create({ metricNames: ["faithfulness"] });
      const result = await evaluator.evaluate(evalCase, "The capital of France is Paris.");
      if (result.status === EvalStatus.ERROR) throw new Error(String(result.metadata.error));
      expect(result.scores.map((s) => s.criterion)).toEqual(["faithfulness"]);
      expect(result.scores[0]?.metadata).toEqual({ ragas_metric: "faithfulness", threshold: 0.7 });
    }),
  );
});
