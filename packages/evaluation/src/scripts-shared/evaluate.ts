// RAGAS and DeepEval passes of the dataset scripts (run_ragas, run_deepeval). The two Python
// scripts differ only in the progress line: build_golden_dataset.py tags the source type and
// previews 55 characters, generate_eval_dataset.py previews 60.
import { pySlice, pyStr } from "@shyftlabs/continuum-core";
import { _loadDeepeval, DeepEvalEvaluator, type DeepEvalMetric } from "../deepeval.js";
import { pyTruthy } from "../py.js";
import { RagasEvaluator } from "../ragas.js";
import type { EvalCase, EvalResult } from "../types.js";

/** Progress-line style: `tagSource` prints `[<source_type>] ` and previews 55 chars, else 60. */
export interface ProgressStyle {
  tagSource: boolean;
}

/** `case.metadata.get(key, "")`. */
const meta = (c: EvalCase, key: string): unknown =>
  Object.hasOwn(c.metadata, key) ? c.metadata[key] : "";

function progress(tool: string, c: EvalCase, i: number, n: number, style: ProgressStyle): string {
  const src = style.tagSource ? `[${pyStr(meta(c, "source_type"))}] ` : "";
  const preview = pySlice(c.input_text, 0, style.tagSource ? 55 : 60);
  return `  [${tool}] ${src}Evaluating case ${i + 1}/${n}: ${preview}...`;
}

/** Score the cases that have context and an answer with RAGAS (throws `ImportError` when absent). */
export async function runRagas(
  cases: EvalCase[],
  metricNames: string[],
  style: ProgressStyle,
): Promise<EvalResult[]> {
  const evaluator = await RagasEvaluator.create({ metricNames });
  const results: EvalResult[] = [];
  for (const [i, c] of cases.entries()) {
    if (c.context.length === 0) {
      console.log(`  [RAGAS] Skipping case ${i + 1} — no context retrieved`);
      continue;
    }
    const answer = meta(c, "answer");
    if (!pyTruthy(answer)) {
      console.log(`  [RAGAS] Skipping case ${i + 1} — empty answer`);
      continue;
    }
    console.log(progress("RAGAS", c, i, cases.length, style));
    const result = await evaluator.evaluate(c, answer as string);
    result.metadata.case_id = c.case_id;
    result.metadata.source_type = meta(c, "source_type");
    results.push(result);
  }
  return results;
}

/** Score the cases that have an answer with DeepEval (throws `ImportError` when absent). */
export async function runDeepeval(cases: EvalCase[], style: ProgressStyle): Promise<EvalResult[]> {
  const { metrics, testCase } = await _loadDeepeval();
  const evaluator = new DeepEvalEvaluator({
    metrics: [
      new metrics.AnswerRelevancyMetric({ threshold: 0.7 }),
      new metrics.FaithfulnessMetric({ threshold: 0.7 }),
      new metrics.GEval({
        name: "TaxAccuracy",
        criteria:
          "The response should accurately describe US federal tax law concepts, cite relevant IRC sections or case law, and avoid fabricating rules, thresholds, or holdings.",
        evaluationParams: [
          testCase.SingleTurnParams.INPUT,
          testCase.SingleTurnParams.ACTUAL_OUTPUT,
        ],
        threshold: 0.7,
      }),
    ] as DeepEvalMetric[],
  });
  const results: EvalResult[] = [];
  for (const [i, c] of cases.entries()) {
    const answer = meta(c, "answer");
    if (!pyTruthy(answer)) {
      console.log(`  [DeepEval] Skipping case ${i + 1} — empty answer`);
      continue;
    }
    console.log(progress("DeepEval", c, i, cases.length, style));
    const result = await evaluator.evaluate(c, answer as string);
    result.metadata.case_id = c.case_id;
    result.metadata.source_type = meta(c, "source_type");
    results.push(result);
  }
  return results;
}

/** Run an evaluation pass, printing `[SKIP] <name> not installed: ...` on `ImportError`. */
export async function skipIfMissing<T>(name: string, run: () => Promise<T>): Promise<T | null> {
  try {
    return await run();
  } catch (e) {
    if (!(e instanceof Error) || e.name !== "ImportError") throw e;
    console.log(`[SKIP] ${name} not installed: ${e.message}`);
    return null;
  }
}
