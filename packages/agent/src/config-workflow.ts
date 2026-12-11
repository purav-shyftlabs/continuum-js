// Port of continuum/agent/config.py (part 2): workflow configs, RouterConfig and the LLM_ROUTE_*
// env overrides. Wire keys stay snake_case (toDict).
import { pyFloatRepr, pyStr, pyStrip, settings } from "@shyftlabs/continuum-core";
import { FailStrategy, MergeStrategy } from "./types/enums.js";
import { orDefault, pyError } from "./utils/py-compat.js";

/** Configuration for sequential agent execution. */
export class SequentialConfig {
  /** Pass full history vs just output. */
  passFullHistory: boolean;
  failStrategy: FailStrategy;
  /** `null` = no truncation. */
  pipelineContextMaxChars: number | null;

  constructor(
    init: {
      passFullHistory?: boolean;
      failStrategy?: FailStrategy;
      pipelineContextMaxChars?: number | null;
    } = {},
  ) {
    this.passFullHistory = init.passFullHistory ?? false;
    this.failStrategy = init.failStrategy ?? FailStrategy.FAIL_FAST;
    this.pipelineContextMaxChars = orDefault(init.pipelineContextMaxChars, 300);
  }

  /** Convert to dictionary. */
  toDict(): Record<string, unknown> {
    return {
      pass_full_history: this.passFullHistory,
      fail_strategy: this.failStrategy,
      pipeline_context_max_chars: this.pipelineContextMaxChars,
    };
  }
}

/** Configuration for parallel agent execution. */
export class ParallelConfig {
  mergeStrategy: MergeStrategy;
  failStrategy: FailStrategy;
  /** Overall timeout in seconds; `null` waits without a limit. */
  timeout: number | null;
  /** Model for LLM summarization. */
  summaryModel: string | null;
  /** Custom prompt for summarization. */
  summaryPrompt: string | null;
  /** Temperature of the merge call; `null` omits it. */
  summaryTemperature: number | null;

  constructor(
    init: {
      mergeStrategy?: MergeStrategy;
      failStrategy?: FailStrategy;
      timeout?: number | null;
      summaryModel?: string | null;
      summaryPrompt?: string | null;
      summaryTemperature?: number | null;
    } = {},
  ) {
    this.mergeStrategy = init.mergeStrategy ?? MergeStrategy.LLM_SUMMARIZE;
    this.failStrategy = init.failStrategy ?? FailStrategy.CONTINUE_ON_ERROR;
    this.timeout = orDefault(init.timeout, 300);
    this.summaryModel = init.summaryModel ?? null;
    this.summaryPrompt = init.summaryPrompt ?? null;
    this.summaryTemperature = orDefault(init.summaryTemperature, 0.3);
  }

  /** Convert to dictionary. */
  toDict(): Record<string, unknown> {
    return {
      merge_strategy: this.mergeStrategy,
      fail_strategy: this.failStrategy,
      timeout: this.timeout,
      summary_model: this.summaryModel,
      summary_prompt: this.summaryPrompt,
      summary_temperature: this.summaryTemperature,
    };
  }
}

/** Configuration for loop agent execution. */
export class LoopConfig {
  maxIterations: number;
  /** Check termination every N iterations. */
  checkInterval: number;

  constructor(init: { maxIterations?: number; checkInterval?: number } = {}) {
    this.maxIterations = init.maxIterations ?? 10;
    this.checkInterval = init.checkInterval ?? 1;
  }

  /** Convert to dictionary. */
  toDict(): Record<string, unknown> {
    return { max_iterations: this.maxIterations, check_interval: this.checkInterval };
  }
}

/** Configuration for planner agent. */
export class PlanningConfig {
  maxSteps: number;
  enableReplanning: boolean;
  replanOnFailure: boolean;
  planningModel: string | null;
  /** Temperature of plan-generation / replanning calls; `null` omits it. */
  planningTemperature: number | null;
  failStrategy: FailStrategy;
  strictAgentPool: boolean;

  constructor(
    init: {
      maxSteps?: number;
      enableReplanning?: boolean;
      replanOnFailure?: boolean;
      planningModel?: string | null;
      planningTemperature?: number | null;
      failStrategy?: FailStrategy;
      strictAgentPool?: boolean;
    } = {},
  ) {
    this.maxSteps = init.maxSteps ?? 10;
    this.enableReplanning = init.enableReplanning ?? false;
    this.replanOnFailure = init.replanOnFailure ?? true;
    this.planningModel = init.planningModel ?? null;
    this.planningTemperature = orDefault(init.planningTemperature, 0.2);
    this.failStrategy = init.failStrategy ?? FailStrategy.FAIL_FAST;
    this.strictAgentPool = init.strictAgentPool ?? false;
  }

  /** Convert to dictionary. */
  toDict(): Record<string, unknown> {
    return {
      max_steps: this.maxSteps,
      enable_replanning: this.enableReplanning,
      replan_on_failure: this.replanOnFailure,
      planning_model: this.planningModel,
      planning_temperature: this.planningTemperature,
      fail_strategy: this.failStrategy,
      strict_agent_pool: this.strictAgentPool,
    };
  }
}

