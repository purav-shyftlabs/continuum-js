// Resolve the concrete model id per tier from RouterConfig + settings
// (continuum.agent.smart_layer.resolve).
import { pyStrip } from "@shyftlabs/continuum-core";
import type { RouterConfig } from "../config-workflow.js";
import { defaultModelForTier } from "./defaults.js";
import type { ProductTier } from "./types.js";

/**
 * Per-tier override fields, legacy light/heavy slots, then gap-fill with `defaultLlmModel`.
 *
 * Legacy: tierLightModel → fast if tierFastModel is unset; tierHeavyModel → balanced if
 * tierBalancedModel is unset.
 */
export function resolveModelForTier(
  tier: ProductTier,
  routerConfig: RouterConfig,
  defaultLlmModel: string,
): string {
  const rc = routerConfig;
  const explicit: Record<ProductTier, string | null> = {
    nano: rc.tierNanoModel,
    fast: rc.tierFastModel || rc.tierLightModel,
    balanced: rc.tierBalancedModel || rc.tierHeavyModel,
    specialist: rc.tierSpecialistModel,
    frontier: rc.tierFrontierModel,
  };
  const mid = pyStrip(explicit[tier] || "");
  if (mid) return mid;
  const base = defaultModelForTier(tier);
  if (base) return base;
  return defaultLlmModel || "gpt-4o-mini"; // unreachable: every tier has a default (kept as in Python)
}

/** If tierForceCompletionModel is set, use it for every tier (cheap testing). */
export function effectiveCompletionModel(
  tier: ProductTier,
  routerConfig: RouterConfig,
  defaultLlmModel: string,
): string {
  const forced = pyStrip(routerConfig.tierForceCompletionModel || "");
  if (forced) return forced;
  return resolveModelForTier(tier, routerConfig, defaultLlmModel);
}
