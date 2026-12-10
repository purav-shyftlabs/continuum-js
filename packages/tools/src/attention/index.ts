// Tool-attention: semantic per-turn tool schema routing (continuum/tools/tool_attention).
// Milvus (@zilliz/milvus2-sdk-node) and @huggingface/transformers are optional peers, loaded on
// ToolSummaryRegistry.initialize().
export { ToolAttentionConfig, type ToolAttentionConfigInit } from "./config.js";
export {
  type Encoder,
  MAX_PRUNE_SCAN,
  type MilvusClientLike,
  onnxModelId,
  type ToolLike,
  ToolSummaryRegistry,
  toolSummary,
} from "./registry.js";
export {
  _BUILTIN_ALWAYS_PROMOTE,
  applyToolAttention,
  buildSummaryText,
  extractUserQuery,
  getLastRunDebug,
  HANDOFF_TOOL_PREFIX,
  isAnthropic,
  type ToolAttentionAgent,
  type ToolAttentionContext,
  ToolAttentionRouter,
  toolName,
} from "./router.js";
