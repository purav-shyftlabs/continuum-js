// Value types of continuum/llm/context_management.py: CompressionStrategy, ContextManagementConfig,
// CompressionResult (snake_case `toDict()`), SummaryCache and the tool-I/O cut guard.

import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import {
  getLogger,
  logId,
  pyFixed,
  pyRepr,
  pySlice,
  pyStr,
  settings,
} from "@shyftlabs/continuum-core";

const logger = getLogger("continuum.llm.context_management");

type Dict = Record<string, unknown>;

/**
 * True if the message is part of a tool call/result exchange, in OpenAI (`role == "tool"`, assistant
 * `tool_calls`) or Anthropic (`tool_use` / `tool_result` content blocks) form. The summarize cut
 * point must not land on one, or a tool_use could be summarized away from its tool_result (a 400).
 */
export function carriesToolIo(msg: Dict): boolean {
  if (msg.role === "tool") return true;
  const toolCalls = msg.tool_calls;
  if (toolCalls && !(Array.isArray(toolCalls) && toolCalls.length === 0)) return true;
  const content = msg.content;
  if (Array.isArray(content)) {
    for (const block of content) {
      const type = (block as Dict | null)?.type;
      if (typeof block === "object" && (type === "tool_use" || type === "tool_result")) return true;
    }
  }
  return false;
}

/** Strategy for compressing context when approaching limits. */
export const CompressionStrategy = {
  /** Summarize older messages, keep recent intact. */
  SUMMARIZE_OLD: "summarize_old",
  /** Truncate oldest messages (fallback). */
  TRUNCATE_OLDEST: "truncate_oldest",
  /** Try summarization, fall back to truncation. */
  SMART: "smart",
} as const;
export type CompressionStrategy = (typeof CompressionStrategy)[keyof typeof CompressionStrategy];

/** Configuration for context management; unset fields default from `settings` at construction. */
export class ContextManagementConfig {
  enabled: boolean;
  /** 0.0-1.0 of the effective input limit. */
  compressionThreshold: number;
  summarizationModel: string;
  summarizationTemperature: number;
  summarizationTimeout: number;
  summarizationMaxRetries: number;
  /** max_tokens for the summary call; null = DEFAULT_LLM_MAX_TOKENS (a guard, not the length control). */
  summarizationMaxTokens: number | null;
  keepRecentMessages: number;
  compressionStrategy: CompressionStrategy;
  enableCaching: boolean;
  cacheTtlSeconds: number;

  constructor(init: Partial<ContextManagementConfig> = {}) {
    this.enabled = init.enabled ?? settings.contextManagementEnabled;
    this.compressionThreshold = init.compressionThreshold ?? settings.contextCompressionThreshold;
    this.summarizationModel = init.summarizationModel ?? settings.contextSummarizationModel;
    this.summarizationTemperature =
      init.summarizationTemperature ?? settings.contextSummarizationTemperature;
    this.summarizationTimeout = init.summarizationTimeout ?? settings.contextSummarizationTimeout;
    this.summarizationMaxRetries =
      init.summarizationMaxRetries ?? settings.contextSummarizationMaxRetries;
    this.summarizationMaxTokens = init.summarizationMaxTokens ?? null;
    this.keepRecentMessages = init.keepRecentMessages ?? settings.contextKeepRecentMessages;
    this.compressionStrategy = init.compressionStrategy ?? CompressionStrategy.SMART;
    this.enableCaching = init.enableCaching ?? settings.contextEnableCaching;
    this.cacheTtlSeconds = init.cacheTtlSeconds ?? settings.contextCacheTtlSeconds;
  }

  /** Python `to_dict()` (snake_case keys). */
  toDict(): Dict {
    return {
      enabled: this.enabled,
      compression_threshold: this.compressionThreshold,
      summarization_model: this.summarizationModel,
      summarization_temperature: this.summarizationTemperature,
      summarization_timeout: this.summarizationTimeout,
      summarization_max_retries: this.summarizationMaxRetries,
      summarization_max_tokens: this.summarizationMaxTokens,
      keep_recent_messages: this.keepRecentMessages,
      compression_strategy: this.compressionStrategy,
      enable_caching: this.enableCaching,
      cache_ttl_seconds: this.cacheTtlSeconds,
    };
  }
}

/** Result of a context compression operation. */
export class CompressionResult {
  originalTokenCount: number;
  compressedTokenCount: number;
  messagesBefore: number;
  messagesAfter: number;
  wasCompressed: boolean;
  strategyUsed: string;
  compressionRatio: number;
  latencyMs: number;
  summarizationUsed: boolean;
  truncationUsed: boolean;
  cacheHit: boolean;

