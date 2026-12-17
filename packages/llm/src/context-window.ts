// Port of continuum/llm/context_window.py: per-model context window management (model limits table,
// token counting, truncation with buffer reservation for the response).
//
// Token counting uses the tokenizer that `@shyftlabs/continuum-llm/tokenizer` registers (js-tiktoken with
// Python tiktoken's model table). Without it, counting takes the same chars // 4 estimate Python
// falls back to when tiktoken is missing. The Gemini model-info lookup is async in TS
// (getModelLimitsAsync): the sync getModelLimits skips it and uses the family defaults (spec 03
// section 4.5).
import { getLogger, pyFloatRepr, pyLen, pyStr, settings } from "@shyftlabs/continuum-core";
import {
  ModelLimits,
  TruncationResult,
  TruncationStrategy,
  ValueError,
} from "./context-window-types.js";

export { ModelLimits, TruncationResult, TruncationStrategy, ValueError };

const logger = getLogger("continuum.llm.context_window");

type Message = Record<string, unknown>;

/** Python truthiness for JSON-shaped values. */
function truthy(v: unknown): boolean {
  if (v === null || v === undefined || v === false || v === 0 || v === "") return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") return Object.keys(v as object).length > 0;
  return true;
}

const isDict = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * The countable text of one content block: its `text`, else a string `content`, else the whole
 * block's `str()` (an Anthropic `tool_use` keeps its payload under `input`, a `tool_result` may
 * nest a list; stringifying counts the payload instead of undercounting it as ~0).
 */
function blockText(block: unknown): string {
  if (!isDict(block)) return pyStr(block);
  if (typeof block.text === "string") return block.text;
  if (typeof block.content === "string") return block.content;
  return pyStr(block);
}

/**
 * True if `msg`, appearing first (after system) in a truncated history, is a tool continuation whose
 * partner call was truncated away: a `tool` message, an assistant with `tool_calls`, or a content
 * list holding a `tool_result` block. Such an orphan makes the next provider call 400.
 */
function isOrphanedToolContinuation(msg: Message): boolean {
  if (msg.role === "tool") return true;
  if (msg.role === "assistant" && truthy(msg.tool_calls)) return true;
  const content = msg.content;
  return Array.isArray(content) && content.some((b) => isDict(b) && b.type === "tool_result");
}

/** A tiktoken-style encoder. */
export interface TokenEncoder {
  encode(text: string): ArrayLike<number>;
}

/** `tiktoken.encoding_for_model(model)`, falling back to `cl100k_base` for unknown models. */
export type EncoderForModel = (model: string) => TokenEncoder;

/** Makes the tokenizer's tables for a model ready, where they load asynchronously. Never rejects. */
export type TokenizerPreload = (model: string) => Promise<void>;

let encoderForModel: EncoderForModel | null = null;
let preloadEncoder: TokenizerPreload | null = null;

/**
 * Set the tokenizer used by `countTokens` (`@shyftlabs/continuum-llm/tokenizer` registers js-tiktoken),
 * and optionally how to make its tables ready ({@link prepareTokenizer}).
 */
export function setTokenizer(
  fn: EncoderForModel | null,
  preload: TokenizerPreload | null = null,
): void {
  encoderForModel = fn;
  preloadEncoder = preload;
}

/**
 * Make the registered tokenizer ready to count for `model`. Its tables load synchronously on Node,
 * Bun and Deno; in a bundled app or a traced deploy they are imported instead, and a count taken
 * before that import settles is the chars // 4 estimate. Async callers await this before counting.
 */
export async function prepareTokenizer(model: string): Promise<void> {
  await preloadEncoder?.(model.split("/").at(-1) as string);
}

