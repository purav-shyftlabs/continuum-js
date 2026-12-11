// Port of continuum/evaluation/deepeval_eval.py: DeepEvalEvaluator (subpath
// @shyftlabs/continuum-evaluation/deepeval). deepeval is an optional peer loaded on first use.
import { getLogger } from "@shyftlabs/continuum-core";
import { pyError } from "./py.js";
import { CriterionScore, type EvalCase, EvalResult, EvalStatus } from "./types.js";

const logger = getLogger("continuum.evaluation.deepeval_eval");

/** The slice of the deepeval module Continuum uses. */
export type DeepevalModule = typeof import("deepeval");

/** Loads deepeval, or throws `ImportError` naming the npm install command. */
export async function _loadDeepeval(): Promise<DeepevalModule> {
  try {
    return await import("deepeval");
  } catch (e) {
    throw Object.assign(
      pyError("ImportError", "deepeval is not installed.\nInstall it with:  npm install deepeval"),
      { cause: e },
    );
  }
}

/** Throws `ImportError` when deepeval is not installed. */
export async function _requireDeepeval(): Promise<void> {
  await _loadDeepeval();
}

/** The structural shape of a deepeval metric instance (`BaseMetric`). */
export interface DeepEvalMetric {
  name?: string;
  threshold?: number | null;
  score?: number | null;
  success?: boolean;
  reason?: string | null;
  showIndicator?: boolean;
  measure(testCase: unknown): Promise<unknown>;
}

/** Constructor options of {@link DeepEvalEvaluator}. */
export interface DeepEvalEvaluatorInit {
  /** deepeval metric instances to run. */
  metrics?: DeepEvalMetric[];
  /** Identifier used in EvalResult.evaluator_name (default "deepeval-evaluator"). */
  name?: string;
}

/** `str(exc)`. */
export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Evaluator backed by deepeval metrics.
 *
 * Runs each metric's `measure()` in turn (Python wraps deepeval's synchronous evaluate() in an
 * executor). Any metric failure makes the whole result an ERROR, as in Python.
 *
 * metrics: list of deepeval BaseMetric instances to run. name: identifier used in
 * EvalResult.evaluator_name.
 */
export class DeepEvalEvaluator {
  metrics: DeepEvalMetric[];
  name: string;

  constructor({ metrics = [], name = "deepeval-evaluator" }: DeepEvalEvaluatorInit = {}) {
    this.metrics = metrics;
    this.name = name;
  }

  /** Construct after checking that deepeval is installed (Python's `__post_init__`). */
  static async create(init: DeepEvalEvaluatorInit = {}): Promise<DeepEvalEvaluator> {
    await _requireDeepeval();
    return new DeepEvalEvaluator(init);
  }

  /**
   * Run all deepeval metrics against the case and response.
   *
   * Returns an EvalResult with one CriterionScore per metric, in configured order.
   */
  async evaluate(evalCase: EvalCase, agentResponseText: string): Promise<EvalResult> {
    const { LLMTestCase } = await _loadDeepeval();
    const t0 = performance.now();
    const testCase = new LLMTestCase({
      input: evalCase.input_text,
      actualOutput: agentResponseText,
      expectedOutput: evalCase.expected_output ?? undefined,
      retrievalContext: evalCase.context.length ? evalCase.context : undefined,
    });

    try {
      for (const metric of this.metrics) {
        // Python silences the progress indicator through DisplayConfig(show_indicator=False).
        metric.showIndicator = false;
        await metric.measure(testCase);
      }
    } catch (e) {
      logger.error("DeepEvalEvaluator: deepeval.evaluate() failed: %s", errorText(e));
      return new EvalResult({
        status: EvalStatus.ERROR,
        evaluator_name: this.name,
        case_id: evalCase.case_id,
        agent_response: agentResponseText,
        latency_ms: Math.trunc(performance.now() - t0),
        metadata: { error: errorText(e) },
      });
    }

    // Parity exception (SPIKE-2 finding 1): the criterion is the metric's display name and the
    // scores are the real ones; Python's name lookup misses and falls back to score 0.
    const scores = this.metrics.map((metric) => {
      const threshold = metric.threshold;
      return new CriterionScore({
        criterion: metric.name ?? metric.constructor.name,
        score: Number(metric.score ?? 0),
        passed: Boolean(metric.success),
        reasoning: String(metric.reason ?? ""),
        metadata: threshold === null || threshold === undefined ? {} : { threshold },
      });
    });

    const result = new EvalResult({
      scores,
      evaluator_name: this.name,
      case_id: evalCase.case_id,
      agent_response: agentResponseText,
      latency_ms: Math.trunc(performance.now() - t0),
      status: EvalStatus.PASSED,
    });
    result.computeOverall();
    return result;
  }
}
