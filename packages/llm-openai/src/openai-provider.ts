// Port of continuum/llm/providers/openai_provider.py: OpenAI (and Azure OpenAI) via the openai SDK.
// Handles gpt-4o, gpt-4o-mini, gpt-3.5-turbo, gpt-4o-turbo, the GPT-5 family, the o-series
// reasoning models, and Azure OpenAI.
import { getLogger } from "@shyftlabs/continuum-core";
import {
  BaseProvider,
  forcesStructuredTool,
  type LLMConfig,
  LLMResponse,
  type OpenAIResponseLike,
  type ProviderCallOptions,
  type ProviderMessage,
  type ProviderTool,
  type ProviderToolChoice,
  type StreamChunk,
  unwrapStructuredToolCall,
} from "@shyftlabs/continuum-llm";
import type OpenAI from "openai";
import {
  type FetchLike,
  flushSseOn,
  mapOpenAIError,
  rejectedParam,
  sharedHttpAgent,
  streamChunks,
  toSdkCall,
} from "./openai-common.js";
import { loadOpenaiSdk, openaiSdk } from "./sdk.js";
import { buildProbeFetch } from "./timing-probe.js";

const logger = getLogger("continuum.llm.providers.openai_provider");

const PROVIDER = "openai";

// GPT-5 family and o-series reasoning models: every point release and suffix rejects `max_tokens`.
const REASONING_MODEL_PREFIXES = ["gpt-5", "o1", "o3", "o4"];
// Chat Completions parameters these models reject outright (400). `seed` and `user` ARE accepted.
const REASONING_UNSUPPORTED_PARAMS: ReadonlySet<string> = new Set([
  "temperature",
  "top_p",
  "frequency_penalty",
  "presence_penalty",
  "stop",
]);
// Renamed rather than dropped: the caller's output limit is preserved.
const RENAMED_PARAMS: Readonly<Record<string, string>> = { max_tokens: "max_completion_tokens" };
// Each 400 names one parameter: at most every param we can drop, plus the rename, plus one.
const MAX_PARAM_ADAPT_ATTEMPTS =
  REASONING_UNSUPPORTED_PARAMS.size + Object.keys(RENAMED_PARAMS).length + 1;

/**
 * Whether `model` belongs to a family that rejects the legacy chat params. A provider qualifier is
 * stripped first, so a gateway-pinned `openai/gpt-5-mini` matches as well as a bare `gpt-5-mini`.
 */
export function isReasoningModel(model: string): boolean {
  const bare = model.slice(model.lastIndexOf("/") + 1);
  return REASONING_MODEL_PREFIXES.some((p) => bare.startsWith(p));
}

/** Python-style request kwargs (snake_case, `timeout` in seconds, `extra_body` unmerged). */
export type OpenAIKwargs = Record<string, unknown>;

/** Constructor options for {@link OpenAIProvider}. */
export interface OpenAIProviderOptions {
  apiKey?: string | null;
  organization?: string | null;
  apiBase?: string | null;
  apiVersion?: string | null;
  extraHeaders?: Record<string, string> | null;
  /** Wired into the SDK client; null leaves the SDK default (2). */
  maxRetries?: number | null;
  /** The fetch the SDK uses (cassette replay, tests). The timing probe wraps it when enabled. */
  fetch?: FetchLike;
}

/** Calls OpenAI (or Azure OpenAI) directly via the openai SDK. */
export class OpenAIProvider extends BaseProvider {
  static override readonly providerName: string = "OpenAIProvider";

  /**
   * Parameters each model has been observed to reject, keyed by normalized model name. Class-level
   * on purpose: getProvider() builds a fresh provider per call, so the lesson must outlive the
   * instance (shared by GatewayProvider, as in Python).
   */
  static readonly unsupportedParams: Map<string, Set<string>> = new Map();

  /** Errors are attributed to this upstream (GatewayProvider overrides it with "gateway"). */
  protected providerLabel: string = PROVIDER;
  /** Set by GatewayProvider; added to error context when present. */
  protected gatewayUrl: string | null = null;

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