/** The fetch used for the Gemini model-info lookup. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Options of {@link ContextWindowManager}. */
export interface ContextWindowManagerOptions {
  /** Default fraction of the window reserved for the response (0.0-1.0). Default 0.25. */
  defaultBufferPercent?: number;
  /** Default truncation strategy. Default KEEP_SYSTEM_AND_RECENT. */
  defaultStrategy?: TruncationStrategy;
  /** The fetch for the Gemini model-info API (default: global fetch). */
  fetch?: FetchLike;
}

/**
 * Manages context window limits for LLM models: limits from hardcoded provider tables (cached),
 * token counting, and automatic truncation with configurable strategies.
 *
 * ```ts
 * const manager = new ContextWindowManager();
 * const limits = manager.getModelLimits("gpt-4o");
 * messages = manager.ensureFits(messages, "gpt-4o");
 * ```
 */
export class ContextWindowManager {
  /**
   * Context (input) window per model, matched by substring in this order: more specific ids precede
   * shorter ones that are a prefix of them (gpt-4o before gpt-4). `auto/` (Smart Gateway tiers) is
   * first so a tier id is never captured by a model key; 128000 is the smallest routable tier.
   */
  static readonly DEFAULT_LIMITS: ReadonlyArray<readonly [string, number]> = [
    ["auto/", 128000],
    ["gpt-5", 272000],
    ["gpt-4o", 128000],
    ["gpt-4o-mini", 128000],
    ["gpt-4o-turbo", 128000],
    ["gpt-4-turbo", 128000],
    ["gpt-4", 8192],
    ["gpt-3.5-turbo", 16385],
    ["o1", 200000],
    ["o3", 200000],
    ["o4", 200000],
    ["claude-haiku-4.5", 200000],
    ["claude-sonnet-4.5", 200000],
    ["claude-opus-4.5", 200000],
    ["claude-3-5-sonnet", 200000],
    ["claude-3-opus", 200000],
    ["claude-3-sonnet", 200000],
    ["claude-3-haiku", 200000],
    ["gemini-2.5-pro", 1000000],
    ["gemini-2.5-flash", 1000000],
    ["gemini-2.5-flash-lite", 1000000],
    ["gemini-1.5-pro", 1000000],
    ["gemini-1.5-flash", 1000000],
    ["gemini-pro", 32000],
  ];

  /**
   * Provider-family fallbacks, checked by substring when no exact key matches (a new id like
   * "claude-opus-4-8" still gets Claude's 200k instead of the crippling 4096).
   */
  static readonly FAMILY_DEFAULTS: ReadonlyArray<readonly [string, number]> = [
    ["claude", 200000],
    ["gemini", 1000000],
    ["gpt", 128000],
  ];

  private readonly defaultBufferPercent: number;
  private readonly defaultStrategy: TruncationStrategy;
  private readonly fetchImpl: FetchLike | undefined;
  private readonly limitsCache = new Map<string, ModelLimits>();

  constructor(options: ContextWindowManagerOptions = {}) {
    this.defaultBufferPercent = options.defaultBufferPercent ?? 0.25;
    this.defaultStrategy = options.defaultStrategy ?? TruncationStrategy.KEEP_SYSTEM_AND_RECENT;
    this.fetchImpl = options.fetch;
  }

  private cacheKey(model: string, responseBufferPercent?: number | null): [string, number] {
    // Python `or`: 0.0 falls back to the default too.
    const buffer = responseBufferPercent || this.defaultBufferPercent;
    return [`${model}:${pyFloatRepr(buffer)}`, buffer];
  }

  /**
   * Context window limits for a model: the hardcoded table, then the provider-family default, then
   * 4096. Does not call the Gemini model-info API (see {@link getModelLimitsAsync}).
   */
  getModelLimits(model: string, responseBufferPercent?: number | null): ModelLimits {
    const [key, buffer] = this.cacheKey(model, responseBufferPercent);
    let limits = this.limitsCache.get(key);
    if (!limits) {
      limits = this.fetchModelLimits(model, buffer, null);
      this.limitsCache.set(key, limits);
    }
    return limits;
  }