  constructor(init: {
    originalTokenCount: number;
    compressedTokenCount: number;
    messagesBefore: number;
    messagesAfter: number;
    wasCompressed: boolean;
    strategyUsed: string;
    compressionRatio: number;
    latencyMs: number;
    summarizationUsed?: boolean;
    truncationUsed?: boolean;
    cacheHit?: boolean;
  }) {
    this.originalTokenCount = init.originalTokenCount;
    this.compressedTokenCount = init.compressedTokenCount;
    this.messagesBefore = init.messagesBefore;
    this.messagesAfter = init.messagesAfter;
    this.wasCompressed = init.wasCompressed;
    this.strategyUsed = init.strategyUsed;
    this.compressionRatio = init.compressionRatio;
    this.latencyMs = init.latencyMs;
    this.summarizationUsed = init.summarizationUsed ?? false;
    this.truncationUsed = init.truncationUsed ?? false;
    this.cacheHit = init.cacheHit ?? false;
  }

  /** Python `to_dict()`: ratio rounded to 3 places, latency to 2 (half-even). */
  toDict(): Dict {
    return {
      original_token_count: this.originalTokenCount,
      compressed_token_count: this.compressedTokenCount,
      messages_before: this.messagesBefore,
      messages_after: this.messagesAfter,
      was_compressed: this.wasCompressed,
      strategy_used: this.strategyUsed,
      compression_ratio: Number(pyFixed(this.compressionRatio, 3)),
      latency_ms: Number(pyFixed(this.latencyMs, 2)),
      summarization_used: this.summarizationUsed,
      truncation_used: this.truncationUsed,
      cache_hit: this.cacheHit,
    };
  }
}

/** An uncompressed result (every early return of Python's helpers). */
export function unchanged(
  strategy: string,
  before: number,
  tokens = 0,
  latencyMs = 0,
): CompressionResult {
  return new CompressionResult({
    originalTokenCount: tokens,
    compressedTokenCount: tokens,
    messagesBefore: before,
    messagesAfter: before,
    wasCompressed: false,
    strategyUsed: strategy,
    compressionRatio: 1.0,
    latencyMs,
  });
}

/** Python `str(x[:n])` for a message's content (a string or a list of blocks). */
export function head(content: unknown, n: number): string {
  if (typeof content === "string") return pySlice(content, 0, n);
  if (Array.isArray(content)) return pyRepr(content.slice(0, n));
  return pyStr(content);
}

/** Simple in-memory LRU cache for summaries with bounded size. */
export class SummaryCache {
  /** Default max cache entries to prevent unbounded memory growth. */
  static readonly DEFAULT_MAX_SIZE: number = 128;
  /** key -> [summary messages, timestamp in seconds]. */
  readonly cache: Map<string, [Dict[], number]> = new Map();
  private readonly ttl: number;
  private readonly maxSize: number;

  constructor(ttlSeconds = 3600, maxSize: number = SummaryCache.DEFAULT_MAX_SIZE) {
    this.ttl = ttlSeconds;
    this.maxSize = maxSize;
  }

  /** sha256 over `role:content[:100]` joined by `|` (a non-security dedup key, logged via logId). */
  generateKey(messages: readonly Dict[]): string {
    const parts = messages.map(
      (m) => `${pyStr(m.role ?? null)}:${m.content ? head(m.content, 100) : ""}`,
    );
    return bytesToHex(sha256(utf8ToBytes(parts.join("|"))));
  }

  private evictExpiredAndLru(): void {
    const now = Date.now() / 1000;
    for (const [k, [, ts]] of this.cache) if (now - ts >= this.ttl) this.cache.delete(k);
    while (this.cache.size > this.maxSize) {
      let oldest: string | null = null;
      let oldestTs = Number.POSITIVE_INFINITY;
      for (const [k, [, ts]] of this.cache) {
        if (ts < oldestTs) {
          oldest = k;
          oldestTs = ts;
        }
      }
      this.cache.delete(oldest as string);
    }
  }

  /** The cached summary if present and not expired (a hit refreshes its timestamp). */
  get(messages: readonly Dict[]): Dict[] | null {
    const key = this.generateKey(messages);
    const entry = this.cache.get(key);
    if (entry) {
      if (Date.now() / 1000 - entry[1] < this.ttl) {
        this.cache.set(key, [entry[0], Date.now() / 1000]);
        logger.debug("Cache hit for summary key: %s", logId(key));
        return entry[0];
      }
      this.cache.delete(key);
    }
    return null;
  }

  /** Cache a summary, evicting expired entries and then the oldest beyond the size bound. */
  set(messages: readonly Dict[], summary: Dict[]): void {
    const key = this.generateKey(messages);
    this.cache.set(key, [summary, Date.now() / 1000]);
    this.evictExpiredAndLru();
    logger.debug("Cached summary key: %s (cache size: %s)", logId(key), this.cache.size);
  }

  /** Clear all cached summaries. */
  clear(): void {
    this.cache.clear();
  }
}
