// Port of continuum/llm/client.py: the unified LLM client (rate limiter and option types in
// client-support.ts). The step order of chat() is load-bearing (spec 03 §3.2). Sync methods are
// dropped (spec 03 §4.2): complete() and stream() are deprecated aliases of chat() and chatStream().
import {
  compareCodePoints,
  getLogger,
  type ISessionClient,
  locateContainer,
  logContent,
  logId,
  logOpts,
  ModelAccessDeniedError,
  pyFixed,
  pyStrip,
  resolveActivePolicy,
  settings,
} from "@shyftlabs/continuum-core";
import { getCurrentSessionId, observe } from "@shyftlabs/continuum-observability";
import { getLangfuseMetadata, setupLangfuse } from "./callbacks.js";
import {
  type ChatOptions,
  type ChatStreamOptions,
  chatInput,
  chatStreamInput,
  type Dict,
  type LLMClientOptions,
  LLMRateLimiter,
  type MessageInput,
  type PolicyGateOptions,
  runWithDeadline,
  SUPPORTED_MODELS,
  type ToolInput,
} from "./client-support.js";
import { LLMConfig } from "./config.js";
import { getProgressiveContextManager } from "./context-management.js";
import { getContextWindowManager } from "./context-window.js";
import { type PriorityDispatcher, TwoLevelDispatcher } from "./dispatcher.js";
import { importSibling } from "./import-sibling.js";
import type { ProviderLike } from "./providers/base.js";
import { getProvider } from "./providers/registry.js";
import { looksLikeJson, schemaFromResponseFormat } from "./structured-output.js";
import { ChatMessage, type LLMResponse, type StreamChunk } from "./types.js";
import { hardenUntrustedToolContent } from "./untrusted-content.js";
import { supportsToolsWithJsonMode } from "./utils.js";
// Register tiktoken so countTokens matches Python, not the chars // 4 estimate (03-WP5 handoff).
import "./tokenizer.js";

const logger = getLogger("continuum.llm.client");

/** The Headroom compressor as the client uses it (`@shyftlabs/continuum-headroom`, loaded on demand). */
export interface HeadroomCompressorLike {
  apply(messages: Dict[], model: string): Promise<Dict[]>;
}

// The optional package is imported by a non-literal name so @shyftlabs/continuum-llm needs no type dependency
// on it (Python imports it lazily, only when headroom_enabled).
const HEADROOM_PACKAGE = "@shyftlabs/continuum-headroom";

/** Seams the tests replace (Python tests patch these module attributes). */
export const internals: {
  getProvider: (config: LLMConfig) => ProviderLike;
  getHeadroomCompressor: () => Promise<HeadroomCompressorLike>;
  getProgressiveContextManager: typeof getProgressiveContextManager;
  getSessionClient: () => ISessionClient;
  setupLangfuse: () => boolean;
  getLangfuseMetadata: typeof getLangfuseMetadata;
} = {
  getProvider: (config) => getProvider(config),
  getHeadroomCompressor: async () => {
    const mod = await importSibling<{ getHeadroomCompressor(): HeadroomCompressorLike }>(
      HEADROOM_PACKAGE,
    );
    return mod.getHeadroomCompressor();
  },
  getProgressiveContextManager: (config) => getProgressiveContextManager(config),
  // The runtime Container (registered with core's locator) narrowed to ISessionClient: llm
  // cannot import @shyftlabs/continuum-runtime, which depends on it.
  getSessionClient: () => locateContainer().sessionClient as ISessionClient,
  setupLangfuse: () => setupLangfuse(),
  getLangfuseMetadata: (options) => getLangfuseMetadata(options),
};

/**
 * Unified LLM client that routes to OpenAI, Anthropic, or Gemini based on the model name in
 * LLMConfig.
 *
 * All LLM calls are automatically traced via `observe`. Session management and context compression
 * are handled transparently.
 */
