// Port of continuum/evaluation/ragas_eval.py: RagasEvaluator (subpath @shyftlabs/continuum-evaluation/ragas).
// RAGAS has no JS port, so the four RAGAS metrics are reimplemented on the deepeval TS metrics
// (spec 07 §4 item 16); scores differ numerically from Python RAGAS.
import { getLogger } from "@shyftlabs/continuum-core";
import { _loadDeepeval, type DeepEvalMetric, type DeepevalModule, errorText } from "./deepeval.js";
import { CriterionScore, type EvalCase, EvalResult, EvalStatus } from "./types.js";

const logger = getLogger("continuum.evaluation.ragas_eval");

/** The supported RAGAS metric names, in default order. */
export const _ALL_METRIC_NAMES: readonly string[] = [
  "faithfulness",
  "answer_relevancy",
  "context_precision",
  "context_recall",
];

const DEEPEVAL_CLASS = {
  faithfulness: "FaithfulnessMetric",
  answer_relevancy: "AnswerRelevancyMetric",
  context_precision: "ContextualPrecisionMetric",
  context_recall: "ContextualRecallMetric",
} as const;

/** Throws `ImportError` when deepeval (the TS backend of the RAGAS metrics) is not installed. */
export async function _requireRagas(): Promise<void> {
  await _loadDeepeval();
}

/**
 * Build the deepeval metric standing in for each known RAGAS name (judge gpt-4o-mini), as
 * `[ragasName, metric]` pairs; unknown names are logged and skipped.
 */
export function _buildMetrics(
  deepeval: DeepevalModule,
  metricNames: readonly string[],
  thresholdFor: (name: string) => number,
): [string, DeepEvalMetric][] {
  const resolved: [string, DeepEvalMetric][] = [];
  for (const name of metricNames) {
    if (!Object.hasOwn(DEEPEVAL_CLASS, name)) {
      logger.warning("RagasEvaluator: unknown metric '%s', skipping", name);
      continue;
    }
    const Metric = deepeval.metrics[DEEPEVAL_CLASS[name as keyof typeof DEEPEVAL_CLASS]];
    const options = { model: "gpt-4o-mini", threshold: thresholdFor(name), showIndicator: false };
    resolved.push([name, new Metric(options)]);
  }
  return resolved;
}

/** Constructor options of {@link RagasEvaluator}. */
export interface RagasEvaluatorInit {
  /** RAGAS metric names to evaluate (default: all four). */
  metricNames?: string[];
  /** Identifier used in EvalResult.evaluator_name (default "ragas-evaluator"). */
  name?: string;
  /** Score at or above which a metric passes (default 0.7). */
  passThreshold?: number;
  /** Per-metric thresholds overriding passThreshold. */
  metricThresholds?: Record<string, number>;
  /** Ignored (kept for API compatibility; the LLM is built internally). */
  ragasLlm?: unknown;
  /** Ignored (kept for API compatibility). */
  ragasEmbeddings?: unknown;
}

/**
 * Evaluator backed by RAGAS metrics.
 *
 * Only useful when EvalCase.context is populated with retrieved documents. Needs OPENAI_API_KEY.
 */
export class RagasEvaluator {
  metricNames: string[];
  name: string;
  passThreshold: number;
  metricThresholds: Record<string, number>;
  ragasLlm: unknown;
  ragasEmbeddings: unknown;

  constructor(init: RagasEvaluatorInit = {}) {
    this.metricNames = init.metricNames ?? [..._ALL_METRIC_NAMES];
    this.name = init.name ?? "ragas-evaluator";
    this.passThreshold = init.passThreshold ?? 0.7;
    this.metricThresholds = init.metricThresholds ?? {};
    this.ragasLlm = init.ragasLlm ?? null;
    this.ragasEmbeddings = init.ragasEmbeddings ?? null;
  }

  /** Construct after checking that the backend is installed (Python's `__post_init__`). */
  static async create(init: RagasEvaluatorInit = {}): Promise<RagasEvaluator> {
    await _requireRagas();
    return new RagasEvaluator(init);
  }

  /** Run the RAGAS metrics against the case and response: one CriterionScore per metric. */
  async evaluate(evalCase: EvalCase, agentResponseText: string): Promise<EvalResult> {
    const deepeval = await _loadDeepeval();
    const t0 = performance.now();
    const base = {
      status: EvalStatus.ERROR,
      evaluator_name: this.name,
      case_id: evalCase.case_id,
      agent_response: agentResponseText,
    };

    if (evalCase.context.length === 0) {
      logger.warning(
        "RagasEvaluator: EvalCase.context is empty — RAGAS metrics will be unreliable without retrieved documents.",
      );
    }

    // deepeval reads the key from the environment itself.
    if (!globalThis.process?.env?.OPENAI_API_KEY) {
      return new EvalResult({ ...base, metadata: { error: "OPENAI_API_KEY not set" } });
    }

    const thresholdFor = (name: string): number =>
      Object.hasOwn(this.metricThresholds, name)
        ? (this.metricThresholds[name] as number)
        : this.passThreshold;
    const metrics = _buildMetrics(deepeval, this.metricNames, thresholdFor);
    if (metrics.length === 0) {
      return new EvalResult({ ...base, metadata: { error: "No valid metrics to evaluate" } });
    }

    const testCase = new deepeval.LLMTestCase({
      input: evalCase.input_text,
      actualOutput: agentResponseText,
      expectedOutput: evalCase.expected_output ?? "",
      retrievalContext: evalCase.context,
    });
    try {
      for (const [, metric] of metrics) await metric.measure(testCase);
    } catch (e) {
      logger.error("RagasEvaluator: ragas.evaluate() failed: %s", errorText(e));
      return new EvalResult({
        ...base,
        latency_ms: Math.trunc(performance.now() - t0),
        metadata: { error: errorText(e) },
      });
    }

    const scores = metrics.map(([name, metric]) => {
      const raw = metric.score;
      const score = raw === null || raw === undefined || Number.isNaN(raw) ? 0 : Number(raw);
      const threshold = thresholdFor(name);
      return new CriterionScore({
        criterion: name,
        score,
        passed: score >= threshold,
        reasoning: "",
        metadata: { ragas_metric: name, threshold },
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
    result.computeOverall(this.passThreshold);
    return result;
  }
}
