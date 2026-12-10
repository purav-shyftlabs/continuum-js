// Ported from continuum/tools/tool_attention/config.py @ continuum 2.1.0.

/** Constructor fields of {@link ToolAttentionConfig}. */
export interface ToolAttentionConfigInit {
  k?: number;
  minTools?: number;
  threshold?: number;
  alwaysPromote?: string[];
  collectionName?: string;
  embeddingModel?: string;
  embeddingDim?: number;
}

/**
 * Configuration for tool-attention routing.
 *
 * When attached to AgentConfig.toolAttention, the runner will route tool
 * schemas semantically each turn instead of sending every schema every turn.
 *
 * Only activates when the agent has >= minTools tools.
 */
export class ToolAttentionConfig {
  k: number;
  minTools: number;
  /** Unused anywhere (kept for parity with the Python dataclass). */
  threshold: number;
  alwaysPromote: string[];
  collectionName: string;
  embeddingModel: string;
  embeddingDim: number;

  constructor(init: ToolAttentionConfigInit = {}) {
    this.k = init.k ?? 5;
    this.minTools = init.minTools ?? 10;
    this.threshold = init.threshold ?? 0.0;
    this.alwaysPromote = init.alwaysPromote ?? [];
    this.collectionName = init.collectionName ?? "tool_attention_summaries";
    this.embeddingModel = init.embeddingModel ?? "all-MiniLM-L6-v2";
    this.embeddingDim = init.embeddingDim ?? 384;
  }
}