export class LLMClient {
  defaultConfig: LLMConfig;
  langfuseEnabled: boolean;
  rateLimiter: LLMRateLimiter | null = null;
  /** `${providerName}\0${model}` pairs already reported by logSchemaEnforcement. */
  private readonly schemaModeLogged = new Set<string>();
  private readonly dispatcher: PriorityDispatcher | TwoLevelDispatcher | null;

  /** SDK exponential backoff between retries is capped at ~8s per retry. */
  static readonly RETRY_BACKOFF_CAP_S: number = 8;

  constructor(options: LLMClientOptions = {}) {
    this.defaultConfig = options.config || new LLMConfig();
    this.langfuseEnabled = options.enableLangfuse ?? true;
    this.dispatcher = options.dispatcher ?? null;
    const rpm = this.defaultConfig.rateLimitRpm;
    if (rpm && rpm > 0) this.rateLimiter = new LLMRateLimiter(rpm);
    if (this.langfuseEnabled) {
      try {
        internals.setupLangfuse();
      } catch {
        logger.warning("Langfuse setup skipped (not configured or unavailable)");
      }
    }
    // Python's @observe decorators; names and capture flags appear in shared Langfuse traces.
    this.chat = observe({ name: "llm_chat", captureOutput: true, inputMapper: chatInput })(
      this.chat,
    );
    this.chatStream = observe({
      name: "llm_chat_stream",
      captureOutput: false,
      inputMapper: chatStreamInput,
    })(this.chatStream);
    this.getModelInfo = observe({
      name: "llm_get_model_info",
      captureOutput: true,
      inputMapper: (model?: string | null) => ({ model: model ?? null }),
    })(this.getModelInfo);
    this.countTokens = observe({
      name: "llm_count_tokens",
      captureOutput: true,
      inputMapper: (messages: unknown, model?: string | null) => ({
        messages,
        model: model ?? null,
      }),
    })(this.countTokens);
  }

  /** @internal Messages as provider dicts (raw dicts and ChatMessage objects share one shape). */
  convertMessages(messages: readonly MessageInput[]): Dict[] {
    return [...messages] as Dict[];
  }

  /** @internal Tools as provider dicts; null stays null. */
  convertTools(tools: readonly ToolInput[] | null | undefined): Dict[] | null {
    return tools == null ? null : ([...tools] as Dict[]);
  }

  /** @internal Langfuse metadata for a call, with the available tool names. */
  buildMetadata(tools: Dict[] | null = null, traceMetadata: Dict | null = null): Dict {
    if (!this.langfuseEnabled) return traceMetadata || {};
    const metadata = internals.getLangfuseMetadata({ customMetadata: traceMetadata });
    if (tools && tools.length > 0) {
      metadata.tools_available = tools.map(
        (t) => (t.function as Dict | undefined)?.name ?? "unknown",
      );
    }
    return metadata;
  }

  /** @internal Disable JSON mode when tools are present and the model doesn't support both. */
  applyJsonModeCompat(config: LLMConfig, toolsDict: Dict[] | null): LLMConfig {
    if (toolsDict && toolsDict.length > 0 && (config.jsonMode || config.responseFormat)) {
      if (!supportsToolsWithJsonMode(config.model, config.customLlmProvider)) {
        logger.warning(
          "Model '%s' does not support tools + JSON mode simultaneously. Disabling JSON mode to allow tool usage.",
          config.model,
        );
        return config.withOverrides({ jsonMode: false, responseFormat: null });
      }
    }
    return config;
  }

  /** @internal */
  logJsonModeStatus(config: LLMConfig): void {
    if (config.jsonMode) logger.info("JSON mode active: json_object for model %s", config.model);
    else if (config.responseFormat != null) {
      logger.info("JSON mode active: schema for model %s", config.model);
    }
  }

