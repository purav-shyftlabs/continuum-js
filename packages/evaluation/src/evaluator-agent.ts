// Port of continuum/evaluation/evaluator_agent.py: EvaluatorAgent, a native LLM-as-judge workflow
// agent (one LLM call per criterion), plus its JSON parsing helper and factory.
import {
  AgentConfig,
  AgentConfigurationError,
  AgentMemoryConfig,
  AgentResponse,
  type AgentRunner,
  BaseAgent,
  type BaseAgentInit,
  ResponseStatus,
  type RunContext,
  TokenUsage,
} from "@shyftlabs/continuum-agent";
import {
  getLogger,
  isPlainObject,
  locateContainer,
  logOpts,
  pyJsonDumps,
  pyLen,
  pySlice,
  pyStr,
  pyStrip,
  settings,
} from "@shyftlabs/continuum-core";
import { LLMConfig } from "@shyftlabs/continuum-llm";
import { asDict, pyFloat, pyGet, pyTruthy, pyTypeName } from "./py.js";
import { CriterionScore, EvalCase, EvalResult, EvalStatus } from "./types.js";

const logger = getLogger("continuum.evaluation.evaluator_agent");

/** Memory settings forced on every judge: no memory search or storage. */
export const _NO_MEMORY: AgentMemoryConfig = new AgentMemoryConfig({
  searchMemories: false,
  storeMemories: false,
});
/** Agent config forced on every judge: no session logging. */
export const _NO_SESSION: AgentConfig = new AgentConfig({ logToSession: false });

/** Default judge system instructions (verbatim from Python). */
export const _DEFAULT_JUDGE_INSTRUCTIONS: string =
  "You are an objective, impartial evaluator. " +
  "For the given criterion you will receive the user input, the agent response, " +
  "and optionally the expected output and retrieved context.\n\n" +
  "Respond ONLY with valid JSON in exactly this format:\n" +
  '{"score": <float 0.0–1.0>, "passed": <true|false>, "reasoning": "<one sentence>"}\n\n' +
  "Scoring guide:\n" +
  "  1.0 — fully correct, complete, and satisfies the criterion\n" +
  "  0.7 – 0.9 — mostly correct, minor issues\n" +
  "  0.4 – 0.6 — partially correct, notable gaps\n" +
  "  0.0 – 0.3 — incorrect or fails the criterion\n" +
  "Do not include any text outside the JSON object.";

/** The part of an LLM client the judge calls (`LLMClient.chat`). */
export interface JudgeLLMClient {
  chat(
    messages: Record<string, unknown>[],
    options: { config: LLMConfig; autoSession: boolean },
  ): Promise<{
    content?: string | null;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | null;
  }>;
}

/** Constructor fields of {@link EvaluatorAgent}. */
export interface EvaluatorAgentInit extends BaseAgentInit {
  /** Criterion labels to evaluate (default `["correctness", "helpfulness"]`). */
  criteria?: string[];
  /** Score in [0, 1] at or above which a criterion passes (default 0.7). */
  passThreshold?: number;
  /** LLM model for judging; defaults to `settings.defaultLlmModel`. */
  judgeModel?: string | null;
  /** Temperature for the judge call; 0.0 keeps scoring deterministic, null omits it. */
  judgeTemperature?: number | null;
  /** Per-criterion rubric overrides of the default criterion description. */
  rubrics?: Record<string, string>;
}

/** Raised when an LLM response cannot be parsed as valid evaluation JSON. */
export class _ParseError extends Error {
  static {
    _ParseError.prototype.name = "_ParseError";
  }
}

/**
 * Parse a JSON object from an LLM response: strict JSON first, then the first `{...}` block of a
 * free-text response. Throws {@link _ParseError} when no JSON object can be extracted, so callers
 * can tell a parse failure from a genuine score of 0.
 */
export function _parseJsonResponse(text: string): Record<string, unknown> {
  const t = pyStrip(text);
  const tryParse = (s: string): Record<string, unknown> | null => {
    try {
      const v: unknown = JSON.parse(s);
      return isPlainObject(v) ? v : null;
    } catch {
      return null;
    }
  };
  const whole = tryParse(t);
  if (whole) return whole;
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start !== -1 && end !== -1 && end > start) {
    const block = tryParse(t.slice(start, end + 1));
    if (block) return block;
  }
  throw new _ParseError(
    `Could not extract valid JSON from LLM response (length=${pyLen(t)}). ` +
      `Preview: ${pySlice(t, 0, 200)}`,
  );
}