/** Tier-classifier modes of the model_tier smart layer. */
export type TierClassifierMode =
  | "light_only"
  | "heavy_only"
  | "gpt_4o_mini"
  | "qwen"
  | "qwen_local";

/** Routing strategies of a RouterAgent. */
export type RoutingStrategy =
  | "llm"
  | "rule_based"
  | "hybrid"
  | "model_tier"
  | "system_one_classifier";

// Nullable string fields of RouterConfig, in to_dict order around the fixed ones.
type RouterNullable =
  | "routingModel"
  | "routingPrompt"
  | "routingMaxTokens"
  | "systemOneBackend"
  | "systemOneMinConfidence"
  | "tierClassifierLlmModel"
  | "tierRouterApiBase"
  | "tierRouterApiKey"
  | "tierLocalRouterApiBase"
  | "tierLocalRouterApiKey"
  | "tierNanoModel"
  | "tierFastModel"
  | "tierBalancedModel"
  | "tierSpecialistModel"
  | "tierFrontierModel"
  | "tierLightModel"
  | "tierHeavyModel"
  | "tierForceCompletionModel";

/** Constructor fields of {@link RouterConfig}. */
export interface RouterConfigInit {
  routingStrategy?: RoutingStrategy;
  routingModel?: string | null;
  routingPrompt?: string | null;
  routingTemperature?: number | null;
  routingMaxTokens?: number | null;
  systemOneBackend?: string | null;
  systemOneMinConfidence?: number | null;
  tierClassifier?: TierClassifierMode;
  tierClassifierLlmModel?: string | null;
  tierClassifierMaxTokens?: number;
  tierClassifierTemperature?: number | null;
  tierClassifierHeuristicShortcut?: boolean;
  tierRouterApiBase?: string | null;
  tierRouterApiKey?: string | null;
  tierLocalRouterApiBase?: string | null;
  tierLocalRouterApiKey?: string | null;
  tierNanoModel?: string | null;
  tierFastModel?: string | null;
  tierBalancedModel?: string | null;
  tierSpecialistModel?: string | null;
  tierFrontierModel?: string | null;
  tierLightModel?: string | null;
  tierHeavyModel?: string | null;
  tierForceCompletionModel?: string | null;
  tierLightTemperature?: number;
  tierHeavyTemperature?: number;
  tierCompletionMaxTokens?: number;
}

/** Configuration for router agent (LLM routing, System One routing and the model_tier layer). */
export class RouterConfig {
  routingStrategy: RoutingStrategy;
  routingModel: string | null = null;
  routingPrompt: string | null = null;
  routingTemperature: number | null;
  routingMaxTokens: number | null = null;
  systemOneBackend: string | null = null;
  /** Below this confidence the top route is not acted on; `null` = act on the top route. */
  systemOneMinConfidence: number | null = null;
  tierClassifier: TierClassifierMode;
  tierClassifierLlmModel: string | null = null;
  tierClassifierMaxTokens: number;
  tierClassifierTemperature: number | null;
  /** Keyword / length heuristics before the classifier LLM. */
  tierClassifierHeuristicShortcut: boolean;
  tierRouterApiBase: string | null = null;
  tierRouterApiKey: string | null = null;
  tierLocalRouterApiBase: string | null = null;
  tierLocalRouterApiKey: string | null = null;
  tierNanoModel: string | null = null;
  tierFastModel: string | null = null;
  tierBalancedModel: string | null = null;
  tierSpecialistModel: string | null = null;
  tierFrontierModel: string | null = null;
  tierLightModel: string | null = null;
  tierHeavyModel: string | null = null;
  tierForceCompletionModel: string | null = null;
  tierLightTemperature: number;
  tierHeavyTemperature: number;
  tierCompletionMaxTokens: number;

  constructor(init: RouterConfigInit = {}) {
    for (const k of NULLABLE) this[k] = (init[k] ?? null) as never;
    this.routingStrategy = init.routingStrategy ?? "llm";
    this.routingTemperature = orDefault(init.routingTemperature, 0.1);
    this.tierClassifier = init.tierClassifier ?? "gpt_4o_mini";
    this.tierClassifierMaxTokens = init.tierClassifierMaxTokens ?? 128;
    this.tierClassifierTemperature = orDefault(init.tierClassifierTemperature, 0.1);
    this.tierClassifierHeuristicShortcut = init.tierClassifierHeuristicShortcut ?? true;
    this.tierLightTemperature = init.tierLightTemperature ?? 0.5;
    this.tierHeavyTemperature = init.tierHeavyTemperature ?? 0.3;
    this.tierCompletionMaxTokens = init.tierCompletionMaxTokens ?? 4096;
    const floor = this.systemOneMinConfidence;
    if (floor !== null && !(floor > 0 && floor <= 1)) {
      throw pyError(
        "ValueError",
        `system_one_min_confidence must be in (0, 1], got ${pyFloatRepr(floor)}`,
      );
    }
  }

