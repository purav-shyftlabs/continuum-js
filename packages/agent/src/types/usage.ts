// TokenUsage of continuum/agent/types.py (wire keys: prompt_tokens, completion_tokens,
// total_tokens, model_usage).
import { orDefault, pyGet, pyIntOr0 } from "../utils/py-compat.js";

/** Per-model token counts, keyed by model name. */
export type ModelUsage = Record<string, Record<string, number>>;

/** Constructor fields of {@link TokenUsage}. */
export interface TokenUsageInit {
  promptTokens?: number | null;
  completionTokens?: number | null;
  totalTokens?: number | null;
  modelUsage?: ModelUsage;
}

/**
 * Token usage statistics. Counts may hold `null` when built from Python data that had `None`
 * (as in Python); {@link TokenUsage.add} coerces them.
 */
export class TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Per-model breakdown. */
  modelUsage: ModelUsage;

  constructor(init: TokenUsageInit = {}) {
    // shortcut: null is kept (Python keeps None) though the field type says number.
    this.promptTokens = (init.promptTokens === undefined ? 0 : init.promptTokens) as number;
    this.completionTokens = (
      init.completionTokens === undefined ? 0 : init.completionTokens
    ) as number;
    this.totalTokens = (init.totalTokens === undefined ? 0 : init.totalTokens) as number;
    this.modelUsage = orDefault(init.modelUsage, {});
  }

  /** Add token usage from another instance. Coerces values to int for safety; returns a new object. */
  add(other: TokenUsage): TokenUsage {
    const models = new Set([...Object.keys(this.modelUsage), ...Object.keys(other.modelUsage)]);
    const merged: ModelUsage = {};
    for (const model of models) {
      const a = this.modelUsage[model] ?? {};
      const b = other.modelUsage[model] ?? {};
      merged[model] = {
        prompt_tokens: pyIntOr0(a.prompt_tokens) + pyIntOr0(b.prompt_tokens),
        completion_tokens: pyIntOr0(a.completion_tokens) + pyIntOr0(b.completion_tokens),
        total_tokens: pyIntOr0(a.total_tokens) + pyIntOr0(b.total_tokens),
      };
    }
    return new TokenUsage({
      promptTokens: pyIntOr0(this.promptTokens) + pyIntOr0(other.promptTokens),
      completionTokens: pyIntOr0(this.completionTokens) + pyIntOr0(other.completionTokens),
      totalTokens: pyIntOr0(this.totalTokens) + pyIntOr0(other.totalTokens),
      modelUsage: merged,
    });
  }

  /** Convert to dictionary. */
  toDict(): Record<string, unknown> {
    return {
      prompt_tokens: this.promptTokens,
      completion_tokens: this.completionTokens,
      total_tokens: this.totalTokens,
      model_usage: this.modelUsage,
    };
  }

  /** Create from dictionary. */
  static fromDict(data: Record<string, unknown>): TokenUsage {
    return new TokenUsage({
      promptTokens: pyGet(data, "prompt_tokens", 0),
      completionTokens: pyGet(data, "completion_tokens", 0),
      totalTokens: pyGet(data, "total_tokens", 0),
      modelUsage: pyGet(data, "model_usage", {}),
    });
  }
}
