// Public barrel of @continuum/llm-anthropic: the Anthropic provider.
// Import `@continuum/llm-anthropic/register` to route `claude/`, `anthropic/` and `claude-` models
// to it through `getProvider`.
export {
  type AnthropicKwargs,
  AnthropicProvider,
  type AnthropicProviderOptions,
  type FetchLike,
} from "./anthropic-provider.js";
export { makeAnthropic } from "./factories.js";
export { VERSION } from "./version.js";