  /** @internal Say once, per provider+model, whether the requested schema is enforced natively. */
  logSchemaEnforcement(provider: ProviderLike, config: LLMConfig): void {
    if (schemaFromResponseFormat(config.responseFormat) === null) return;
    const name =
      (provider.constructor as { providerName?: string } | undefined)?.providerName ??
      provider.constructor?.name ??
      "object";
    const key = `${name}\0${config.model}`;
    if (this.schemaModeLogged.has(key)) return;
    this.schemaModeLogged.add(key);
    if (typeof provider.supportsNativeSchema === "function" && provider.supportsNativeSchema()) {
      logger.info("Structured output for %s: schema enforced natively by %s", config.model, name);
    } else {
      logger.warning(
        "Structured output for %s: %s cannot enforce a schema, so the shape is only requested in the prompt and parsed back out. Malformed answers are retried, not prevented.",
        config.model,
        name,
      );
    }
  }

  /** @internal Warn when JSON mode is on and the answer is not recoverable JSON. */
  validateJsonResponse(content: string | null | undefined, config: LLMConfig): void {
    if (!(config.jsonMode || config.responseFormat) || !content) return;
    if (!looksLikeJson(content)) {
      logger.warning(
        "LLM response is not JSON despite JSON mode being enabled",
        logOpts({ extra: { model: config.model, preview: logContent(pyStrip(content)) } }),
      );
    }
  }

  /** @internal */
  getProviderFromModel(model: string): string {
    if (model.includes("/")) return model.split("/")[0] as string;
    if (model.startsWith("gpt")) return "openai";
    if (model.startsWith("claude")) return "anthropic";
    if (model.startsWith("gemini")) return "google";
    return "unknown";
  }

  /**
   * Hard wall-clock ceiling for one completion, covering every SDK retry: `timeout × (retries+1)`
   * plus the inter-retry backoff. Null (no deadline) when `timeout` is unset or non-positive.
   */
  static totalLlmDeadline(config: LLMConfig): number | null {
    const timeout = config.timeout;
    if (!timeout || timeout <= 0) return null;
    const retries = Math.max(0, config.maxRetries || 0);
    return timeout * (retries + 1) + retries * LLMClient.RETRY_BACKOFF_CAP_S;
  }

  /** Headroom, then summarisation/truncation, then untrusted-content hardening (shared steps). */
  private async prepareMessages(
    messagesDict: Dict[],
    config: LLMConfig,
    hasTools: boolean,
    streaming: boolean,
  ): Promise<Dict[]> {
    // Headroom runs BEFORE the summarizer so its threshold check sees post-Headroom counts.
    // Fail-open/closed lives inside apply(): no try here.
    if (settings.headroomEnabled) {
      messagesDict = await (await internals.getHeadroomCompressor()).apply(
        messagesDict,
        config.model,
      );
    }
    try {
      const contextManager = internals.getProgressiveContextManager();
      if (contextManager.config.enabled) {
        const [compressed, result] = await contextManager.compressIfNeeded(
          messagesDict,
          config.model,
        );
        messagesDict = compressed;
        if (result.wasCompressed && streaming) {
          logger.info(
            "Context compressed before streaming: %s → %s tokens",
            result.originalTokenCount,
            result.compressedTokenCount,
          );
        } else if (result.wasCompressed) {
          logger.info(
            "Context compressed: %s → %s tokens (%s ratio)",
            result.originalTokenCount,
            result.compressedTokenCount,
            `${pyFixed(result.compressionRatio * 100, 1)}%`,
          );
        }
      }
    } catch (e) {
      logger.warning("Context management failed, continuing without compression: %s", e);
    }
    // F2: last transform before the provider call; the system instruction only for tool users.
    if (settings.untrustedToolContentHardening) {
      messagesDict = hardenUntrustedToolContent(messagesDict, {
        addSystemInstruction: hasTools,
      }) as Dict[];
    }
    return messagesDict;
  }