  constructor(options: OpenAIProviderOptions = {}) {
    super();
    const opts: ConstructorParameters<typeof OpenAI>[0] = {};
    if (options.apiKey) opts.apiKey = options.apiKey;
    if (options.organization) opts.organization = options.organization;
    if (options.apiBase) opts.baseURL = options.apiBase;
    // Wire the retry budget into the SDK; without it llm_max_retries did nothing.
    if (options.maxRetries != null) opts.maxRetries = options.maxRetries;
    const headers: Record<string, string> = {};
    if (options.apiVersion) headers["api-version"] = options.apiVersion;
    if (options.extraHeaders) Object.assign(headers, options.extraHeaders);
    if (Object.keys(headers).length > 0) opts.defaultHeaders = headers;
    // Client-side latency probe: null unless CONTINUUM_TIMING_LOG is set.
    const fetch = buildProbeFetch(options.fetch) ?? options.fetch;
    if (fetch) opts.fetch = fetch as never;
    if (sharedHttpAgent) opts.httpAgent = sharedHttpAgent as never;
    this._clientOptions = opts;
  }

  /** Yes: response_format json_schema constrains decoding natively. */
  static override supportsNativeSchema(): boolean {
    return true;
  }

  /** Strip the `openai/` then `azure/` routing prefix. */
  normalizeModel(model: string): string {
    return removePrefix(removePrefix(model, "openai/"), "azure/");
  }

  /** Parameters to omit/rename for `model`: the static family match plus anything learned. */
  unsupportedFor(model: string): Set<string> {
    const out = new Set(OpenAIProvider.unsupportedParams.get(model) ?? []);
    if (isReasoningModel(model)) {
      for (const p of REASONING_UNSUPPORTED_PARAMS) out.add(p);
      for (const p of Object.keys(RENAMED_PARAMS)) out.add(p);
    }
    return out;
  }

  /**
   * Extra kwargs that carry the output schema when response_format won't. null (the default) means
   * "send response_format as usual"; GatewayProvider overrides it.
   */
  protected schemaDelivery(
    _config: LLMConfig,
    _tools: ProviderTool[] | null | undefined,
    _enforceSchema: boolean,
  ): Record<string, unknown> | null {
    return null;
  }

  /**
   * Build the request kwargs. `enforceSchema` opts into an alternative schema delivery (see
   * schemaDelivery); streaming cannot use it (a forced tool streams no text), so only acomplete
   * turns it on.
   */
  buildKwargs(
    config: LLMConfig,
    tools: ProviderTool[] | null | undefined,
    toolChoice: ProviderToolChoice | null | undefined,
    { enforceSchema = false }: { enforceSchema?: boolean } = {},
  ): OpenAIKwargs {
    const model = this.normalizeModel(config.model);
    const kwargs: OpenAIKwargs = { model };
    const skip = this.unsupportedFor(model);
    const put = (name: string, value: unknown): void => {
      if (value == null || skip.has(name)) return;
      kwargs[name] = value;
    };
    put("temperature", config.temperature);
    put("top_p", config.topP);
    put("frequency_penalty", config.frequencyPenalty);
    put("presence_penalty", config.presencePenalty);
    put("stop", config.stop);
    put("seed", config.seed);
    put("user", config.user);
    // A model that rejects it gets a 400 naming it; callAdapting then drops it and remembers.
    put("reasoning_effort", config.reasoningEffort);
    if (config.maxTokens != null) {
      kwargs[skip.has("max_tokens") ? (RENAMED_PARAMS.max_tokens as string) : "max_tokens"] =
        config.maxTokens;
    }
    if (config.timeout) kwargs.timeout = config.timeout;

    const delivery = this.schemaDelivery(config, tools, enforceSchema);
    if (delivery !== null) Object.assign(kwargs, delivery);
    else if (config.responseFormat != null) kwargs.response_format = config.responseFormat;
    else if (config.jsonMode) kwargs.response_format = { type: "json_object" };

    if (tools?.length) kwargs.tools = tools;
    if (toolChoice != null) kwargs.tool_choice = toolChoice;
    // Deep copy: one LLMConfig serves many calls, and the SDK is handed the dict itself.
    if (config.extraBody != null) kwargs.extra_body = structuredClone(config.extraBody);
    return kwargs;
  }

