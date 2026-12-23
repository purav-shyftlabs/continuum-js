// TS-only: maps LLMConfig.reasoningEffort onto Anthropic extended thinking.
import { getLogger } from "@shyftlabs/continuum-core";
import type { ReasoningEffort } from "@shyftlabs/continuum-llm";

const logger = getLogger("continuum.llm.providers.anthropic_provider");

/**
 * `budget_tokens` per effort, for models that take a fixed thinking budget (Claude 3.7 and the 4.0
 * / 4.1 / 4.5 releases). Newer models reject a budget and get adaptive thinking plus
 * `output_config.effort` instead (`minimal` becomes `low`, the lowest effort they accept).
 */
export const THINKING_BUDGETS: Readonly<Record<ReasoningEffort, number>> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
};

// Bare model ids that predate adaptive thinking (dated snapshots and -latest aliases included).
const BUDGET_MODEL =
  /^claude-(?:3[-.]7-sonnet(?:-\d{8}|-latest)?|(?:opus|sonnet|haiku)-4(?:-[015])?(?:-\d{8})?)$/;
// Models with no extended thinking at all: Claude 2.x, Instant and every 3.x but 3.7 Sonnet.
const NO_THINKING_MODEL = /^claude-(?:instant|2|3[-.](?!7-sonnet))/;
// Output ceilings of the budget models: Opus 4 / 4.1 stop at 32K, the others at 64K.
const MAX_OUTPUT_32K = /^claude-opus-4(?:-[01])?(?:-\d{8})?$/;

/** True if `model` (prefix already stripped) takes `thinking.budget_tokens`. */
export function usesThinkingBudget(model: string): boolean {
  return BUDGET_MODEL.test(model);
}

/** True if `model` (prefix already stripped) has no extended thinking (Claude 2 and most 3.x). */
export function lacksThinking(model: string): boolean {
  return NO_THINKING_MODEL.test(model);
}

type Dict = Record<string, unknown>;

const isToolResultTurn = (msg: Dict | undefined): boolean =>
  Array.isArray(msg?.content) &&
  (msg.content as unknown[]).some(
    (b) => b !== null && typeof b === "object" && (b as Dict).type === "tool_result",
  );

/**
 * Add thinking to built Anthropic kwargs, in place. Thinking runs with default sampling, so
 * `temperature` and `top_p` are dropped. Model ids not known to predate adaptive thinking (future
 * releases included) get adaptive thinking. Skipped (kwargs untouched) when `effort` is null, when
 * the model has no extended thinking, when the request forces a tool (thinking cannot run with a
 * forced `tool_choice`, which is also how structured output is delivered), and, on budget models,
 * in the middle of a tool loop: the replayed assistant `tool_use` turn carries no thinking block,
 * which a thinking request rejects.
 */
export function applyReasoningEffort(kwargs: Dict, effort: ReasoningEffort | null): void {
  if (effort == null) return;
  const model = kwargs.model as string;
  if (lacksThinking(model)) {
    logger.warning("Model '%s' has no extended thinking; reasoningEffort ignored.", model);
    return;
  }
  const choice = kwargs.tool_choice as Dict | undefined;
  if (choice?.type === "any" || choice?.type === "tool") {
    logger.warning(
      "Model '%s': reasoningEffort ignored because the request forces a tool call.",
      model,
    );
    return;
  }
  if (usesThinkingBudget(model)) {
    if (isToolResultTurn((kwargs.messages as Dict[]).at(-1))) return;
    const budget = THINKING_BUDGETS[effort];
    kwargs.thinking = { type: "enabled", budget_tokens: budget };
    // budget_tokens must stay below max_tokens: keep the caller's output room on top of it, up to
    // the model's output ceiling (the budget itself always fits under it).
    const maxTokens = kwargs.max_tokens as number;
    if (maxTokens <= budget) {
      const ceiling = MAX_OUTPUT_32K.test(model) ? 32_000 : 64_000;
      kwargs.max_tokens = Math.min(budget + maxTokens, ceiling);
    }
  } else {
    kwargs.thinking = { type: "adaptive" };
    kwargs.output_config = { effort: effort === "minimal" ? "low" : effort };
  }
  delete kwargs.temperature;
  delete kwargs.top_p;
}