  /** {@link getModelLimits} plus the Gemini model-info API for unknown Gemini models. */
  async getModelLimitsAsync(
    model: string,
    responseBufferPercent?: number | null,
  ): Promise<ModelLimits> {
    const [key, buffer] = this.cacheKey(model, responseBufferPercent);
    const cached = this.limitsCache.get(key);
    if (cached) return cached;
    const lower = model.toLowerCase();
    const needsApi =
      !ContextWindowManager.DEFAULT_LIMITS.some(([k]) => lower.includes(k)) &&
      (lower.includes("gemini") || lower.includes("google"));
    const gemini = needsApi ? await this.fetchGeminiLimits(model) : null;
    const limits = this.fetchModelLimits(model, buffer, gemini);
    this.limitsCache.set(key, limits);
    return limits;
  }

  private fetchModelLimits(
    model: string,
    bufferPercent: number,
    gemini: readonly [number, number] | null,
  ): ModelLimits {
    let maxTokens: number | null = null;
    let maxInputTokens: number | null = null;
    let maxOutputTokens: number | null = null;
    const lower = model.toLowerCase();

    // 1. Hardcoded table
    for (const [key, max] of ContextWindowManager.DEFAULT_LIMITS) {
      if (lower.includes(key)) {
        maxTokens = max;
        logger.debug("Using hardcoded limit for %s: %s", model, maxTokens);
        break;
      }
    }
    // 2. Gemini API result (async path only)
    if (maxTokens === null && gemini) {
      [maxInputTokens, maxOutputTokens] = gemini;
      maxTokens = maxInputTokens;
      logger.info(
        "Fetched Gemini limits for %s: input=%s, output=%s",
        model,
        maxInputTokens,
        maxOutputTokens,
      );
    }
    // 3. Provider-family default
    if (maxTokens === null) {
      for (const [family, max] of ContextWindowManager.FAMILY_DEFAULTS) {
        if (lower.includes(family)) {
          maxTokens = max;
          logger.debug("Using %s-family default limit for %s: %s", family, model, maxTokens);
          break;
        }
      }
    }
    // 4. Conservative fallback
    if (maxTokens === null) {
      maxTokens = 4096;
      logger.warning(
        "Unknown context limit for %s, using conservative default: %s",
        model,
        maxTokens,
      );
    }
    return new ModelLimits({
      model,
      maxTokens,
      maxInputTokens,
      maxOutputTokens,
      responseBufferPercent: bufferPercent,
    });
  }

