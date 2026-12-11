// Public barrel of @shyftlabs/continuum-llm-openai: the OpenAI-family providers and the timing probe.
// Import `@shyftlabs/continuum-llm-openai/register` to route models to them through `getProvider`.
export { makeGateway, makeGemini, makeOpenai } from "./factories.js";
export { GatewayProvider, type GatewayProviderOptions } from "./gateway-provider.js";
export { GEMINI_BASE_URL, GeminiProvider, type GeminiProviderOptions } from "./gemini-provider.js";
export {
  accumulateToolCall,
  buildToolCallsFromAcc,
  type FetchLike,
  mapOpenAIError,
  rejectedParam,
  type ToolCallAcc,
  type ToolCallDelta,
} from "./openai-common.js";
export {
  isReasoningModel,
  type OpenAIKwargs,
  OpenAIProvider,
  type OpenAIProviderOptions,
} from "./openai-provider.js";
export * as timingProbe from "./timing-probe.js";
export { buildProbeFetch, timingTurn } from "./timing-probe.js";
export { VERSION } from "./version.js";
