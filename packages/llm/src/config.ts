// Port of continuum/llm/config.py: per-request LLM configuration (camelCase API object).
import { ConfigurationError, isPlainObject, settings } from "@shyftlabs/continuum-core";
import { isOutputSchema, type OutputSchema, toOpenaiResponseFormat } from "./structured-output.js";

/**
 * How hard a reasoning model thinks (TS-only). OpenAI and Gemini get it as `reasoning_effort`;
 * Anthropic maps it to extended thinking (see the Anthropic provider and docs/llm.md).
 */
export type ReasoningEffort = "minimal" | "low" | "medium" | "high";

/** Every {@link ReasoningEffort} value. */
export const REASONING_EFFORTS: readonly ReasoningEffort[] = ["minimal", "low", "medium", "high"];

/**
 * `value` as a reasoning effort: null/undefined become null, a valid effort is returned, anything
 * else throws a `ConfigurationError` naming the allowed values.
 */
export function checkReasoningEffort(value: unknown): ReasoningEffort | null {
  if (value == null) return null;
  if (REASONING_EFFORTS.includes(value as ReasoningEffort)) return value as ReasoningEffort;
  const got = typeof value === "string" ? `'${value.slice(0, 40)}'` : typeof value;
  throw new ConfigurationError(
    `reasoningEffort must be one of ${REASONING_EFFORTS.join(", ")} or null, got ${got}`,
  );
}

/** Every LLMConfig field; `null` means "omit" where Python's None does. */
export interface LLMConfigFields {
  model: string;
  fallbackModels: string[];
  temperature: number | null;
  maxTokens: number | null;
  /** `null` (the default) sends nothing, so non-reasoning requests are unchanged. */
  reasoningEffort: ReasoningEffort | null;
  topP: number | null;
  frequencyPenalty: number | null;
  presencePenalty: number | null;
  stop: string[] | string | null;
  seed: number | null;
  timeout: number;
  maxRetries: number;
  enableFallback: boolean;
  /** A json_object / json_schema dict; an OutputSchema is normalised to its json_schema dict. */
  responseFormat: Record<string, unknown> | null;
  jsonMode: boolean;
  user: string | null;
  metadata: Record<string, unknown>;
  apiBase: string | null;
  apiKey: string | null;
  apiVersion: string | null;
  customLlmProvider: string | null;
  rateLimitRpm: number | null;
  cache: boolean;
  cacheTtl: number | null;
  /** Passed as extra_body to the OpenAI SDK call. */
  extraBody: Record<string, unknown> | null;
  /** Value for the x-portkey-router-mode header (Smart Gateway). */
  gatewayRouterMode: string | null;
}

/** Constructor input: any subset of the fields; `responseFormat` may also be an OutputSchema. */
export type LLMConfigInit = Partial<Omit<LLMConfigFields, "responseFormat">> & {
  responseFormat?: Record<string, unknown> | OutputSchema | null;
};

/** The agent fields `fromAgentConfig` reads (BaseAgent lands with 01-WP1). */
export interface LLMConfigAgent {
  model: string;
  temperature?: number | null;
  maxTokens?: number | null;
  reasoningEffort?: ReasoningEffort | null;
  gatewayMode?: string | null;
  extraBody?: Record<string, unknown> | null;
  enableJsonMode?: boolean;
  /** Deprecated: an OutputSchema, a bare JSON Schema or an OpenAI json_schema block. */
  jsonSchema?: OutputSchema | Record<string, unknown> | null;
  jsonStrict?: boolean;
}

const DEPRECATION =
  "BaseAgent.enable_json_mode/json_schema are deprecated; use " +
  "output_schema=<PydanticModel> instead. output_schema validates the " +
  "result into AgentResponse.structured_output and retries a failed " +
  "format, whereas json_schema only requests a shape.";
let deprecationWarned = false;

function warnDeprecated(): void {
  if (deprecationWarned) return;
  deprecationWarned = true;
  (
    globalThis as { process?: { emitWarning?: (m: string, t: string) => void } }
  ).process?.emitWarning?.(DEPRECATION, "DeprecationWarning");
}

/** @internal Re-arm the once-per-process deprecation warning (tests only). */
export function __resetDeprecationWarningForTests(): void {
  deprecationWarned = false;
}

