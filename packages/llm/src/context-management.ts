// Port of continuum/llm/context_management.py: progressive context compression (summarise older
// messages, fall back to truncation) with an LRU summary cache, spans and metrics. Value types are
// in context-management-types.ts.
import { getLogger, pyFixed, pyStr, settings } from "@shyftlabs/continuum-core";
import {
  getMetricsCollector,
  type MetricsCollector,
  SpanScope,
  truncateData,
} from "@shyftlabs/continuum-observability";
// Circular with client.ts (Python's `from continuum.llm import LLMClient`): only used at call time.
import { LLMClient } from "./client.js";
import { LLMConfig } from "./config.js";
import { contentPreview, hasContentParts } from "./content-parts.js";
import {
  CompressionResult,
  CompressionStrategy,
  ContextManagementConfig,
  carriesToolIo,
  head,
  SummaryCache,
  unchanged,
} from "./context-management-types.js";
import {
  type ContextWindowManager,
  getContextWindowManager,
  prepareTokenizer,
  TruncationStrategy,
} from "./context-window.js";
import type { LLMResponse } from "./types.js";

const logger = getLogger("continuum.llm.context_management");

type Dict = Record<string, unknown>;

/** The LLM client surface used for summarization. */
export interface SummarizerClient {
  chat(
    messages: Dict[],
    options: { config: LLMConfig; autoSession: boolean },
  ): Promise<Pick<LLMResponse, "content">>;
}

/** `ProgressiveContextManager` constructor options. */
export interface ProgressiveContextManagerOptions {
  config?: ContextManagementConfig | null;
  /** Client for summarization; a new LLMClient per summarization when not given. */
  llmClient?: SummarizerClient | null;
  contextWindowManager?: ContextWindowManager | null;
}

type Compressed = [Dict[], CompressionResult];

/**
 * Progressive context manager: compresses proactively when approaching the context limit,
 * summarizing older messages and falling back to truncation, with caching and spans/metrics.
 */
export class ProgressiveContextManager {
  private readonly cfg: ContextManagementConfig;
  private readonly llmClient: SummarizerClient | null;
  private readonly cwm: ContextWindowManager;
  private readonly cache: SummaryCache | null;
  private readonly metrics: MetricsCollector;

  constructor(options: ProgressiveContextManagerOptions = {}) {
    this.cfg = options.config || new ContextManagementConfig();
    this.llmClient = options.llmClient ?? null;
    this.cwm = options.contextWindowManager || getContextWindowManager();
    this.cache = this.cfg.enableCaching ? new SummaryCache(this.cfg.cacheTtlSeconds) : null;
    this.metrics = getMetricsCollector();
  }

  /** Current configuration. */
  get config(): ContextManagementConfig {
    return this.cfg;
  }

  /** The client for summarization: the injected one, else a new LLMClient each time (as Python). */
  private getLlmClient(): SummarizerClient | null {
    if (this.llmClient) return this.llmClient;
    try {
      return new LLMClient({ enableLangfuse: true });
    } catch (e) {
      logger.warning("Failed to create LLM client for summarization: %s", e);
      return null;
    }
  }

