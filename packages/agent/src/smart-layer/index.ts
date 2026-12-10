// continuum.agent.smart_layer (`__all__`): the RouterAgent model_tier path. 01-WP6 landed the
// non-streaming facade (extractLastUserText, runModelTierTurn), 01-WP7 streamModelTierTurn.
export { classifyProductTier, type SmartLayerLlmClient } from "./classifier.js";
export { CLASSIFIER_SYSTEM_PROMPT, MODEL_TIER_DEFAULT_INSTRUCTIONS } from "./defaults.js";
export { TierClassifierError } from "./errors.js";
export { heuristicTier } from "./heuristics.js";
export { parseClassifierJson, parseClassifierTierStrict } from "./json-parse.js";
export { effectiveCompletionModel, resolveModelForTier } from "./resolve.js";
export {
  extractLastUserText,
  type ModelTierAgent,
  type ModelTierLlmClient,
  type RunModelTierTurnOptions,
  runModelTierTurn,
  streamModelTierTurn,
} from "./runner-facade.js";
export {
  type ClassifierSkipReason,
  ClassifyOutcome,
  ModelTierResult,
  ProductTier,
  parseProductTier,
  StreamYield,
  type TierClassifierMode,
  tierDispatchPriority,
} from "./types.js";