/** `sep.join(items)`: Python's TypeError for a non-str item. */
function joinStr(sep: string, items: unknown[]): string {
  items.forEach((v, i) => {
    if (typeof v !== "string") {
      throw new TypeError(`sequence item ${i}: expected str instance, ${pyTypeName(v)} found`);
    }
  });
  return items.join(sep);
}

/**
 * LLM-as-judge evaluator agent. Runs one LLM call per criterion and aggregates the scores into an
 * EvalResult. Usable directly (`evaluate`) or as a workflow agent through `execute()`.
 */
export class EvaluatorAgent extends BaseAgent {
  criteria: string[];
  passThreshold: number;
  judgeModel: string | null;
  judgeTemperature: number | null;
  rubrics: Record<string, string>;

  constructor(init: EvaluatorAgentInit) {
    super(init);
    this.criteria = init.criteria ?? ["correctness", "helpfulness"];
    this.passThreshold = init.passThreshold ?? 0.7;
    this.judgeModel = init.judgeModel ?? null;
    this.judgeTemperature = init.judgeTemperature === undefined ? 0.0 : init.judgeTemperature;
    this.rubrics = init.rubrics ?? {};
    // No memory / session overhead on the judge.
    this.memoryConfig = _NO_MEMORY;
    this.config = _NO_SESSION;
    if (!this.instructions) this.instructions = _DEFAULT_JUDGE_INSTRUCTIONS;
  }

  // parity: Python's __post_init__ replaces BaseAgent's, so only the name is checked and the
  // security posture warning does not run.
  protected override validate(): void {
    if (!this.name) throw new AgentConfigurationError("Agent name is required");
  }

  protected override checkSecurityPosture(): void {}

  /**
   * Workflow entry point. `inputText` is a JSON string `{"case": <EvalCase.toDict()>,
   * "agent_response": "<text>"}`; invalid JSON is evaluated as both the case input and the
   * response. The response content is the JSON-serialised EvalResult.
   */
  async execute(
    inputText: string,
    _runner: AgentRunner,
    _context: RunContext,
  ): Promise<AgentResponse> {
    let parsed: unknown;
    let ok = true;
    try {
      parsed = JSON.parse(inputText);
    } catch {
      ok = false;
    }
    let evalCase: EvalCase;
    let responseText: string;
    if (ok) {
      // A non-object payload raises like Python's AttributeError on `.get` (not the fallback).
      const payload = asDict(parsed);
      evalCase = EvalCase.fromDict(pyGet(payload, "case", {}));
      responseText = pyGet(payload, "agent_response", "") as string;
    } else {
      evalCase = new EvalCase({ input_text: inputText });
      responseText = inputText;
    }

    const result = await this.evaluate(evalCase, responseText);
    const usage = (result.metadata._usage as TokenUsage | undefined) ?? new TokenUsage();
    delete result.metadata._usage;

    return new AgentResponse({
      content: pyJsonDumps(result.toDict()),
      agentName: this.name,
      status: result.status !== EvalStatus.ERROR ? ResponseStatus.SUCCESS : ResponseStatus.ERROR,
      usage,
      runArtifacts: { eval_result: result.toDict() },
    });
  }

  /** Score `agentResponseText` against every criterion (sequentially, in order) for `evalCase`. */
  async evaluate(evalCase: EvalCase, agentResponseText: string): Promise<EvalResult> {
    const t0 = performance.now();
    const llmClient = locateContainer().llmClient as JudgeLLMClient;
    let totalUsage = new TokenUsage();
    const scores: CriterionScore[] = [];
    for (const criterion of this.criteria) {
      const [score, usage] = await this._judgeCriterion(
        criterion,
        evalCase,
        agentResponseText,
        llmClient,
      );
      scores.push(score);
      totalUsage = totalUsage.add(usage);
    }
    const result = new EvalResult({
      scores,
      evaluator_name: this.name,
      case_id: evalCase.case_id,
      agent_response: agentResponseText,
      latency_ms: Math.trunc(performance.now() - t0),
      status: EvalStatus.PASSED,
      metadata: { _usage: totalUsage },
    });
    result.computeOverall(this.passThreshold);
    return result;
  }

