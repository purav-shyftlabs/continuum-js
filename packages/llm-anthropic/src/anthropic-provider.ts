// Port of continuum/llm/providers/anthropic_provider.py: Anthropic Claude via the @anthropic-ai/sdk.
// Converts between the OpenAI-style messages used throughout Continuum and Anthropic's native
// format. The sync `complete`/`stream` pair is dropped (spec 03 section 4.2).

import type Anthropic from "@anthropic-ai/sdk";
import { getLogger, pyStrip } from "@shyftlabs/continuum-core";
import {
  BaseProvider,
  forcesStructuredTool,
  LLMAuthenticationError,
  type LLMConfig,
  LLMContextLengthError,
  LLMError,
  type LLMErrorOptions,
  LLMInvalidRequestError,
  LLMRateLimitError,
  LLMResponse,
  LLMServiceUnavailableError,
  LLMTimeoutError,
  type ProviderCallOptions,
  type ProviderMessage,
  type ProviderTool,
  type ProviderToolChoice,
  STRUCTURED_OUTPUT_TOOL,
  STRUCTURED_OUTPUT_TOOL_DESCRIPTION,
  StreamChunk,
  schemaFromResponseFormat,
  toProviderContent,
  unwrapStructuredToolCall,
} from "@shyftlabs/continuum-llm";
import { anthropicSdk, loadAnthropicSdk, loadedAnthropicSdk } from "./sdk.js";
import { flushSseOn } from "./sse-flush.js";
import { applyReasoningEffort } from "./thinking.js";

const logger = getLogger("continuum.llm.providers.anthropic_provider");

const PROVIDER = "anthropic";

/** A `fetch` the SDK can be handed (08-WP5 cassettes replay through it). */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Python-style request kwargs (snake_case, `timeout` in seconds). */
export type AnthropicKwargs = Record<string, unknown>;

/** Constructor options for {@link AnthropicProvider}. */
export interface AnthropicProviderOptions {
  /** null/undefined leaves the SDK default (the ANTHROPIC_API_KEY env var). */
  apiKey?: string | null;
  /** Wired into the SDK client; null leaves the SDK default (2). */
  maxRetries?: number | null;
  /** The fetch the SDK uses (cassette replay, tests). */
  fetch?: FetchLike;
}

type Dict = Record<string, unknown>;

const isDict = (v: unknown): v is Dict => v !== null && typeof v === "object" && !Array.isArray(v);

/** Python truthiness for JSON-shaped values. */
function truthy(v: unknown): boolean {
  if (v === null || v === undefined || v === false || v === 0 || v === "") return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") return Object.keys(v as object).length > 0;
  return true;
}

/** Python `d.get(key, default)`: the default only when the key is absent. */
const get = (d: Dict, key: string, dflt: unknown): unknown =>
  Object.hasOwn(d, key) ? d[key] : dflt;

/** Python `json.loads(args)` for a tool call's arguments, `{}` when they do not decode. */
function loadArgs(args: unknown): unknown {
  if (typeof args !== "string") {
    // json.loads raises TypeError (not JSONDecodeError) for a non-string, which is not caught.
    throw new TypeError(`the JSON object must be str, bytes or bytearray, not ${typeof args}`);
  }
  try {
    return JSON.parse(args);
  } catch {
    return {};
  }
}

/** Calls Anthropic Claude directly via the @anthropic-ai/sdk. */
export class AnthropicProvider extends BaseProvider {
  static override readonly providerName: string = "AnthropicProvider";

  /**
   * Models learned at runtime to reject an explicit `temperature` (Claude 4.6+ adaptive-thinking
   * models return a 400 if one is supplied). Class-level on purpose: getProvider() builds a fresh
   * provider per call, so the lesson must outlive the instance.
   */
  static readonly tempUnsupported: Set<string> = new Set();

  private _client: Anthropic | undefined;
  private readonly _clientOptions: ConstructorParameters<typeof Anthropic>[0];

  /**
   * The SDK client (Python `_client` / `_async_client`), built on first use so it can come from the
   * SDK loaded by name (loadAnthropicSdk) where the synchronous load cannot reach it. Public so tests
   * can stub `messages`.
   */
  get client(): Anthropic {
    if (!this._client) {
      this._client = new (anthropicSdk())(this._clientOptions);
      flushSseOn(this._client);
    }
    return this._client;
  }

  set client(client: Anthropic) {
    this._client = client;
  }