  /**
   * Asynchronous chat completion, the primary method. Session history is loaded and saved
   * automatically.
   *
   * `policyStore`/`policySubject`/`dataLabels`: optional data-label model-routing gate. The run's
   * labels are folded into the policy subjects and the model is checked as `llm:<model>` before any
   * provider is selected; a deny throws ModelAccessDeniedError.
   */
  async chat(messages: MessageInput[], options: ChatOptions = {}): Promise<LLMResponse> {
    const { tools = null, toolChoice = null, autoSession = true } = options;
    let config = options.config || this.defaultConfig;
    const sessionId = options.sessionId || getCurrentSessionId();

    let messagesDict: Dict[];
    if (sessionId && autoSession) {
      try {
        const sessionClient = internals.getSessionClient();
        messagesDict = this.convertMessages(messages);
        if (sessionClient.isEnabled) {
          const history = await sessionClient.getConversationHistory(sessionId);
          if (history.length > 0) {
            const historyDicts = history.map((m) =>
              typeof (m as { toDict?: unknown }).toDict === "function"
                ? (m as { toDict(): Dict }).toDict()
                : (m as Dict),
            );
            messagesDict = [...historyDicts, ...this.convertMessages(messages)];
            logger.debug(
              "Loaded %s messages from session: %s",
              history.length,
              logId(sessionId),
              logOpts({ extra: { total_messages: messagesDict.length } }),
            );
          }
        }
      } catch (e) {
        logger.warning("Failed to load session history: %s, continuing with provided messages", e);
        messagesDict = this.convertMessages(messages);
      }
    } else {
      messagesDict = this.convertMessages(messages);
    }

    const hasTools = tools != null && tools.length > 0;
    messagesDict = await this.prepareMessages(messagesDict, config, hasTools, false);

    const toolsDict = this.convertTools(tools);
    config = this.applyJsonModeCompat(config, toolsDict);
    this.logJsonModeStatus(config);
    this.enforceModelRoutingPolicy(config.model, options);

    if (this.rateLimiter) await this.rateLimiter.acquire();

    const provider = internals.getProvider(config);
    this.logSchemaEnforcement(provider, config);
    logger.debug("Async completion: model=%s", config.model);

    // Wraps the provider call only (not the dispatcher queue wait); the abort cancels the request.
    const deadline = LLMClient.totalLlmDeadline(config);
    const effective = config;
    const acomplete = (): Promise<LLMResponse> =>
      runWithDeadline(deadline, effective, (signal) =>
        signal
          ? provider.acomplete(messagesDict, effective, toolsDict, toolChoice, { signal })
          : provider.acomplete(messagesDict, effective, toolsDict, toolChoice),
      );

    let response: LLMResponse;
    if (this.dispatcher instanceof TwoLevelDispatcher) {
      response = await this.dispatcher.dispatch(
        acomplete,
        options.stagePriority ?? 5,
        options.priority ?? 5,
      );
    } else if (this.dispatcher) {
      response = await this.dispatcher.dispatch(acomplete, options.priority ?? 5);
    } else {
      response = await acomplete();
    }
    this.validateJsonResponse(response.content, config);

    if (sessionId && autoSession) await this.saveToSession(sessionId, messages, response);
    return response;
  }

  /** Step 15: save the new user messages and the assistant answer (failures only warn). */
  private async saveToSession(
    sessionId: string,
    messages: MessageInput[],
    response: LLMResponse,
  ): Promise<void> {
    try {
      const sessionClient = internals.getSessionClient();
      if (!sessionClient.isEnabled) return;
      for (const msg of this.convertMessages(messages)) {
        if (msg.role === "user" && msg.content) {
          await sessionClient.addMessage(sessionId, ChatMessage.parse(msg), {
            storeInMemory: true,
          });
        }
      }
      const assistant = ChatMessage.parse({
        role: "assistant",
        content: response.content,
        tool_calls: response.tool_calls,
        function_call: response.function_call,
      });
      const storeInMemory =
        response.content != null &&
        pyStrip(response.content) !== "" &&
        !(response.tool_calls && response.tool_calls.length > 0);
      await sessionClient.addMessage(sessionId, assistant, { storeInMemory });
      logger.debug("Saved messages to session: %s", logId(sessionId));
    } catch (e) {
      logger.warning("Failed to save messages to session: %s", e);
    }
  }