  /**
   * Compress messages if they exceed the compression threshold (trace context comes from the
   * ambient observability context). Returns `[messages, result]`.
   */
  async compressIfNeeded(
    messages: Dict[],
    model: string,
    config: ContextManagementConfig | null = null,
  ): Promise<Compressed> {
    const cfg = config || this.cfg;
    if (!cfg.enabled) return [messages, unchanged("disabled", messages.length)];

    const start = performance.now();
    const originalCount = messages.length;
    const limits = await this.cwm.getModelLimitsAsync(model);
    await prepareTokenizer(model);
    const currentTokens = this.cwm.countTokens(messages, model);
    // With Headroom on, this is a rare last-resort net: raise (never lower) the trigger.
    let ratio = cfg.compressionThreshold;
    if (settings.headroomEnabled) ratio = Math.max(ratio, settings.headroomContextThreshold);
    const thresholdTokens = Math.trunc(limits.effectiveInputLimit * ratio);

    if (currentTokens <= thresholdTokens) {
      return [messages, unchanged("none", originalCount, currentTokens, performance.now() - start)];
    }
    logger.info(
      "Context compression needed: %s tokens (threshold: %s, limit: %s)",
      currentTokens,
      thresholdTokens,
      limits.effectiveInputLimit,
    );

    const span = new SpanScope("context.compression", {
      input: truncateData({
        message_count: messages.length,
        current_tokens: currentTokens,
        threshold_tokens: thresholdTokens,
        strategy: cfg.compressionStrategy,
        model,
      }),
      metadata: { compression: true, strategy: cfg.compressionStrategy, model },
    });
    return span.runAsync(async (s) => {
      const finish = ([compressed, result]: Compressed): Compressed => {
        result.latencyMs = performance.now() - start;
        result.originalTokenCount = currentTokens;
        result.messagesBefore = originalCount;
        result.messagesAfter = compressed.length;
        return [compressed, result];
      };
      try {
        let out: Compressed;
        if (cfg.compressionStrategy === CompressionStrategy.SMART) {
          out = await this.compressSmart(messages, model, cfg, currentTokens, thresholdTokens);
        } else if (cfg.compressionStrategy === CompressionStrategy.SUMMARIZE_OLD) {
          out = await this.compressSummarize(messages, model, cfg);
        } else {
          out = await this.compressTruncate(messages, model);
        }
        const [compressed, result] = finish(out);
        this.metrics.recordLatency("context_compression", result.latencyMs, {
          strategy: result.strategyUsed,
          compression_ratio: result.compressionRatio,
          summarization_used: result.summarizationUsed,
          cache_hit: result.cacheHit,
        });
        s.setOutput(
          truncateData({
            compressed_token_count: result.compressedTokenCount,
            compression_ratio: result.compressionRatio,
            strategy_used: result.strategyUsed,
            messages_before: result.messagesBefore,
            messages_after: result.messagesAfter,
          }),
        );
        s.addMetadata("compression_ratio", result.compressionRatio);
        s.addMetadata("strategy_used", result.strategyUsed);
        logger.info(
          "Context compressed: %s → %s tokens (%s ratio, %sms)",
          currentTokens,
          result.compressedTokenCount,
          `${pyFixed(result.compressionRatio * 100, 1)}%`,
          pyFixed(result.latencyMs, 1),
        );
        return [compressed, result];
      } catch (e) {
        const err = e instanceof Error ? e : new Error(pyStr(e));
        this.metrics.trackError("context_compression", err, {
          strategy: cfg.compressionStrategy,
          model,
          current_tokens: currentTokens,
        });
        s.setError(pyStr(e));
        logger.error("Context compression failed: %s, falling back to truncation", e);
        try {
          const [compressed, result] = finish(await this.compressTruncate(messages, model));
          result.strategyUsed = "fallback_truncate";
          s.addMetadata("fallback_used", true);
          return [compressed, result];
        } catch (fallbackError) {
          logger.error("Fallback truncation also failed: %s", fallbackError);
          s.setError(`Compression and fallback failed: ${pyStr(fallbackError)}`);
          return [
            messages,
            unchanged(
              "error_no_compression",
              originalCount,
              currentTokens,
              performance.now() - start,
            ),
          ];
        }
      }
    });
  }

  /** Smart compression: try summarization, then truncate as well if it was not enough. */
  async compressSmart(
    messages: Dict[],
    model: string,
    cfg: ContextManagementConfig,
    currentTokens: number,
    thresholdTokens: number,
  ): Promise<Compressed> {
    try {
      const [compressed, result] = await this.compressSummarize(messages, model, cfg);
      const compressedTokens = this.cwm.countTokens(compressed, model);
      if (compressedTokens <= thresholdTokens) {
        result.strategyUsed = "smart_summarize";
        result.compressedTokenCount = compressedTokens;
        result.compressionRatio = currentTokens > 0 ? compressedTokens / currentTokens : 1.0;
        return [compressed, result];
      }
      logger.debug("Summarization insufficient, applying truncation as well");
      const [truncated, trunc] = await this.compressTruncate(compressed, model);
      result.truncationUsed = true;
      result.strategyUsed = "smart_summarize_truncate";
      result.compressedTokenCount = trunc.compressedTokenCount;
      result.compressionRatio =
        currentTokens > 0 ? trunc.compressedTokenCount / currentTokens : 1.0;
      return [truncated, result];
    } catch (e) {
      logger.warning("Summarization failed, falling back to truncation: %s", e);
      return this.compressTruncate(messages, model);
    }
  }

