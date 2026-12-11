// Single-turn chat completion helpers for model_tier (continuum.agent.smart_layer.completion).
import { pyStrip } from "@shyftlabs/continuum-core";
import { LLMConfig } from "@shyftlabs/continuum-llm";
import type { SmartLayerLlmClient } from "./classifier.js";
import { MODEL_TIER_DEFAULT_INSTRUCTIONS } from "./defaults.js";
import type { ProductTier } from "./types.js";

/** The temperature fields read from a RouterConfig (Python duck-types `router_config: Any`). */
export interface TierTemperatures {
  tierHeavyTemperature: number;
  tierLightTemperature: number;
}

/** Specialist and frontier use the heavy temperature; every other tier the light one. */
export function temperatureForTier(tier: ProductTier, routerConfig: TierTemperatures): number {
  return tier === "specialist" || tier === "frontier"
    ? routerConfig.tierHeavyTemperature
    : routerConfig.tierLightTemperature;
}

/** System + user messages of a model_tier turn. */
export function buildModelTierMessages(
  systemInstructions: string | null | undefined,
  userText: string,
): Array<{ role: string; content: string }> {
  return [
    {
      role: "system",
      content: pyStrip(systemInstructions || "") || MODEL_TIER_DEFAULT_INSTRUCTIONS,
    },
    { role: "user", content: pyStrip(userText) },
  ];
}

/** Arguments of {@link completeNonStream}. */
export interface CompleteNonStreamOptions {
  messages: Array<{ role: string; content: string }>;
  model: string;
  temperature: number;
  maxTokens: number;
  priority?: number;
}

/** One non-streaming completion; returns the stripped content ("" when empty). */
export async function completeNonStream(
  llmClient: SmartLayerLlmClient,
  o: CompleteNonStreamOptions,
): Promise<string> {
  const config = new LLMConfig({
    model: o.model,
    temperature: o.temperature,
    maxTokens: o.maxTokens,
  });
  const resp = await llmClient.chat(o.messages, {
    config,
    autoSession: false,
    priority: o.priority ?? 5,
  });
  return pyStrip(resp.content || "");
}
