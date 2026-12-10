// Default tier → model mapping using IDs supported in this repo (continuum.agent.smart_layer.defaults).
import type { ProductTier } from "./types.js";

/** OpenAI-style IDs already referenced in the LLM utils / providers. */
export const DEFAULT_TIER_MODELS: Readonly<Record<ProductTier, string>> = {
  nano: "gpt-4o-mini",
  fast: "gpt-4o-mini",
  balanced: "gpt-4o",
  specialist: "gpt-4o",
  frontier: "gpt-4o-turbo",
};

/** System prompt used when a model_tier router has no instructions. */
export const MODEL_TIER_DEFAULT_INSTRUCTIONS =
  "You are a helpful assistant. Answer clearly and concisely based on the user's message.";

/** System prompt of the tier classifier LLM (byte-identical to Python, trailing newline included). */
export const CLASSIFIER_SYSTEM_PROMPT = `You classify user tasks into exactly one product tier for LLM routing.

Tiers (capability intent):
- nano: trivial triage, skim, yes/no, ultra-short replies
- fast: short answers, quick lookups, simple single-step tasks
- balanced: general multi-step reasoning, explanations, mixed tasks
- specialist: code, debugging, repository/tooling style work, implementation detail
- frontier: hardest reasoning, proofs, novel architecture, deep analysis

Respond with a single JSON object only, no markdown: {"tier": "<one of nano,fast,balanced,specialist,frontier>"}
`;

/** The default model for a tier. */
export function defaultModelForTier(tier: ProductTier): string {
  return DEFAULT_TIER_MODELS[tier];
}