  constructor(options: AnthropicProviderOptions = {}) {
    super();
    const opts: ConstructorParameters<typeof Anthropic>[0] = {
      apiKey: options.apiKey ?? undefined,
    };
    // Wire the configured retry budget into the SDK; without it llm_max_retries did nothing.
    if (options.maxRetries != null) opts.maxRetries = options.maxRetries;
    if (options.fetch) opts.fetch = options.fetch as never;
    this._clientOptions = opts;
  }

  /** Yes: via forced tool use (see {@link schemaToolKwargs}). */
  static override supportsNativeSchema(): boolean {
    return true;
  }

  /** Strip the `anthropic/` then `claude/` routing prefix. */
  normalizeModel(model: string): string {
    return removePrefix(removePrefix(model, "anthropic/"), "claude/");
  }

  /** True if `e` is a 400 specifically about the temperature parameter. */
  static isTemperatureRejection(e: unknown): boolean {
    const sdk = loadedAnthropicSdk();
    return (
      sdk !== undefined &&
      e instanceof sdk.BadRequestError &&
      e.message.toLowerCase().includes("temperature")
    );
  }

  /**
   * Record that this model rejects temperature and strip it from `kwargs`. True if temperature was
   * present and removed (a retry is worth attempting).
   */
  markTempUnsupported(kwargs: AnthropicKwargs): boolean {
    if (!Object.hasOwn(kwargs, "temperature")) return false;
    const model = get(kwargs, "model", "") as string;
    AnthropicProvider.tempUnsupported.add(model);
    delete kwargs.temperature;
    logger.warning(
      "Model '%s' rejected an explicit temperature; retrying without it and omitting it for this model for the rest of this process.",
      model,
    );
    return true;
  }

  /**
   * Split OpenAI-format messages into `[system, anthropicMessages]`. Anthropic takes the system
   * prompt as a top-level param; tool results become `tool_result` blocks inside user messages and
   * assistant tool calls become `tool_use` blocks. Roles other than system/tool/assistant/user
   * (including the legacy `function`) are dropped, as in Python.
   */
  splitMessages(messages: readonly ProviderMessage[]): [string | Dict[] | null, Dict[]] {
    const systemBlocks: Dict[] = [];
    const out: Dict[] = [];
    for (const msg of messages) {
      const role = get(msg, "role", "");
      // TS-only multimodal parts are validated and become image / document blocks (user messages
      // only); any other content, strings and text-block lists included, passes unchanged.
      const content = toProviderContent(role, msg.content, "anthropic");
      if (role === "system") {
        if (truthy(content)) {
          const block: Dict = { type: "text", text: content };
          if (truthy(msg.cache_control)) block.cache_control = msg.cache_control;
          systemBlocks.push(block);
        }
      } else if (role === "tool") {
        const toolResult = {
          type: "tool_result",
          tool_use_id: get(msg, "tool_call_id", ""),
          content: truthy(content) ? content : "",
        };
        const last = out.at(-1);
        if (last && last.role === "user") {
          // Merge into the previous user message. A plain-string user message is REPLACED by the
          // tool_result list, losing its text: a preserved Python quirk. The list is copied rather
          // than appended to in place, so the caller's message is never mutated.
          last.content = Array.isArray(last.content) ? [...last.content, toolResult] : [toolResult];
        } else {
          out.push({ role: "user", content: [toolResult] });
        }
      } else if (role === "assistant") {
        const toolCalls = msg.tool_calls;
        if (truthy(toolCalls)) {
          const blocks: Dict[] = [];
          if (truthy(content)) blocks.push({ type: "text", text: content });
          for (const tc of toolCalls as Dict[]) {
            const func = get(tc, "function", {}) as Dict;
            blocks.push({
              type: "tool_use",
              id: get(tc, "id", ""),
              name: get(func, "name", ""),
              input: loadArgs(get(func, "arguments", "{}")),
            });
          }
          out.push({ role: "assistant", content: blocks });
        } else {
          out.push({ role: "assistant", content: truthy(content) ? content : "" });
        }
      } else if (role === "user") {
        out.push({ role: "user", content: truthy(content) ? content : "" });
      }
    }
    let system: string | Dict[] | null;
    if (systemBlocks.length === 0) system = null;
    else if (systemBlocks.some((b) => Object.hasOwn(b, "cache_control"))) system = systemBlocks;
    else {
      const texts = systemBlocks.map((b) => b.text);
      // Python's "\n\n".join raises on non-str content (e.g. a block list in a system message).
      const bad = texts.findIndex((t) => typeof t !== "string");
      if (bad >= 0) throw new TypeError(`sequence item ${bad}: expected str instance`);
      system = texts.join("\n\n");
    }
    return [system, out];
  }