/** Configuration for LLM client requests. Defaults come from `settings` at construction. */
export class LLMConfig implements LLMConfigFields {
  model: string;
  fallbackModels: string[];
  temperature: number | null;
  maxTokens: number | null;
  reasoningEffort: ReasoningEffort | null;
  topP: number | null;
  frequencyPenalty: number | null;
  presencePenalty: number | null;
  stop: string[] | string | null;
  seed: number | null;
  timeout: number;
  maxRetries: number;
  enableFallback: boolean;
  responseFormat: Record<string, unknown> | null;
  jsonMode: boolean;
  user: string | null;
  metadata: Record<string, unknown>;
  apiBase: string | null;
  apiKey: string | null;
  apiVersion: string | null;
  customLlmProvider: string | null;
  rateLimitRpm: number | null;
  cache: boolean;
  cacheTtl: number | null;
  extraBody: Record<string, unknown> | null;
  gatewayRouterMode: string | null;

  constructor(init: LLMConfigInit = {}) {
    // `undefined` means "not passed" (use the default); `null` is an explicit None and is kept.
    const pick = <T>(v: T | undefined, def: () => T): T => (v === undefined ? def() : v);
    this.model = pick(init.model, () => settings.defaultLlmModel);
    this.fallbackModels = pick(init.fallbackModels, () =>
      settings.fallbackLlmModel ? [settings.fallbackLlmModel] : [],
    );
    this.temperature = pick(init.temperature, () => settings.defaultLlmTemperature);
    this.maxTokens = pick(init.maxTokens, () => settings.defaultLlmMaxTokens);
    this.reasoningEffort = checkReasoningEffort(init.reasoningEffort);
    this.topP = init.topP ?? null;
    this.frequencyPenalty = init.frequencyPenalty ?? null;
    this.presencePenalty = init.presencePenalty ?? null;
    this.stop = init.stop ?? null;
    this.seed = init.seed ?? null;
    this.timeout = pick(init.timeout, () => settings.llmRequestTimeout);
    this.maxRetries = pick(init.maxRetries, () => settings.llmMaxRetries);
    this.enableFallback = pick(init.enableFallback, () => settings.llmEnableFallback);
    // Normalised only here, as Python's field validator: assignment later does not re-run it.
    const rf = init.responseFormat ?? null;
    this.responseFormat = isOutputSchema(rf) ? toOpenaiResponseFormat(rf) : rf;
    this.jsonMode = init.jsonMode ?? false;
    this.user = init.user ?? null;
    this.metadata = init.metadata ?? {};
    this.apiBase = init.apiBase ?? null;
    this.apiKey = init.apiKey ?? null;
    this.apiVersion = init.apiVersion ?? null;
    this.customLlmProvider = init.customLlmProvider ?? null;
    this.rateLimitRpm = init.rateLimitRpm ?? null;
    this.cache = init.cache ?? false;
    this.cacheTtl = init.cacheTtl ?? null;
    this.extraBody = init.extraBody ?? null;
    this.gatewayRouterMode = init.gatewayRouterMode ?? null;
  }

  /** A new config with overrides applied (a full re-construct from a copy of every field). */
  withOverrides(overrides: LLMConfigInit): LLMConfig {
    let data: LLMConfigFields = { ...this };
    try {
      data = structuredClone(data); // Python model_dump copies nested dicts and lists
    } catch {
      // shortcut: uncloneable values (functions in metadata) are shared, not copied
    }
    return new LLMConfig({ ...data, ...overrides });
  }

  /** An LLMConfig from an agent, honouring the deprecated enableJsonMode / jsonSchema pair. */
  static fromAgentConfig(agent: LLMConfigAgent): LLMConfig {
    const config = new LLMConfig({
      model: agent.model,
      temperature: agent.temperature,
      maxTokens: agent.maxTokens,
      reasoningEffort: agent.reasoningEffort ?? null,
      gatewayRouterMode: agent.gatewayMode ?? null,
      extraBody: agent.extraBody ?? null,
    });
    if (agent.enableJsonMode) {
      const responseFormat = LLMConfig.legacyJsonResponseFormat(agent);
      if (responseFormat === null) config.jsonMode = true;
      else config.responseFormat = responseFormat;
    }
    return config;
  }

  /** The response_format for the deprecated `jsonSchema`, or null for bare json_object mode. */
  private static legacyJsonResponseFormat(agent: LLMConfigAgent): Record<string, unknown> | null {
    const schema = agent.jsonSchema;
    if (schema == null) return null;
    warnDeprecated();
    if (isOutputSchema(schema)) return toOpenaiResponseFormat(schema);
    if (!isPlainObject(schema)) return null;
    // A bare JSON Schema, or an already-assembled OpenAI json_schema block.
    const block: Record<string, unknown> = "schema" in schema ? { ...schema } : { schema };
    if (!("name" in block)) block.name = "title" in schema ? schema.title : "response";
    // `strict` belongs INSIDE the json_schema block; at the top level OpenAI rejects the request.
    if (!("strict" in block)) block.strict = agent.jsonStrict ?? true;
    return { type: "json_schema", json_schema: block };
  }
}
