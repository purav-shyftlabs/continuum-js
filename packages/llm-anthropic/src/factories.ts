// The built-in Anthropic factory of continuum/llm/providers/__init__.py (`_make_anthropic`).
import type { ProviderFactory } from "@shyftlabs/continuum-llm";
import { AnthropicProvider } from "./anthropic-provider.js";

/** `claude/`, `anthropic/` and `claude-` models. */
export const makeAnthropic: ProviderFactory = (config, settings): AnthropicProvider =>
  new AnthropicProvider({ apiKey: settings.anthropicApiKey, maxRetries: config.maxRetries });
