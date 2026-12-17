// Port of continuum/llm/providers/gemini_provider.py: Google Gemini via its OpenAI-compatible
// endpoint (https://generativelanguage.googleapis.com/v1beta/openai/), reusing the openai SDK.
// Unlike OpenAIProvider: no parameter adaptation, no forced tool, no timing probe and no budget
// warning, and seed/user/frequency_penalty/presence_penalty are not forwarded (preserved asymmetry).
import { isPlainObject } from "@shyftlabs/continuum-core";
import {
  BaseProvider,
  type LLMConfig,
  LLMResponse,
  type OpenAIResponseLike,
  type ProviderCallOptions,
  type ProviderMessage,
  type ProviderTool,
  type ProviderToolChoice,
  type StreamChunk,
} from "@shyftlabs/continuum-llm";
import type OpenAI from "openai";
import {
  type FetchLike,
  flushSseOn,
  mapOpenAIError,
  sharedHttpAgent,
  streamChunks,
  toSdkCall,
} from "./openai-common.js";
import { removePrefix } from "./openai-provider.js";
import { loadOpenaiSdk, openaiSdk } from "./sdk.js";

/** The OpenAI-compatible Gemini endpoint. */
export const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/";
const PROVIDER = "gemini";

/** Constructor options for {@link GeminiProvider}. */
export interface GeminiProviderOptions {
  apiKey?: string | null;
  /** Wired into the SDK client; null leaves the SDK default. */
  maxRetries?: number | null;
  /** The fetch the SDK uses (cassette replay, tests). */
  fetch?: FetchLike;
}

/** Calls Google Gemini via its OpenAI-compatible endpoint. */
export class GeminiProvider extends BaseProvider {
  static override readonly providerName: string = "GeminiProvider";

  private _client: OpenAI | undefined;
  private readonly _clientOptions: ConstructorParameters<typeof OpenAI>[0];

  /**
   * The SDK client (Python `_async_client`), built on first use so it can come from the SDK loaded
   * by name (loadOpenaiSdk) where the synchronous load cannot reach it. Public so tests can stub
   * `chat.completions.create`.
   */
  get client(): OpenAI {
    if (!this._client) {
      this._client = new (openaiSdk())(this._clientOptions);
      flushSseOn(this._client);
    }
    return this._client;
  }

  set client(client: OpenAI) {
    this._client = client;
  }

  constructor(options: GeminiProviderOptions = {}) {
    super();
    const opts: ConstructorParameters<typeof OpenAI>[0] = {
      baseURL: GEMINI_BASE_URL,
      apiKey: options.apiKey || "placeholder", // the SDK requires a non-empty key
    };
    if (options.maxRetries != null) opts.maxRetries = options.maxRetries;
    if (options.fetch) opts.fetch = options.fetch as never;
    if (sharedHttpAgent) opts.httpAgent = sharedHttpAgent as never;
    this._clientOptions = opts;
  }

  /** Yes: the OpenAI-compatible endpoint accepts a json_schema format. */
  static override supportsNativeSchema(): boolean {
    return true;
  }

  /** "gemini/gemini-2.5-flash" becomes "gemini-2.5-flash" (also strips `google/`). */
  normalizeModel(model: string): string {
    return removePrefix(removePrefix(model, "gemini/"), "google/");
  }

  /** Build the request kwargs (Python-style, snake_case). */
  buildKwargs(
    config: LLMConfig,
    tools: ProviderTool[] | null | undefined,
    toolChoice: ProviderToolChoice | null | undefined,
  ): Record<string, unknown> {
    const kwargs: Record<string, unknown> = { model: this.normalizeModel(config.model) };
    if (config.temperature != null) kwargs.temperature = config.temperature;
    if (config.maxTokens != null) kwargs.max_tokens = config.maxTokens;
    if (config.topP != null) kwargs.top_p = config.topP;
    if (config.stop != null) kwargs.stop = config.stop;
    if (config.timeout) kwargs.timeout = config.timeout;
    // The compat endpoint speaks OpenAI's response_format, so the json_schema form goes as-is.
    if (isPlainObject(config.responseFormat)) kwargs.response_format = config.responseFormat;
    else if (config.jsonMode) kwargs.response_format = { type: "json_object" };
    // Deep copy: one LLMConfig serves many calls, and the SDK is handed the dict itself.
    if (config.extraBody != null) kwargs.extra_body = structuredClone(config.extraBody);
    if (tools?.length) kwargs.tools = tools;
    if (toolChoice != null) kwargs.tool_choice = toolChoice;
    return kwargs;
  }

  /** Python `_handle_exception`: the classified error to throw. */
  handleException(e: unknown, model: string): Error {
    return mapOpenAIError(e, model, PROVIDER, { model, provider: PROVIDER }, false);
  }

  private async create(
    messages: ProviderMessage[],
    kwargs: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<unknown> {
    const { params, options } = toSdkCall(messages, kwargs, signal);
    await loadOpenaiSdk();
    return this.client.chat.completions.create(params as never, options) as Promise<unknown>;
  }

  async acomplete(
    messages: ProviderMessage[],
    config: LLMConfig,
    tools?: ProviderTool[] | null,
    toolChoice?: ProviderToolChoice | null,
    options: ProviderCallOptions = {},
  ): Promise<LLMResponse> {
    const kwargs = this.buildKwargs(config, tools, toolChoice);
    try {
      const response = await this.create(messages, kwargs, options.signal);
      return LLMResponse.fromOpenaiResponse(response as OpenAIResponseLike);
    } catch (e) {
      throw this.handleException(e, config.model);
    }
  }

  async *astream(
    messages: ProviderMessage[],
    config: LLMConfig,
    tools?: ProviderTool[] | null,
    toolChoice?: ProviderToolChoice | null,
    options: ProviderCallOptions = {},
  ): AsyncGenerator<StreamChunk> {
    const kwargs = this.buildKwargs(config, tools, toolChoice);
    kwargs.stream = true;
    try {
      const response = await this.create(messages, kwargs, options.signal);
      yield* streamChunks(response as AsyncIterable<unknown>);
    } catch (e) {
      throw this.handleException(e, config.model);
    }
  }
}
