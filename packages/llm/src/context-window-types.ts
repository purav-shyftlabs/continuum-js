// Value types of continuum/llm/context_window.py: TruncationStrategy, ModelLimits, TruncationResult
// (snake_case `toDict()` output, as Python's `to_dict()`), and the ValueError truncation raises.

/** Python's ValueError; a RangeError so `instanceof RangeError` holds too. */
// shortcut: local until core compat exports a shared ValueError (system-one has the same); move it then.
export class ValueError extends RangeError {
  static {
    ValueError.prototype.name = "ValueError";
  }
}

/** Strategy for truncating messages when the context limit is exceeded. */
export const TruncationStrategy = {
  /** Remove oldest messages first (keep recent context). */
  OLDEST_FIRST: "oldest_first",
  /** Keep system prompt and recent messages. */
  KEEP_SYSTEM_AND_RECENT: "keep_system_and_recent",
  /** Keep system, first user message, and recent. */
  SMART: "smart",
  /** No truncation: raise instead. */
  NONE: "none",
} as const;
export type TruncationStrategy = (typeof TruncationStrategy)[keyof typeof TruncationStrategy];

/** Context window limits for a model. */
export class ModelLimits {
  model: string;
  /** Total context window. */
  maxTokens: number;
  /** Max input tokens, if different. */
  maxInputTokens: number | null;
  maxOutputTokens: number | null;
  /** Reserved buffer for the response (fraction of maxTokens). */
  responseBufferPercent: number;

  constructor(init: {
    model: string;
    maxTokens: number;
    maxInputTokens?: number | null;
    maxOutputTokens?: number | null;
    responseBufferPercent?: number;
  }) {
    this.model = init.model;
    this.maxTokens = init.maxTokens;
    this.maxInputTokens = init.maxInputTokens ?? null;
    this.maxOutputTokens = init.maxOutputTokens ?? null;
    this.responseBufferPercent = init.responseBufferPercent ?? 0.25;
  }

  /** Effective input token limit after reserving the response buffer. */
  get effectiveInputLimit(): number {
    if (this.maxInputTokens) return this.maxInputTokens;
    return Math.trunc(this.maxTokens * (1 - this.responseBufferPercent));
  }

  /** Python `to_dict()` (snake_case keys). */
  toDict(): Record<string, unknown> {
    return {
      model: this.model,
      max_tokens: this.maxTokens,
      max_input_tokens: this.maxInputTokens,
      max_output_tokens: this.maxOutputTokens,
      effective_input_limit: this.effectiveInputLimit,
      response_buffer_percent: this.responseBufferPercent,
    };
  }
}

/** Result of message truncation. */
export class TruncationResult {
  originalTokenCount: number;
  truncatedTokenCount: number;
  messagesRemoved: number;
  wasTruncated: boolean;
  strategyUsed: TruncationStrategy;

  constructor(init: {
    originalTokenCount: number;
    truncatedTokenCount: number;
    messagesRemoved: number;
    wasTruncated: boolean;
    strategyUsed: TruncationStrategy;
  }) {
    this.originalTokenCount = init.originalTokenCount;
    this.truncatedTokenCount = init.truncatedTokenCount;
    this.messagesRemoved = init.messagesRemoved;
    this.wasTruncated = init.wasTruncated;
    this.strategyUsed = init.strategyUsed;
  }

  /** Python `to_dict()` (snake_case keys). */
  toDict(): Record<string, unknown> {
    return {
      original_token_count: this.originalTokenCount,
      truncated_token_count: this.truncatedTokenCount,
      messages_removed: this.messagesRemoved,
      was_truncated: this.wasTruncated,
      strategy_used: this.strategyUsed,
    };
  }
}