  /** Warn when a response was truncated before producing any visible text. */
  warnIfBudgetConsumed(model: string, finishReason: string | null, hasContent: boolean): void {
    if (finishReason !== "length" || hasContent) return;
    if (isReasoningModel(model)) {
      logger.warning(
        "Model '%s' returned no content: the whole max_completion_tokens budget was consumed by reasoning tokens. This budget covers reasoning AND visible output, so it must be set higher than the max_tokens you would use on a non-reasoning model — raise it.",
        model,
      );
    } else {
      logger.warning(
        "Model '%s' returned no content — the output token limit was reached before any text was produced. Raise max_tokens.",
        model,
      );
    }
  }

  private checkResponseContent(model: string, response: unknown): void {
    const choice = (response as OpenAIResponseLike | null)?.choices?.[0];
    if (!choice) return; // non-standard response shape
    this.warnIfBudgetConsumed(
      model,
      choice.finish_reason ?? null,
      Boolean(choice.message?.content),
    );
  }

  /**
   * Run `makeCall`, adapting away rejected parameters and retrying. Each 400 names only one
   * parameter, so loop until success or nothing further can be adapted (bounded). `kwargs` is
   * mutated in place, so `makeCall` sees each adaptation.
   */
  private async callAdapting<T>(makeCall: () => Promise<T>, kwargs: OpenAIKwargs): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await makeCall();
      } catch (e) {
        if (attempt === MAX_PARAM_ADAPT_ATTEMPTS - 1 || !this.adaptAfterRejection(kwargs, e)) {
          throw e;
        }
      }
    }
  }

  /** Drop (or rename) the parameter a 400 rejected and remember it; true if `kwargs` changed. */
  private adaptAfterRejection(kwargs: OpenAIKwargs, e: unknown): boolean {
    const param = rejectedParam(e);
    if (param === null || !Object.hasOwn(kwargs, param)) return false;
    const model = typeof kwargs.model === "string" ? kwargs.model : "";
    let learned = OpenAIProvider.unsupportedParams.get(model);
    if (!learned) {
      learned = new Set();
      OpenAIProvider.unsupportedParams.set(model, learned);
    }
    learned.add(param);
    const value = kwargs[param];
    delete kwargs[param];
    const renamed = Object.hasOwn(RENAMED_PARAMS, param) ? RENAMED_PARAMS[param] : undefined;
    if (renamed) {
      kwargs[renamed] = value; // preserve the caller's limit rather than uncapping the response
      logger.warning(
        "Model '%s' rejected '%s'; retrying with '%s' and using it for this model for the rest of this process.",
        model,
        param,
        renamed,
      );
    } else {
      logger.warning(
        "Model '%s' rejected parameter '%s'; retrying without it and omitting it for this model for the rest of this process.",
        model,
        param,
      );
    }
    return true;
  }

  /** Python `_handle_exception`: the classified error to throw. */
  handleException(e: unknown, model: string): Error {
    const ctx: Record<string, unknown> = { model, provider: this.providerLabel };
    if (this.gatewayUrl) ctx.gateway_url = this.gatewayUrl;
    return mapOpenAIError(e, model, this.providerLabel, ctx, true);
  }

  private async create(
    messages: ProviderMessage[],
    kwargs: OpenAIKwargs,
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
    const kwargs = this.buildKwargs(config, tools, toolChoice, { enforceSchema: true });
    try {
      const response = await this.callAdapting(
        () => this.create(messages, kwargs, options.signal),
        kwargs,
      );
      this.checkResponseContent(kwargs.model as string, response);
      const out = LLMResponse.fromOpenaiResponse(response as OpenAIResponseLike);
      return forcesStructuredTool(kwargs) ? unwrapStructuredToolCall(out) : out;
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
      // Only the stream *open* is retried: nothing has been yielded yet, so no chunk repeats.
      const response = await this.callAdapting(
        () => this.create(messages, kwargs, options.signal),
        kwargs,
      );
      yield* streamChunks(response as AsyncIterable<unknown>, (finish, emitted) =>
        this.warnIfBudgetConsumed(kwargs.model as string, finish, emitted),
      );
    } catch (e) {
      throw this.handleException(e, config.model);
    }
  }
}

/** Python `str.removeprefix`. */
export function removePrefix(s: string, prefix: string): string {
  return s.startsWith(prefix) ? s.slice(prefix.length) : s;
}
