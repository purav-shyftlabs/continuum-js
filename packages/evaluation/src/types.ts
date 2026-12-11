// Port of continuum/evaluation/types.py: EvalCase, CriterionScore, EvalResult, EvalStatus.
// Fields keep their snake_case names: these objects are written to Langfuse and JSON files that
// Python also reads (spec 07 §3.7).
import { pyIsoformat, pyRepr } from "@shyftlabs/continuum-core";
import { asDict, hex12, pyError, pyFsum, pyGet, pyTypeName } from "./py.js";

/** Outcome of an evaluation. */
export const EvalStatus = {
  PASSED: "passed",
  FAILED: "failed",
  SKIPPED: "skipped",
  ERROR: "error",
} as const;
/** One of the {@link EvalStatus} values. */
export type EvalStatus = (typeof EvalStatus)[keyof typeof EvalStatus];

const STATUSES: readonly unknown[] = Object.values(EvalStatus);

/** `EvalStatus(value)`: throws Python's `ValueError` for an unknown value. */
function toStatus(value: unknown): EvalStatus {
  if (STATUSES.includes(value)) return value as EvalStatus;
  throw pyError("ValueError", `${pyRepr(value)} is not a valid EvalStatus`);
}

/** Constructor fields of {@link EvalCase}. */
export interface EvalCaseInit {
  input_text: string;
  expected_output?: string | null;
  /** A single string is coerced to a one-item list. */
  context?: string[] | string;
  metadata?: Record<string, unknown>;
  case_id?: string;
}

/**
 * A single evaluation test case.
 *
 * input_text: the user question / prompt sent to the agent. expected_output: optional
 * gold-standard reference answer. context: retrieved document chunks (required for RAGAS metrics,
 * optional for generation-only evaluation). metadata: arbitrary key-value pairs. case_id: stable
 * identifier, auto-generated if not provided.
 */
export class EvalCase {
  input_text: string;
  expected_output: string | null;
  context: string[];
  metadata: Record<string, unknown>;
  case_id: string;

  constructor(init: EvalCaseInit) {
    this.input_text = init.input_text;
    this.expected_output = init.expected_output ?? null;
    const context: unknown = init.context === undefined ? [] : init.context;
    if (typeof context === "string") this.context = [context];
    else if (Array.isArray(context)) this.context = context;
    else {
      throw new TypeError(`EvalCase.context must be a list of strings, got ${pyTypeName(context)}`);
    }
    this.metadata = init.metadata ?? {};
    this.case_id = init.case_id ?? `case_${hex12()}`;
  }

  /** Dictionary form (key order as Python). */
  toDict(): Record<string, unknown> {
    return {
      case_id: this.case_id,
      input_text: this.input_text,
      expected_output: this.expected_output,
      context: this.context,
      metadata: this.metadata,
    };
  }

  /** Build from a dict; missing keys take the defaults. */
  static fromDict(data: unknown): EvalCase {
    const d = asDict(data);
    return new EvalCase({
      input_text: pyGet(d, "input_text", "") as string,
      expected_output: pyGet(d, "expected_output", null) as string | null,
      context: pyGet(d, "context", []) as string[],
      metadata: pyGet(d, "metadata", {}) as Record<string, unknown>,
      case_id: pyGet(d, "case_id", `case_${hex12()}`) as string,
    });
  }
}

/** Constructor fields of {@link CriterionScore}. */
export interface CriterionScoreInit {
  criterion: string;
  score: number;
  passed: boolean;
  reasoning?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Score for a single evaluation criterion.
 *
 * criterion: label such as "correctness". score: value in [0.0, 1.0]. passed: true when score >=
 * the configured pass_threshold. reasoning: verbatim LLM explanation. metadata: provider extras.
 */
export class CriterionScore {
  criterion: string;
  score: number;
  passed: boolean;
  reasoning: string;
  metadata: Record<string, unknown>;

  constructor(init: CriterionScoreInit) {
    this.criterion = init.criterion;
    this.score = init.score;
    this.passed = init.passed;
    this.reasoning = init.reasoning ?? "";
    this.metadata = init.metadata ?? {};
  }

