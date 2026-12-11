// Port of continuum/llm/providers/gateway_provider.py: routes every LLM call through the Smart
// Gateway when SMART_GATEWAY_URL is set. The routing mode is encoded in the OpenAI `model` field
// with the gateway's auto-routing format, `auto/<tier>` (cheap | mid | quality).
//
// Model fidelity: `auto/<tier>` and provider-qualified names (the GATEWAY's provider ids, e.g.
// `anthropic/claude-opus-4-8`, `openai/gpt-4o`) pass through verbatim. Only bare single-segment
// names are replaced with `auto/<tier>`, and that substitution is logged as a WARNING.
// `gatewayRouterMode` only picks the tier; no x-portkey-router-mode header is sent (as in Python).
import { getLogger } from "@shyftlabs/continuum-core";
import {
  type LLMConfig,
  openaiSchemaTool,
  type ProviderTool,
  type ProviderToolChoice,
  schemaFromResponseFormat,
  tierForMode,
} from "@shyftlabs/continuum-llm";
import type { FetchLike } from "./openai-common.js";
import { type OpenAIKwargs, OpenAIProvider } from "./openai-provider.js";

const logger = getLogger("continuum.llm.providers.gateway_provider");

// Gateway provider ids whose request translation has no `response_format` entry, so the parameter
// is silently dropped before it reaches the backend. Bedrock's table maps tools/tool_choice but not
// response_format, so the schema is sent as a forced tool instead.
const SCHEMA_VIA_TOOL_PROVIDERS: ReadonlySet<string> = new Set(["bedrock"]);

/** Constructor options for {@link GatewayProvider}. */
export interface GatewayProviderOptions {
  gatewayUrl: string;
  apiKey: string | null;
  routerMode: string | null;
  maxRetries?: number | null;
  fetch?: FetchLike;
}

/** Routes all LLM calls through the Smart Gateway at SMART_GATEWAY_URL. */
export class GatewayProvider extends OpenAIProvider {
  static override readonly providerName: string = "GatewayProvider";

  /** Substitution warn-once bookkeeping (per requested model name, class-wide). */
  static readonly warnedModels: Set<string> = new Set();

  readonly routerMode: string;

  constructor(options: GatewayProviderOptions) {
    super({
      apiKey: options.apiKey,
      apiBase: options.gatewayUrl,
      maxRetries: options.maxRetries ?? null,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    // Errors from this provider are the gateway's, not api.openai.com's.
    this.providerLabel = "gateway";
    this.routerMode = options.routerMode || "modest";
    this.gatewayUrl = options.gatewayUrl;
  }

  override buildKwargs(
    config: LLMConfig,
    tools: ProviderTool[] | null | undefined,
    toolChoice: ProviderToolChoice | null | undefined,
    options: { enforceSchema?: boolean } = {},
  ): OpenAIKwargs {
    const kwargs = super.buildKwargs(config, tools, toolChoice, options);
    delete kwargs.temperature;
    return kwargs;
  }

  /**
   * Send the schema as a forced tool for backends that drop response_format. Only for a model pinned
   * to such a provider (with `auto/<tier>` the target is unknowable here), never when the caller has
   * tools of its own, and never when streaming.
   */
  protected override schemaDelivery(
    config: LLMConfig,
    tools: ProviderTool[] | null | undefined,
    enforceSchema: boolean,
  ): Record<string, unknown> | null {
    if (!enforceSchema || tools?.length) return null;
    if (!SCHEMA_VIA_TOOL_PROVIDERS.has(GatewayProvider.targetProvider(config.model))) return null;
    const schema = schemaFromResponseFormat(config.responseFormat);
    // Bare json_object names no shape, so there is nothing to build a tool from.
    if (schema === null) return null;
    logger.debug(
      "Smart Gateway: sending the output schema for %s as a forced tool (this backend's request translation drops response_format).",
      config.model,
    );
    return openaiSchemaTool(schema);
  }

  /** The gateway provider id a model is pinned to ("" when unpinned; `auto/` is not a provider). */
  static targetProvider(model: string): string {
    if (!model.includes("/") || model.startsWith("auto/")) return "";
    return model.slice(0, model.indexOf("/")).toLowerCase();
  }

  override normalizeModel(model: string): string {
    if (model.startsWith("auto/")) return model; // explicit tier request
    if (model.includes("/")) return model; // the caller named a specific model
    // Bare names are routable placeholders: replace with the mode's tier, but never silently.
    const routed = `auto/${tierForMode(this.routerMode)}`;
    if (!GatewayProvider.warnedModels.has(model)) {
      GatewayProvider.warnedModels.add(model);
      logger.warning(
        "Smart Gateway: replacing requested model '%s' with '%s' (router mode '%s'). To pin a specific model through the gateway, use a gateway-provider-qualified name (e.g. 'anthropic/claude-opus-4-8', 'openai/gpt-4o') or request a tier explicitly with 'auto/<tier>'.",
        model,
        routed,
        this.routerMode,
      );
    }
    return routed;
  }
}