  /** Convert OpenAI tool dicts to Anthropic's `{name, description, input_schema}`. */
  convertTools(tools: readonly ProviderTool[] | null | undefined): Dict[] | null {
    if (!tools?.length) return null;
    return tools.map((tool) => {
      const func = get(tool, "function", {}) as Dict;
      return {
        name: get(func, "name", ""),
        description: get(func, "description", ""),
        input_schema: get(func, "parameters", { type: "object", properties: {} }),
      };
    });
  }

  /** `auto`→auto, `required`→any, `none`→null, `{function: {name}}`→that tool, else auto. */
  convertToolChoice(toolChoice: ProviderToolChoice | null | undefined): Dict | null {
    if (toolChoice == null) return null;
    if (toolChoice === "auto") return { type: "auto" };
    if (toolChoice === "required") return { type: "any" };
    if (toolChoice === "none") return null;
    if (isDict(toolChoice) && Object.hasOwn(toolChoice, "function")) {
      return { type: "tool", name: (toolChoice.function as Dict).name };
    }
    return { type: "auto" };
  }

  /**
   * Declare the throwaway schema tool and leave the model no alternative, in Anthropic's own
   * spelling (`input_schema`, `tool_choice: {type: "tool", name}`).
   */
  static schemaToolKwargs(schema: Dict): Dict {
    return {
      tools: [
        {
          name: STRUCTURED_OUTPUT_TOOL,
          description: STRUCTURED_OUTPUT_TOOL_DESCRIPTION,
          input_schema: schema,
        },
      ],
      tool_choice: { type: "tool", name: STRUCTURED_OUTPUT_TOOL },
    };
  }

  /**
   * Build the Anthropic request. `enforceSchema` opts into forced tool use for a requested output
   * schema; it is off by default because streaming cannot use it (a forced tool answers with
   * `input_json_delta` and no text, so the stream would go silently empty). acomplete turns it on.
   */
  buildKwargs(
    messages: readonly ProviderMessage[],
    config: LLMConfig,
    tools: readonly ProviderTool[] | null | undefined,
    toolChoice: ProviderToolChoice | null | undefined,
    { enforceSchema = false }: { enforceSchema?: boolean } = {},
  ): AnthropicKwargs {
    let [system, anthropicMessages] = this.splitMessages(messages);
    const model = this.normalizeModel(config.model);
    const kwargs: AnthropicKwargs = {
      model,
      messages: anthropicMessages,
      max_tokens: config.maxTokens || 4096,
    };
    // Forcing the synthetic tool would take the caller's own tools off the table, so tool-calling
    // turns keep the prompt-only floor.
    const schema = tools?.length ? null : schemaFromResponseFormat(config.responseFormat);
    if (enforceSchema && schema !== null) {
      Object.assign(kwargs, AnthropicProvider.schemaToolKwargs(schema));
    } else if (config.jsonMode || truthy(config.responseFormat)) {
      if (Array.isArray(system)) {
        // Python concatenates a str onto the cache_control block list and raises; preserved.
        throw new TypeError('can only concatenate list (not "str") to list');
      }
      system = pyStrip(`${system ?? ""}\nRespond with valid JSON only.`);
    }
    if (truthy(system)) kwargs.system = system;
    if (config.temperature != null && !AnthropicProvider.tempUnsupported.has(model)) {
      kwargs.temperature = config.temperature;
    }
    if (config.topP != null) kwargs.top_p = config.topP;
    if (config.stop != null) {
      kwargs.stop_sequences = Array.isArray(config.stop) ? config.stop : [config.stop];
    }
    if (config.timeout) kwargs.timeout = config.timeout;
    const anthropicTools = this.convertTools(tools);
    if (anthropicTools) {
      kwargs.tools = anthropicTools;
      const tc = this.convertToolChoice(toolChoice);
      if (truthy(tc)) kwargs.tool_choice = tc;
    }
    applyReasoningEffort(kwargs, config.reasoningEffort ?? null);
    return kwargs;
  }

  /** Build the LLMResponse, undoing the forced-tool delivery if used. */
  static toResponse(raw: unknown, config: LLMConfig, kwargs: AnthropicKwargs): LLMResponse {
    const response = LLMResponse.fromAnthropicResponse(raw as never, config.model);
    return forcesStructuredTool(kwargs) ? unwrapStructuredToolCall(response) : response;
  }