  /** Convert to dictionary. */
  toDict(): Record<string, unknown> {
    return {
      routing_strategy: this.routingStrategy,
      routing_model: this.routingModel,
      routing_prompt: this.routingPrompt,
      routing_temperature: this.routingTemperature,
      routing_max_tokens: this.routingMaxTokens,
      system_one_backend: this.systemOneBackend,
      system_one_min_confidence: this.systemOneMinConfidence,
      tier_classifier: this.tierClassifier,
      tier_classifier_llm_model: this.tierClassifierLlmModel,
      tier_classifier_max_tokens: this.tierClassifierMaxTokens,
      tier_classifier_temperature: this.tierClassifierTemperature,
      tier_classifier_heuristic_shortcut: this.tierClassifierHeuristicShortcut,
      tier_router_api_base: this.tierRouterApiBase,
      tier_router_api_key: this.tierRouterApiKey,
      tier_local_router_api_base: this.tierLocalRouterApiBase,
      tier_local_router_api_key: this.tierLocalRouterApiKey,
      tier_nano_model: this.tierNanoModel,
      tier_fast_model: this.tierFastModel,
      tier_balanced_model: this.tierBalancedModel,
      tier_specialist_model: this.tierSpecialistModel,
      tier_frontier_model: this.tierFrontierModel,
      tier_light_model: this.tierLightModel,
      tier_heavy_model: this.tierHeavyModel,
      tier_force_completion_model: this.tierForceCompletionModel,
      tier_light_temperature: this.tierLightTemperature,
      tier_heavy_temperature: this.tierHeavyTemperature,
      tier_completion_max_tokens: this.tierCompletionMaxTokens,
    };
  }
}

const NULLABLE: readonly RouterNullable[] = [
  "routingModel",
  "routingPrompt",
  "routingMaxTokens",
  "systemOneBackend",
  "systemOneMinConfidence",
  "tierClassifierLlmModel",
  "tierRouterApiBase",
  "tierRouterApiKey",
  "tierLocalRouterApiBase",
  "tierLocalRouterApiKey",
  "tierNanoModel",
  "tierFastModel",
  "tierBalancedModel",
  "tierSpecialistModel",
  "tierFrontierModel",
  "tierLightModel",
  "tierHeavyModel",
  "tierForceCompletionModel",
];

/** Tier-classifier modes LLM_ROUTE_TIER_CLASSIFIER may select. */
export const VALID_LLM_ROUTE_CLASSIFIERS: ReadonlySet<string> = new Set([
  "light_only",
  "heavy_only",
  "gpt_4o_mini",
  "qwen",
  "qwen_local",
]);

/** HF/local router model ids must not override tier_classifier_llm_model for OpenAI classifiers. */
export const ROUTER_MODEL_CLASSIFIER_MODES: ReadonlySet<string> = new Set(["qwen", "qwen_local"]);

/** `str(v).strip()` when `v` is truthy and that is non-blank, else null. */
function nonBlank(v: unknown): string | null {
  if (!v) return null;
  const s = pyStrip(pyStr(v));
  return s || null;
}

/**
 * Apply the `LLM_ROUTE_*` settings onto `rc` (mutates and returns it). Safe to call before
 * applying explicit API overrides. `LLM_ROUTE_ROUTER_MODEL` applies only to the `qwen` /
 * `qwen_local` classifiers (an HF model id must never reach OpenAI for `gpt_4o_mini`);
 * `LLM_ROUTE_LOCAL_ROUTER_MODEL` wins for `qwen_local`.
 */
export function applyLlmRouteEnvOverrides(rc: RouterConfig): RouterConfig {
  const tc = pyStrip(settings.llmRouteTierClassifier || "").toLowerCase();
  if (tc && VALID_LLM_ROUTE_CLASSIFIERS.has(tc)) rc.tierClassifier = tc as TierClassifierMode;

  const rm = pyStrip(settings.llmRouteRouterModel || "");
  const lm = pyStrip(settings.llmRouteLocalRouterModel || "");
  if (rc.tierClassifier === "qwen" && rm) rc.tierClassifierLlmModel = rm;
  else if (rc.tierClassifier === "qwen_local") {
    if (lm) rc.tierClassifierLlmModel = lm;
    else if (rm) rc.tierClassifierLlmModel = rm;
  }

  rc.tierRouterApiBase = nonBlank(settings.llmRouteRouterApiBase) ?? rc.tierRouterApiBase;
  rc.tierRouterApiKey = nonBlank(settings.llmRouteRouterApiKey) ?? rc.tierRouterApiKey;
  rc.tierLocalRouterApiBase =
    nonBlank(settings.llmRouteLocalRouterApiBase) ?? rc.tierLocalRouterApiBase;
  rc.tierLocalRouterApiKey =
    nonBlank(settings.llmRouteLocalRouterApiKey) ?? rc.tierLocalRouterApiKey;
  rc.tierForceCompletionModel =
    nonBlank(settings.llmRouteForceCompletionModel) ?? rc.tierForceCompletionModel;

  const shortcut = settings.llmRouteTierClassifierHeuristicShortcut;
  if (shortcut !== null && shortcut !== undefined) rc.tierClassifierHeuristicShortcut = shortcut;
  return rc;
}