  /** Compress by summarizing older messages; the cut never splits a tool call from its result. */
  async compressSummarize(
    messages: Dict[],
    model: string,
    cfg: ContextManagementConfig,
  ): Promise<Compressed> {
    if (messages.length === 0) return [[], unchanged("summarize_old", 0)];
    const system = messages.filter((m) => m.role === "system");
    const conversation = messages.filter((m) => m.role !== "system");
    if (conversation.length <= cfg.keepRecentMessages) {
      return [messages, unchanged("summarize_old", messages.length)];
    }
    let cut = Math.max(0, conversation.length - cfg.keepRecentMessages);
    while (cut > 0) {
      const msg = conversation[cut] as Dict;
      if ((msg.role === "user" || msg.role === "assistant") && !carriesToolIo(msg)) break;
      cut -= 1;
    }
    // No safe cut point: the whole conversation is tool calls.
    if (cut === 0) return [messages, unchanged("summarize_old", messages.length)];

    const older = conversation.slice(0, cut);
    const recent = conversation.slice(cut);
    let summary: Dict[] | null = null;
    let cacheHit = false;
    if (this.cache) {
      summary = this.cache.get(older);
      if (summary && summary.length > 0) {
        cacheHit = true;
        logger.debug("Using cached summary");
      }
    }
    if (!summary || summary.length === 0) {
      summary = await this.summarizeMessages(older, model, cfg);
      if (this.cache && summary.length > 0) this.cache.set(older, summary);
    }
    const compressed = [...system, ...summary, ...recent];
    const compressedTokens = this.cwm.countTokens(compressed, model);
    const originalTokens = this.cwm.countTokens(messages, model);
    return [
      compressed,
      new CompressionResult({
        originalTokenCount: originalTokens,
        compressedTokenCount: compressedTokens,
        messagesBefore: messages.length,
        messagesAfter: compressed.length,
        wasCompressed: true,
        strategyUsed: "summarize_old",
        compressionRatio: originalTokens > 0 ? compressedTokens / originalTokens : 1.0,
        latencyMs: 0,
        summarizationUsed: true,
        cacheHit,
      }),
    ];
  }

  /** Compress by truncating oldest messages (truncateMessages repairs orphaned tool results). */
  async compressTruncate(messages: Dict[], model: string): Promise<Compressed> {
    const [truncated, trunc] = this.cwm.truncateMessages(
      messages,
      model,
      TruncationStrategy.KEEP_SYSTEM_AND_RECENT,
      0.25,
    );
    const compressedTokens = this.cwm.countTokens(truncated, model);
    const originalTokens = this.cwm.countTokens(messages, model);
    return [
      truncated,
      new CompressionResult({
        originalTokenCount: originalTokens,
        compressedTokenCount: compressedTokens,
        messagesBefore: messages.length,
        messagesAfter: truncated.length,
        wasCompressed: trunc.wasTruncated,
        strategyUsed: "truncate_oldest",
        compressionRatio: originalTokens > 0 ? compressedTokens / originalTokens : 1.0,
        latencyMs: 0,
        truncationUsed: true,
      }),
    ];
  }