  /** `[inputTokenLimit, outputTokenLimit]` from the Gemini model-info API, or null on failure. */
  private async fetchGeminiLimits(model: string): Promise<[number, number] | null> {
    const apiKey = settings.geminiApiKey;
    if (!apiKey) return null;
    let bare = model.toLowerCase();
    for (const prefix of ["gemini/", "google/"]) {
      if (bare.startsWith(prefix)) {
        bare = bare.slice(prefix.length);
        break;
      }
    }
    // The key goes in a header, never the URL, so it stays out of logs (Python used ?key=).
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(bare)}`;
    try {
      const resp = await (this.fetchImpl ?? fetch)(url, {
        headers: { "x-goog-api-key": apiKey },
        signal: AbortSignal.timeout(5000),
      });
      if (!resp.ok) throw new Error(`HTTP Error ${resp.status}`);
      const data = (await resp.json()) as Record<string, unknown> | null;
      const input = toInt(data?.inputTokenLimit);
      const output = toInt(data?.outputTokenLimit);
      if (input && output) return [input, output];
    } catch (e) {
      logger.debug("Gemini model info API failed for %s: %s", model, e);
    }
    return null;
  }

  /**
   * Count the tokens of `messages` with tiktoken: 4 per message, the content (a string, or each
   * block of a list), OpenAI `tool_calls` (as Python `str()`), the role, plus 2 priming tokens.
   * Falls back to a chars // 4 estimate when counting fails (or no tokenizer is registered).
   */
  countTokens(messages: readonly Message[], model: string): number {
    try {
      if (!encoderForModel) throw new Error("No module named 'tiktoken'");
      const enc = encoderForModel(model.split("/").at(-1) as string);
      const n = (text: unknown): number => {
        if (typeof text !== "string") {
          throw new TypeError(`argument 'text': '${typeof text}' object cannot be converted`);
        }
        return enc.encode(text).length;
      };
      let total = 0;
      for (const msg of messages) {
        total += 4; // per-message overhead
        const content = truthy(msg.content) ? msg.content : "";
        if (typeof content === "string") total += n(content);
        else if (Array.isArray(content)) for (const block of content) total += n(blockText(block));
        // OpenAI tool calls live outside `content`; their arguments can be large.
        if (truthy(msg.tool_calls)) total += n(pyStr(msg.tool_calls));
        total += n(Object.hasOwn(msg, "role") ? msg.role : "");
      }
      return total + 2; // priming tokens
    } catch (e) {
      logger.warning("Token counting failed, using estimate: %s", e);
      let chars = 0;
      for (const msg of messages) {
        const content = msg.content;
        chars += pyLen(
          typeof content === "string" ? content : pyStr(truthy(content) ? content : ""),
        );
        chars += pyLen(pyStr(Object.hasOwn(msg, "role") ? msg.role : ""));
        if (truthy(msg.tool_calls)) chars += pyLen(pyStr(msg.tool_calls));
      }
      return Math.floor(chars / 4);
    }
  }

  /** True if `messages` exceed the model's effective input limit. */
  willExceedLimit(
    messages: readonly Message[],
    model: string,
    responseBufferPercent?: number | null,
  ): boolean {
    const limits = this.getModelLimits(model, responseBufferPercent);
    return this.countTokens(messages, model) > limits.effectiveInputLimit;
  }

  /** Tokens still available for additional content (negative if over the limit). */
  getAvailableTokens(
    messages: readonly Message[],
    model: string,
    responseBufferPercent?: number | null,
  ): number {
    const limits = this.getModelLimits(model, responseBufferPercent);
    return limits.effectiveInputLimit - this.countTokens(messages, model);
  }

  /**
   * Truncate `messages` to fit within the context window.
   *
   * @throws ValueError if the strategy is NONE and the messages exceed the limit.
   */
  truncateMessages<M extends Message>(
    messages: readonly M[],
    model: string,
    strategy?: TruncationStrategy | null,
    responseBufferPercent?: number | null,
  ): [M[], TruncationResult] {
    const used = strategy || this.defaultStrategy;
    const limits = this.getModelLimits(model, responseBufferPercent);
    const originalCount = this.countTokens(messages, model);
    if (originalCount <= limits.effectiveInputLimit) {
      return [
        messages as M[],
        new TruncationResult({
          originalTokenCount: originalCount,
          truncatedTokenCount: originalCount,
          messagesRemoved: 0,
          wasTruncated: false,
          strategyUsed: used,
        }),
      ];
    }
    if (used === TruncationStrategy.NONE) {
      throw new ValueError(
        `Messages (${originalCount} tokens) exceed context limit (${limits.effectiveInputLimit} tokens) and truncation is disabled`,
      );
    }
    let truncated: M[];
    if (used === TruncationStrategy.OLDEST_FIRST) {
      truncated = this.truncateOldestFirst(messages, limits, model);
    } else if (used === TruncationStrategy.KEEP_SYSTEM_AND_RECENT) {
      truncated = this.truncateKeepSystemAndRecent(messages, limits, model);
    } else if (used === TruncationStrategy.SMART) {
      truncated = this.truncateSmart(messages, limits, model);
    } else {
      truncated = [...messages];
    }

    // Repair the boundary: the strategies drop oldest messages without regard to tool pairing, so
    // the first kept turn (after the leading system messages) can be an orphaned tool result.
    let i = 0;
    while (i < truncated.length && (truncated[i] as M).role === "system") i++;
    while (i < truncated.length && isOrphanedToolContinuation(truncated[i] as M)) {
      truncated.splice(i, 1);
    }

    const truncatedCount = this.countTokens(truncated, model);
    logger.info(
      "Truncated messages from %s to %s tokens (removed %s messages) using %s",
      originalCount,
      truncatedCount,
      messages.length - truncated.length,
      used,
    );
    return [
      truncated,
      new TruncationResult({
        originalTokenCount: originalCount,
        truncatedTokenCount: truncatedCount,
        messagesRemoved: messages.length - truncated.length,
        wasTruncated: true,
        strategyUsed: used,
      }),
    ];
  }

  /** Remove the oldest non-system messages first (then the oldest of all) until under the limit. */
  private truncateOldestFirst<M extends Message>(
    messages: readonly M[],
    limits: ModelLimits,
    model: string,
  ): M[] {
    const result = [...messages];
    while (result.length > 1 && this.countTokens(result, model) > limits.effectiveInputLimit) {
      const i = result.findIndex((m) => m.role !== "system");
      result.splice(i === -1 ? 0 : i, 1);
    }
    return result;
  }

  /** Keep the system messages and the most recent messages that fit, newest first. */
  private truncateKeepSystemAndRecent<M extends Message>(
    messages: readonly M[],
    limits: ModelLimits,
    model: string,
  ): M[] {
    const system = messages.filter((m) => m.role === "system");
    const others = messages.filter((m) => m.role !== "system");
    let available = limits.effectiveInputLimit - this.countTokens(system, model);
    const kept: M[] = [];
    for (const msg of [...others].reverse()) {
      const tokens = this.countTokens([msg], model);
      if (tokens > available) break;
      kept.push(msg);
      available -= tokens;
    }
    return [...system, ...kept.reverse()];
  }

  /** Keep the system messages, the first user message, and the recent messages that fit. */
  private truncateSmart<M extends Message>(
    messages: readonly M[],
    limits: ModelLimits,
    model: string,
  ): M[] {
    const system = messages.filter((m) => m.role === "system");
    const others = messages.filter((m) => m.role !== "system");
    if (others.length === 0) return system;
    const firstUserIdx = others.findIndex((m) => m.role === "user");
    const result = [...system];
    // Python `if first_user_msg:` (an empty dict is falsy, but a user message always has a role).
    if (firstUserIdx >= 0) result.push(others[firstUserIdx] as M);
    let available = limits.effectiveInputLimit - this.countTokens(result, model);
    const recent = firstUserIdx >= 0 ? others.slice(firstUserIdx + 1) : others;
    const toAdd: M[] = [];
    for (const msg of [...recent].reverse()) {
      const tokens = this.countTokens([msg], model);
      if (tokens > available) break;
      toAdd.push(msg);
      available -= tokens;
    }
    return [...result, ...toAdd.reverse()];
  }

  /** Ensure `messages` fit within the context window, truncating if needed. */
  ensureFits<M extends Message>(
    messages: readonly M[],
    model: string,
    strategy?: TruncationStrategy | null,
    responseBufferPercent?: number | null,
  ): M[] {
    return this.truncateMessages(messages, model, strategy, responseBufferPercent)[0];
  }

  /** Clear the model limits cache. */
  clearCache(): void {
    this.limitsCache.clear();
  }
}

/** Python `int(x)` for the numbers and integer strings a JSON API returns; null otherwise. */
function toInt(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "string" && /^\s*[+-]?\d+\s*$/.test(v)) return Number.parseInt(v, 10);
  return null;
}

let globalManager: ContextWindowManager | null = null;

/** The global context window manager. */
export function getContextWindowManager(): ContextWindowManager {
  globalManager ??= new ContextWindowManager();
  return globalManager;
}
