// Port of continuum/llm/providers/base.py: the abstract LLM provider. The sync `complete`/`stream`
// pair is dropped (spec 03 section 4.2); `acomplete`/`astream` keep their Python names.
import type { LLMConfig } from "../config.js";
import type { LLMResponse, StreamChunk } from "../types.js";

/** An OpenAI-shaped message dict, as LLMClient hands it to a provider. */
export type ProviderMessage = Record<string, unknown>;
/** An OpenAI-shaped tool dict. */
export type ProviderTool = Record<string, unknown>;
/** `"auto"`, `"required"`, `"none"` or a `{type: "function", function: {name}}` dict. */
export type ProviderToolChoice = string | Record<string, unknown>;

/** Per-call options (TS-only): `signal` lets LLMClient's total deadline cancel the HTTP request. */
export interface ProviderCallOptions {
  signal?: AbortSignal;
}

/** A duck-typed provider (third parties need not extend {@link BaseProvider}). */
export interface ProviderLike {
  acomplete(
    messages: ProviderMessage[],
    config: LLMConfig,
    tools?: ProviderTool[] | null,
    toolChoice?: ProviderToolChoice | null,
    options?: ProviderCallOptions,
  ): Promise<LLMResponse>;
  astream(
    messages: ProviderMessage[],
    config: LLMConfig,
    tools?: ProviderTool[] | null,
    toolChoice?: ProviderToolChoice | null,
    options?: ProviderCallOptions,
  ): AsyncIterable<StreamChunk>;
  supportsNativeSchema?(): boolean;
}

/** Abstract base for all LLM provider implementations. */
export abstract class BaseProvider implements ProviderLike {
  /** Class name for logs (`constructor.name` does not survive minifiers). */
  static readonly providerName: string = "BaseProvider";

  /**
   * Can this provider make the model's answer match a JSON schema?
   *
   * Answering honestly is the point: when it is false, Continuum falls back to asking for the
   * shape in the prompt and salvaging whatever comes back, and callers deserve to know which of
   * the two they are getting.
   *
   * Defaults to false so a third-party provider that has not implemented enforcement is never
   * reported as enforcing one.
   */
  static supportsNativeSchema(): boolean {
    return false;
  }

  /** Instance view of the static {@link BaseProvider.supportsNativeSchema} (Python allows both). */
  supportsNativeSchema(): boolean {
    return (this.constructor as typeof BaseProvider).supportsNativeSchema();
  }

  /** One completion. */
  abstract acomplete(
    messages: ProviderMessage[],
    config: LLMConfig,
    tools?: ProviderTool[] | null,
    toolChoice?: ProviderToolChoice | null,
    options?: ProviderCallOptions,
  ): Promise<LLMResponse>;

  /** A streamed completion. */
  abstract astream(
    messages: ProviderMessage[],
    config: LLMConfig,
    tools?: ProviderTool[] | null,
    toolChoice?: ProviderToolChoice | null,
    options?: ProviderCallOptions,
  ): AsyncIterable<StreamChunk>;
}