  /** Summarize messages with the LLM (timeout and errors fall back to a text summary). */
  async summarizeMessages(
    messages: Dict[],
    model: string,
    cfg: ContextManagementConfig,
  ): Promise<Dict[]> {
    const client = this.getLlmClient();
    if (!client) {
      logger.warning("No LLM client available for summarization, using text fallback");
      return this.textSummary(messages);
    }
    const prompt = `Summarize the following conversation concisely, preserving:
- Key decisions and outcomes
- Important facts and information
- User preferences and context
- Any critical details needed to continue the conversation

CONVERSATION:
${this.formatMessagesForSummary(messages)}

SUMMARY:`;
    const span = new SpanScope("context.summarization", {
      input: truncateData({
        message_count: messages.length,
        model: cfg.summarizationModel,
        original_model: model,
      }),
      metadata: {
        compression: true,
        original_model: model,
        summarization_model: cfg.summarizationModel,
      },
    });
    return span.runAsync(async (s) => {
      const timeout = new Error("Summarization timed out");
      timeout.name = "TimeoutError";
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const config = new LLMConfig({
          model: cfg.summarizationModel,
          temperature: cfg.summarizationTemperature,
          maxTokens: cfg.summarizationMaxTokens ?? settings.defaultLlmMaxTokens,
        });
        // shortcut: the timed-out chat() is abandoned, not cancelled (chat() takes no signal yet).
        const response = await Promise.race([
          client.chat([{ role: "user", content: prompt }], { config, autoSession: false }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(timeout), cfg.summarizationTimeout * 1000);
          }),
        ]);
        const content = response.content || "";
        s.setOutput(truncateData({ summary_length: [...content].length }));
        return [{ role: "assistant", content: `[Previous conversation summary: ${content}]` }];
      } catch (e) {
        if (e === timeout) {
          logger.warning("Summarization timed out, using text fallback");
          s.setError("Timeout");
          this.metrics.trackError("context_summarization", timeout, {
            model: cfg.summarizationModel,
            timeout: cfg.summarizationTimeout,
          });
        } else {
          logger.warning("Summarization failed: %s, using text fallback", e);
          s.setError(pyStr(e));
          this.metrics.trackError(
            "context_summarization",
            e instanceof Error ? e : new Error(pyStr(e)),
            { model: cfg.summarizationModel, original_model: model },
          );
        }
        return this.textSummary(messages);
      } finally {
        clearTimeout(timer);
      }
    });
  }

  /** Messages as `ROLE: content[:500]` lines (empty content skipped). */
  formatMessagesForSummary(messages: readonly Dict[]): string {
    const lines: string[] = [];
    for (const msg of messages) {
      const role = (msg.role ?? "unknown") as string;
      // TS-only: media in a part list is summarised as a placeholder line, so the summary records
      // that an image or file was there; its bytes are not sent to the summarizer.
      const content = hasContentParts(msg.content)
        ? contentPreview(msg.content)
        : msg.content || "";
      if (content) lines.push(`${role.toUpperCase()}: ${head(content, 500)}`);
    }
    return lines.join("\n");
  }

  /** A simple text summary without the LLM (first 10 messages, 100 chars each). */
  textSummary(messages: readonly Dict[]): Dict[] {
    const lines = [`Previous conversation (${messages.length} messages):`];
    messages.slice(0, 10).forEach((msg, i) => {
      const role = msg.role ?? "unknown";
      const raw = "content" in msg ? msg.content : "";
      const text = hasContentParts(raw) ? contentPreview(raw) : raw;
      // Python slices None and raises TypeError; the caller then falls back to truncation.
      if (raw === null) throw new TypeError("'NoneType' object is not subscriptable");
      const content = head(text, 100);
      if (content) lines.push(`${i + 1}. ${pyStr(role)}: ${content}...`);
    });
    if (messages.length > 10) lines.push(`... and ${messages.length - 10} more messages`);
    return [{ role: "assistant", content: lines.join("\n") }];
  }
}

let globalManager: ProgressiveContextManager | null = null;

/** The global progressive context manager (`config` is used only on first creation). */
export function getProgressiveContextManager(
  config: ContextManagementConfig | null = null,
): ProgressiveContextManager {
  globalManager ??= new ProgressiveContextManager({ config });
  return globalManager;
}

/** @internal Drop the global manager (tests; Python tests reset the module global). */
export function __resetProgressiveContextManagerForTests(): void {
  globalManager = null;
}
