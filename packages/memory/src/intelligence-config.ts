// IntelligentMemoryClient configuration, its LLM surface and the three prompts, which must stay
// byte-identical to continuum/memory/intelligence.py (conformance/fixtures/memory/intelligence).
import { pySlice } from "@shyftlabs/continuum-core";
import type { LLMConfig } from "@shyftlabs/continuum-llm";

// The profile keys the extraction prompt asks for, and the only ones the stored summary renders --
// which is what pre_store_filter is shown.
export const PROFILE_KEYS: ReadonlySet<string> = new Set([
  "preferences",
  "employer",
  "expertise_level",
  "communication_style",
  "last_topics",
]);

export const LABEL_MAP: Record<string, number> = {
  trivial: 0.1,
  low: 0.25,
  medium: 0.5,
  high: 0.8,
  critical: 0.95,
};
// Python's `\b{label}\b` with Unicode `\w` (JS `\b` only knows ASCII word characters).
export const LABEL_RES: [string, RegExp][] = Object.keys(LABEL_MAP).map((k) => [
  k,
  new RegExp(`(?<![\\p{L}\\p{N}_])${k}(?![\\p{L}\\p{N}_])`, "u"),
]);

/** The LLM client surface the intelligence calls use (the container's `llmClient`). */
export interface IntelligenceLlm {
  chat(
    messages: { role: string; content: string }[],
    options: { config: LLMConfig; autoSession: boolean },
  ): Promise<{ content?: string | null }>;
}

/** Fields of {@link IntelligenceConfig} (snake_case, as Python's dataclass). */
export interface IntelligenceConfigFields {
  /** Extract and store named entities. */
  enable_entity_memory: boolean;
  /** Build structured user knowledge per user. */
  enable_user_profiles: boolean;
  /** LLM importance score at store time. */
  enable_scoring: boolean;
  /** Time-weighted relevance modifier at search time. */
  enable_decay: boolean;
  /** Weight for vector semantic similarity (the three weights sum to 1.0). */
  semantic_weight: number;
  /** Weight for the stored importance score. */
  importance_weight: number;
  /** Weight for the recency boost/penalty. */
  decay_weight: number;
  /** LLM model for scoring and extraction; null means `settings.defaultLlmModel`. */
  intelligence_model: string | null;
  /** Temperature for scoring/extraction/profile LLM calls (null omits it). */
  intelligence_temperature: number | null;
  /** max_tokens for the importance call; null means `settings.defaultLlmMaxTokens`. */
  importance_max_tokens: number | null;
  /** max_tokens for the user-profile call; null means `settings.defaultLlmMaxTokens`. */
  profile_max_tokens: number | null;
  /** max_tokens for the entity-extraction call; null means `settings.defaultLlmMaxTokens`. */
  entity_max_tokens: number | null;
  /** Memories where importance + decay < threshold are deleted by prune(). */
  prune_threshold: number;
}

/** Configuration for IntelligentMemoryClient features. */
export class IntelligenceConfig implements IntelligenceConfigFields {
  enable_entity_memory = true;
  enable_user_profiles = true;
  enable_scoring = true;
  enable_decay = true;
  semantic_weight = 0.6;
  importance_weight = 0.3;
  decay_weight = 0.1;
  intelligence_model: string | null = null;
  intelligence_temperature: number | null = 0.1;
  importance_max_tokens: number | null = null;
  profile_max_tokens: number | null = null;
  entity_max_tokens: number | null = null;
  prune_threshold = 0.15;

  constructor(init: Partial<IntelligenceConfigFields> = {}) {
    Object.assign(this, init);
  }
}

/** The importance-scoring prompt (the text is cut at 500 code points). */
export function importancePrompt(text: string): string {
  return (
    "Classify the importance of this text for future reference.\n\n" +
    `Text: ${pySlice(text, 0, 500)}\n\n` +
    "Choose exactly one label:\n" +
    "  trivial  — casual, temporary, or irrelevant ('User said okay')\n" +
    "  low      — minor preference or passing remark\n" +
    "  medium   — useful context (tools, work style, habits)\n" +
    "  high     — significant fact (role, employer, key decision, relationship)\n" +
    "  critical — major life/career event (promotion, acquisition, critical change)\n\n" +
    "Reply with ONLY one word from the list above."
  );
}

/** The entity-extraction prompt (the text is cut at 800 code points). */
export function entityPrompt(text: string): string {
  return (
    "Extract named entities from the text below.\n" +
    "Entity types: person, organization, product, location\n\n" +
    `Text: ${pySlice(text, 0, 800)}\n\n` +
    "Reply ONLY with JSON in this exact format:\n" +
    '{"entities": [{"name": "...", "type": "...", "attributes": {"key": "value"}}]}\n' +
    "Use attributes for context (e.g. role, org, location). " +
    'Return {"entities": []} if no entities found.'
  );
}

/** The user-profile prompt (the text is cut at 500 code points). */
export function profilePrompt(text: string, existingStr: string): string {
  return (
    "Extract NEW facts about the user from the conversation below. " +
    "Return ONLY the keys that have new or changed information.\n\n" +
    `Conversation: ${pySlice(text, 0, 500)}\n\n` +
    `Existing profile: ${existingStr}\n\n` +
    "Keys: preferences (list), employer (string), expertise_level (string), " +
    "communication_style (string), last_topics (list)\n\n" +
    "Reply with a single compact JSON object containing only updated keys. " +
    'Example: {"employer":"Stripe","preferences":["Python","Go"]}\n' +
    "Return {} if nothing new."
  );
}