  /**
   * Data-label model-routing gate, shared by chat() and chatStream(). Explicit options win;
   * otherwise the ambient run policy is used. Throws ModelAccessDeniedError on deny.
   */
  enforceModelRoutingPolicy(model: string, options: PolicyGateOptions = {}): void {
    const [store, subject, labels] = resolveActivePolicy(
      options.policyStore,
      options.policySubject,
      options.dataLabels,
    );
    if (store === null || subject === null) return;
    const subjects =
      labels && labels.size > 0 ? [subject, ...[...labels].sort(compareCodePoints)] : subject;
    const decision = store.check(subjects, `llm:${model}`);
    if (!decision.allowed) {
      throw new ModelAccessDeniedError({
        model,
        policyName: decision.policyName,
        subject,
        denialMessage: decision.denialMessage,
      });
    }
  }

  /**
   * Asynchronous streaming chat completion. Intentionally skips session load/save, the rate
   * limiter, the deadline and the dispatcher (as Python).
   */
  async *chatStream(
    messages: MessageInput[],
    options: ChatStreamOptions = {},
  ): AsyncGenerator<StreamChunk, void, undefined> {
    const { tools = null, toolChoice = null } = options;
    let config = options.config || this.defaultConfig;
    const messagesDict = await this.prepareMessages(
      this.convertMessages(messages),
      config,
      tools != null && tools.length > 0,
      true,
    );
    const toolsDict = this.convertTools(tools);
    config = this.applyJsonModeCompat(config, toolsDict);
    this.enforceModelRoutingPolicy(config.model, options);

    const provider = internals.getProvider(config);
    this.logSchemaEnforcement(provider, config);
    logger.debug("Async stream: model=%s", config.model);
    yield* provider.astream(messagesDict, config, toolsDict, toolChoice);
  }

  /** Context window information for a model (`ModelLimits.toDict()`), or `{}` on error. */
  async getModelInfo(model: string | null = null): Promise<Dict> {
    const name = model || this.defaultConfig.model;
    try {
      return (await getContextWindowManager().getModelLimitsAsync(name)).toDict();
    } catch (e) {
      logger.warning("Could not get model info for %s: %s", name, e);
      return {};
    }
  }

  /** The list of known supported models. */
  getSupportedModels(): string[] {
    return [...SUPPORTED_MODELS];
  }

  /** Count tokens for a list of messages (0 on error). */
  countTokens(messages: MessageInput[], model: string | null = null): number {
    const name = model || this.defaultConfig.model;
    try {
      return getContextWindowManager().countTokens(this.convertMessages(messages), name);
    } catch (e) {
      logger.warning("Token counting failed: %s", e);
      return 0;
    }
  }

  /** Alias for chat(). */
  acomplete(messages: MessageInput[], options: ChatOptions = {}): Promise<LLMResponse> {
    return this.chat(messages, options);
  }

  /**
   * @deprecated Alias for chat(). Python's sync `complete` skipped hardening, compression and the
   * policy gate; this one goes through them (spec 03 §4.2).
   */
  complete(messages: MessageInput[], options: ChatOptions = {}): Promise<LLMResponse> {
    return this.chat(messages, options);
  }

  /** @deprecated Alias for chatStream() (Python's sync `stream`; see {@link LLMClient.complete}). */
  stream(
    messages: MessageInput[],
    options: ChatStreamOptions = {},
  ): AsyncGenerator<StreamChunk, void, undefined> {
    return this.chatStream(messages, options);
  }
}
