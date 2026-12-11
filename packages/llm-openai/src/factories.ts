// The built-in factories of continuum/llm/providers/__init__.py for the OpenAI-family providers
// (`_make_openai`, `_make_gemini`) and the Smart Gateway construction in `get_provider`.
import type { GatewayFactory, ProviderFactory } from "@shyftlabs/continuum-llm";
import { GatewayProvider } from "./gateway-provider.js";
import { GeminiProvider } from "./gemini-provider.js";
import { OpenAIProvider } from "./openai-provider.js";

/** `gemini/` and `google/` models. */
export const makeGemini: ProviderFactory = (config, settings): GeminiProvider =>
  new GeminiProvider({ apiKey: settings.geminiApiKey, maxRetries: config.maxRetries });

/** The default provider: OpenAI, or Azure OpenAI through `apiBase`/`apiVersion`. */
export const makeOpenai: ProviderFactory = (config, settings): OpenAIProvider =>
  new OpenAIProvider({
    apiKey: config.apiKey || settings.openaiApiKey,
    organization: settings.openaiOrganization,
    apiBase: config.apiBase,
    apiVersion: config.apiVersion,
    maxRetries: config.maxRetries,
  });

/** The Smart Gateway provider, used for every model while SMART_GATEWAY_URL is set. */
export const makeGateway: GatewayFactory = (options): GatewayProvider =>
  new GatewayProvider(options);