  /** Run one LLM call to score a single criterion. Returns `[score, usage]`. */
  async _judgeCriterion(
    criterion: string,
    evalCase: EvalCase,
    agentResponseText: string,
    llmClient: JudgeLLMClient,
  ): Promise<[CriterionScore, TokenUsage]> {
    const model = this.judgeModel || settings.defaultLlmModel;
    const rubric = pyGet(
      this.rubrics,
      criterion,
      `Evaluate whether the response satisfies the criterion: '${criterion}'.`,
    );
    const parts = [
      `Criterion: ${criterion}`,
      `Rubric: ${pyStr(rubric)}`,
      `User input:\n${pyStr(evalCase.input_text)}`,
      `Agent response:\n${pyStr(agentResponseText)}`,
    ];
    if (pyTruthy(evalCase.expected_output)) {
      parts.push(`Expected output:\n${pyStr(evalCase.expected_output)}`);
    }
    if (evalCase.context.length > 0) {
      parts.push(`Retrieved context:\n${joinStr("\n---\n", evalCase.context)}`);
    }
    const messages = [
      { role: "system", content: this.instructions },
      { role: "user", content: parts.join("\n\n") },
    ];

    try {
      const llmResponse = await llmClient.chat(messages, {
        config: new LLMConfig({ model, temperature: this.judgeTemperature, maxTokens: 300 }),
        autoSession: false,
      });
      const u = llmResponse.usage;
      const usage = u
        ? new TokenUsage({
            promptTokens: u.prompt_tokens || 0,
            completionTokens: u.completion_tokens || 0,
            totalTokens: u.total_tokens || 0,
          })
        : new TokenUsage();

      const content = llmResponse.content || "";
      let raw: Record<string, unknown>;
      try {
        raw = _parseJsonResponse(content);
      } catch (e) {
        if (!(e instanceof _ParseError)) throw e;
        // Distinguish a parse failure from a genuine zero score.
        logger.warning(
          "EvaluatorAgent '%s': criterion '%s' JSON parse failed: %s",
          this.name,
          criterion,
          e,
        );
        const score = new CriterionScore({
          criterion,
          score: 0.0,
          passed: false,
          reasoning: `JSON parse error: ${e.message}`,
          metadata: { error: "json_parse_failure", raw_response: pySlice(content, 0, 500) },
        });
        return [score, usage];
      }

      // Python max(0.0, min(1.0, x)): NaN compares false and becomes 1.0 (Math.min keeps NaN).
      const x = pyFloat(pyGet(raw, "score", 0.0));
      // biome-ignore lint/complexity/useMathMinMax: Math.min(1, NaN) is NaN, Python's min is 1.0
      const capped = x < 1.0 ? x : 1.0;
      // biome-ignore lint/complexity/useMathMinMax: same Python max semantics
      const scoreVal = capped > 0.0 ? capped : 0.0;
      const passed = pyTruthy(pyGet(raw, "passed", scoreVal >= this.passThreshold));
      const score = new CriterionScore({
        criterion,
        score: scoreVal,
        passed,
        reasoning: pyStr(pyGet(raw, "reasoning", "")),
      });
      return [score, usage];
    } catch (e) {
      logger.warning(
        "EvaluatorAgent '%s': criterion '%s' failed: %s",
        this.name,
        criterion,
        e,
        logOpts({ excInfo: e }),
      );
      const score = new CriterionScore({
        criterion,
        score: 0.0,
        passed: false,
        reasoning: `Evaluation error: ${pyStr(e)}`,
        metadata: { error: pyStr(e) },
      });
      return [score, new TokenUsage()];
    }
  }

  /** Dictionary form: the BaseAgent fields plus the judge settings. */
  override toDict(): Record<string, unknown> {
    return {
      ...super.toDict(),
      criteria: this.criteria,
      pass_threshold: this.passThreshold,
      judge_model: this.judgeModel,
      judge_temperature: this.judgeTemperature,
      rubrics: this.rubrics,
      workflow_type: "evaluator",
    };
  }
}

/** Options of {@link createEvaluatorAgent}. */
export interface CreateEvaluatorAgentOptions {
  passThreshold?: number;
  judgeModel?: string | null;
  judgeTemperature?: number | null;
  rubrics?: Record<string, string> | null;
}

/**
 * Factory for EvaluatorAgent.
 *
 * @param name Agent name.
 * @param criteria Criterion labels (e.g. `["correctness", "safety"]`).
 * @param options passThreshold (default 0.7), judgeModel (default `settings.defaultLlmModel`),
 *   judgeTemperature (default 0.0; null omits it), rubrics (per-criterion overrides).
 */
export function createEvaluatorAgent(
  name: string,
  criteria: string[],
  options: CreateEvaluatorAgentOptions = {},
): EvaluatorAgent {
  return new EvaluatorAgent({
    name,
    criteria,
    passThreshold: options.passThreshold ?? 0.7,
    judgeModel: options.judgeModel ?? null,
    judgeTemperature: options.judgeTemperature === undefined ? 0.0 : options.judgeTemperature,
    rubrics: options.rubrics || {},
  });
}