  /** Python `_handle_exception`: the classified error to throw (always wrapping). */
  handleException(e: unknown, model: string): LLMError {
    const err = e instanceof Error ? e : new Error(String(e));
    const opts: LLMErrorOptions = {
      model,
      provider: PROVIDER,
      originalError: err,
      context: { model, provider: PROVIDER },
    };
    const msg = err.message;
    const sdk = loadedAnthropicSdk();
    if (!sdk) return new LLMError(msg, opts);
    if (e instanceof sdk.AuthenticationError) return new LLMAuthenticationError(msg, opts);
    if (e instanceof sdk.RateLimitError) return new LLMRateLimitError(msg, opts);
    // Before the connection check: APIConnectionTimeoutError extends APIConnectionError.
    if (e instanceof sdk.APIConnectionTimeoutError) return new LLMTimeoutError(msg, opts);
    if (e instanceof sdk.BadRequestError) {
      const lower = msg.toLowerCase();
      if (lower.includes("context") || lower.includes("token")) {
        return new LLMContextLengthError(msg, opts);
      }
      return new LLMInvalidRequestError(msg, opts);
    }
    if (e instanceof sdk.APIConnectionError || e instanceof sdk.InternalServerError) {
      return new LLMServiceUnavailableError(msg, opts);
    }
    return new LLMError(msg, opts);
  }

  /** Split kwargs into SDK params and request options (`timeout` seconds → ms, the signal). */
  private static sdkCall(
    kwargs: AnthropicKwargs,
    signal: AbortSignal | undefined,
  ): { params: Dict; options: { timeout?: number; signal?: AbortSignal } } {
    const { timeout, ...params } = kwargs;
    const options: { timeout?: number; signal?: AbortSignal } = {};
    if (typeof timeout === "number") options.timeout = timeout * 1000;
    if (signal) options.signal = signal;
    return { params, options };
  }

  private async create(kwargs: AnthropicKwargs, signal: AbortSignal | undefined): Promise<unknown> {
    const { params, options } = AnthropicProvider.sdkCall(kwargs, signal);
    await loadAnthropicSdk();
    return this.client.messages.create(params as never, options);
  }

  async acomplete(
    messages: ProviderMessage[],
    config: LLMConfig,
    tools?: ProviderTool[] | null,
    toolChoice?: ProviderToolChoice | null,
    options: ProviderCallOptions = {},
  ): Promise<LLMResponse> {
    const kwargs = this.buildKwargs(messages, config, tools, toolChoice, { enforceSchema: true });
    try {
      const raw = await this.create(kwargs, options.signal);
      return AnthropicProvider.toResponse(raw, config, kwargs);
    } catch (e) {
      // Error-driven drop: if the model rejected temperature, strip it and retry once. The model is
      // remembered so later calls skip it up front.
      if (AnthropicProvider.isTemperatureRejection(e) && this.markTempUnsupported(kwargs)) {
        try {
          const raw = await this.create(kwargs, options.signal);
          return AnthropicProvider.toResponse(raw, config, kwargs);
        } catch (e2) {
          throw this.handleException(e2, config.model);
        }
      }
      throw this.handleException(e, config.model);
    }
  }

  private async *doStream(
    kwargs: AnthropicKwargs,
    model: string,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<StreamChunk> {
    const { params, options } = AnthropicProvider.sdkCall(kwargs, signal);
    await loadAnthropicSdk();
    const stream = this.client.messages.stream(params as never, options);
    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        yield StreamChunk.parse({ content: event.delta.text, is_finished: false });
      }
    }
    // A final chunk with the finish reason (and any tool calls).
    yield StreamChunk.fromAnthropicResponse((await stream.finalMessage()) as never, model);
  }

  async *astream(
    messages: ProviderMessage[],
    config: LLMConfig,
    tools?: ProviderTool[] | null,
    toolChoice?: ProviderToolChoice | null,
    options: ProviderCallOptions = {},
  ): AsyncGenerator<StreamChunk> {
    const kwargs = this.buildKwargs(messages, config, tools, toolChoice);
    let yielded = false;
    try {
      for await (const chunk of this.doStream(kwargs, config.model, options.signal)) {
        yielded = true;
        yield chunk;
      }
    } catch (e) {
      // A temperature-400 fires on stream open, before any chunk, so the retry cannot double-emit.
      if (
        !yielded &&
        AnthropicProvider.isTemperatureRejection(e) &&
        this.markTempUnsupported(kwargs)
      ) {
        try {
          yield* this.doStream(kwargs, config.model, options.signal);
          return;
        } catch (e2) {
          throw this.handleException(e2, config.model);
        }
      }
      throw this.handleException(e, config.model);
    }
  }
}

/** Python `str.removeprefix`. */
function removePrefix(s: string, prefix: string): string {
  return s.startsWith(prefix) ? s.slice(prefix.length) : s;
}