  /** Dictionary form (key order as Python). */
  toDict(): Record<string, unknown> {
    return {
      criterion: this.criterion,
      score: this.score,
      passed: this.passed,
      reasoning: this.reasoning,
      metadata: this.metadata,
    };
  }
}

/** Constructor fields of {@link EvalResult}. */
export interface EvalResultInit {
  scores?: CriterionScore[];
  overall_score?: number | null;
  overall_passed?: boolean;
  status?: EvalStatus;
  evaluator_name?: string;
  case_id?: string;
  agent_response?: string;
  latency_ms?: number;
  langfuse_trace_id?: string | null;
  created_at?: Date;
  metadata?: Record<string, unknown>;
}

/**
 * Aggregate result for one EvalCase evaluated by one evaluator: the per-criterion scores, their
 * mean (`overall_score`, null when there are none), `overall_passed` (true only when every
 * criterion passes), the status, the judged response, latency and a UTC timestamp.
 */
export class EvalResult {
  scores: CriterionScore[];
  overall_score: number | null;
  overall_passed: boolean;
  status: EvalStatus;
  evaluator_name: string;
  case_id: string;
  agent_response: string;
  latency_ms: number;
  langfuse_trace_id: string | null;
  created_at: Date;
  metadata: Record<string, unknown>;

  constructor(init: EvalResultInit = {}) {
    this.scores = init.scores ?? [];
    this.overall_score = init.overall_score ?? null;
    this.overall_passed = init.overall_passed ?? false;
    this.status = init.status ?? EvalStatus.SKIPPED;
    this.evaluator_name = init.evaluator_name ?? "";
    this.case_id = init.case_id ?? "";
    this.agent_response = init.agent_response ?? "";
    this.latency_ms = init.latency_ms ?? 0;
    this.langfuse_trace_id = init.langfuse_trace_id ?? null;
    this.created_at = init.created_at ?? new Date();
    this.metadata = init.metadata ?? {};
  }

  /**
   * Recompute overall_score and overall_passed from the scores in place. Every criterion's
   * `passed` is overwritten by `score >= passThreshold`; status becomes PASSED or FAILED, or
   * SKIPPED when there are no scores.
   */
  computeOverall(passThreshold = 0.7): void {
    if (this.scores.length === 0) {
      this.overall_score = null;
      this.overall_passed = false;
      this.status = EvalStatus.SKIPPED;
      return;
    }
    this.overall_score = pyFsum(this.scores.map((s) => s.score)) / this.scores.length;
    for (const s of this.scores) s.passed = s.score >= passThreshold;
    this.overall_passed = this.scores.every((s) => s.passed);
    this.status = this.overall_passed ? EvalStatus.PASSED : EvalStatus.FAILED;
  }

  /** Dictionary form (key order as Python); metadata keys starting with "_" are dropped. */
  toDict(): Record<string, unknown> {
    return {
      case_id: this.case_id,
      evaluator_name: this.evaluator_name,
      overall_score: this.overall_score,
      overall_passed: this.overall_passed,
      status: this.status,
      scores: this.scores.map((s) => s.toDict()),
      agent_response: this.agent_response,
      latency_ms: this.latency_ms,
      langfuse_trace_id: this.langfuse_trace_id,
      created_at: pyIsoformat(this.created_at.getTime() * 1000),
      metadata: Object.fromEntries(
        Object.entries(this.metadata).filter(([k]) => !k.startsWith("_")),
      ),
    };
  }

  /** Build from a dict. `created_at` is not restored: the result gets a new timestamp. */
  static fromDict(data: unknown): EvalResult {
    const d = asDict(data);
    const need = (s: Record<string, unknown>, k: string): unknown => {
      if (!Object.hasOwn(s, k)) throw pyError("KeyError", pyRepr(k));
      return s[k];
    };
    const scores = (pyGet(d, "scores", []) as unknown[]).map((raw) => {
      const s = asDict(raw);
      return new CriterionScore({
        criterion: need(s, "criterion") as string,
        score: need(s, "score") as number,
        passed: need(s, "passed") as boolean,
        reasoning: pyGet(s, "reasoning", "") as string,
        metadata: pyGet(s, "metadata", {}) as Record<string, unknown>,
      });
    });
    return new EvalResult({
      scores,
      overall_score: pyGet(d, "overall_score", null) as number | null,
      overall_passed: pyGet(d, "overall_passed", false) as boolean,
      status: toStatus(pyGet(d, "status", EvalStatus.SKIPPED)),
      evaluator_name: pyGet(d, "evaluator_name", "") as string,
      case_id: pyGet(d, "case_id", "") as string,
      agent_response: pyGet(d, "agent_response", "") as string,
      latency_ms: pyGet(d, "latency_ms", 0) as number,
      langfuse_trace_id: pyGet(d, "langfuse_trace_id", null) as string | null,
      metadata: pyGet(d, "metadata", {}) as Record<string, unknown>,
    });
  }
}
