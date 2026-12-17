// Ported from continuum/tools/tool_attention/registry.py @ continuum 2.1.0.
// Milvus-backed registry of tool summary embeddings for semantic routing.
import { getLogger, getSettings, pyStr, resolveMilvusUri } from "@shyftlabs/continuum-core";
import type { ToolAttentionConfig } from "./config.js";

const logger = getLogger("continuum.tools.tool_attention.registry");

// Optional peers, loaded on initialize() so the package imports without them.
// webpackIgnore (Turbopack honors it too): a bundler fails the app's build when an optional peer it
// sees is not installed; Node still resolves it at run time.
const MILVUS_SDK: string = "@zilliz/milvus2-sdk-node";
const TRANSFORMERS: string = "@huggingface/transformers";

/**
 * Upper bound on the primary keys scanned when looking for stale entries.
 * Tool catalogues are small (tens); this only guards against an unbounded
 * read if the collection is ever shared with something larger.
 */
export const MAX_PRUNE_SCAN = 16384;

/** A provider-neutral tool dict (`{type: "function", function: {name, description, parameters}}`). */
export type ToolLike = Record<string, unknown>;

type Dict = Record<string, unknown>;

/** Python `d.get(key, dflt)` on a plain object. */
const get = (d: unknown, key: string, dflt: unknown): unknown =>
  d !== null && typeof d === "object" && key in d ? (d as Dict)[key] : dflt;

/** Return `[toolName, summaryText]` for embedding. */
export function toolSummary(tool: ToolLike): [string, string] {
  const fn = get(tool, "function", {});
  const name = String(get(fn, "name", "") || ""); // a None name is falsy and filtered out
  const desc = pyStr(get(fn, "description", ""));
  const props = (get(get(fn, "parameters", null) || {}, "properties", {}) ?? {}) as Dict;
  const inputs = Object.entries(props)
    .map(([k, v]) => `${k} (${pyStr(get(v, "type", "any"))})`)
    .join(", ");
  return [name, inputs ? `${name}: ${desc}. Inputs: ${inputs}.` : `${name}: ${desc}.`];
}

/** The slice of the `@zilliz/milvus2-sdk-node` `MilvusClient` the registry calls. */
export interface MilvusClientLike {
  hasCollection(req: { collection_name: string }): Promise<{ value?: unknown }>;
  createCollection(req: Dict): Promise<unknown>;
  upsert(req: { collection_name: string; data: Dict[] }): Promise<unknown>;
  query(req: Dict): Promise<{ data?: Dict[] }>;
  delete(req: { collection_name: string; ids: string[] }): Promise<unknown>;
  search(req: Dict): Promise<{ results?: unknown[] }>;
}

/** Embeds texts into normalised, mean-pooled vectors (one per text). */
export type Encoder = (texts: string[]) => Promise<number[][]>;

/** Throw on a Milvus status that is not Success (the Node SDK reports errors in the response). */
function check<T>(res: T): T {
  const status = (res as { status?: { error_code?: unknown; reason?: unknown } } | null)?.status;
  if (status?.error_code !== undefined && status.error_code !== "Success") {
    throw new Error(String(status.reason || status.error_code));
  }
  return res;
}

/** sentence-transformers model id → transformers.js (ONNX) model id. */
export function onnxModelId(model: string): string {
  const bare = model.replace(/^sentence-transformers\//, "");
  return bare.includes("/") ? bare : `Xenova/${bare}`;
}

/**
 * Embeds tool summaries and stores them in Milvus for cosine similarity search.
 *
 * Call initialize() once at agent startup. The collection persists across
 * restarts so embeddings are not recomputed unless tools change.
 */
export class ToolSummaryRegistry {
  _config: ToolAttentionConfig;
  _client: MilvusClientLike | null = null;
  _encoder: Encoder | null = null;
  _ready = false;

  constructor(config: ToolAttentionConfig) {
    this._config = config;
  }

  /** Connect to Milvus, create collection if needed, upsert embeddings. */
  async initialize(toolDefs: ToolLike[]): Promise<void> {
    try {
      await this._init(toolDefs);
      this._ready = true;
      logger.info(
        "ToolSummaryRegistry ready: %s tools in collection '%s'",
        toolDefs.length,
        this._config.collectionName,
      );
    } catch (e) {
      logger.warning("ToolSummaryRegistry init failed (tool-attention disabled): %s", e);
    }
  }

  async _init(toolDefs: ToolLike[]): Promise<void> {
    const { DataType, MilvusClient } = await import(/* webpackIgnore: true */ MILVUS_SDK);
    const s = getSettings();
    const uri = resolveMilvusUri(s.milvusUri, s.milvusHost, s.milvusPort);
    this._client = new MilvusClient({ address: uri, token: s.milvusToken || "" });
    const { pipeline } = await import(/* webpackIgnore: true */ TRANSFORMERS);
    const extractor = await pipeline(
      "feature-extraction",
      onnxModelId(this._config.embeddingModel),
      {
        dtype: "fp32",
      },
    );
    this._encoder = async (texts) =>
      (await extractor(texts, { pooling: "mean", normalize: true })).tolist();

    const client = this._client as MilvusClientLike;
    const col = this._config.collectionName;
    const dim = this._config.embeddingDim;
    if (!check(await client.hasCollection({ collection_name: col })).value) {
      check(
        await client.createCollection({
          collection_name: col,
          dimension: dim,
          primary_field_name: "tool_name",
          id_type: DataType.VarChar,
          vector_field_name: "vector",
          metric_type: "COSINE",
          max_length: 256,
          auto_id: false,
          enable_dynamic_field: true,
        }),
      );
      logger.info("Created Milvus collection '%s' (dim=%s)", col, dim);
    }
    if (toolDefs.length > 0) await this._upsert(toolDefs);
  }

  async _upsert(toolDefs: ToolLike[]): Promise<void> {
    const pairs = toolDefs.map(toolSummary).filter(([n]) => n);
    const names = pairs.map(([n]) => n);
    const summaries = pairs.map(([, s]) => s);
    const embeddings = await (this._encoder as Encoder)(summaries);
    const data = names.map((n, i) => ({
      tool_name: n,
      vector: embeddings[i],
      summary: summaries[i],
    }));
    const client = this._client as MilvusClientLike;
    check(await client.upsert({ collection_name: this._config.collectionName, data }));
    logger.debug("Upserted %s tool embeddings", data.length);
    await this._prune(new Set(names));
  }

  /**
   * Drop embeddings for tools that no longer exist.
   *
   * The collection persists across restarts and upsert never removes anything, so a renamed or
   * deleted tool keeps its embedding forever and burns a top-k routing slot. Best-effort: a prune
   * failure must not cost us the upsert above, which is what the current run depends on.
   */
  async _prune(current: Set<string>): Promise<void> {
    const col = this._config.collectionName;
    try {
      const client = this._client as MilvusClientLike;
      const rows = check(
        await client.query({
          collection_name: col,
          filter: 'tool_name != ""',
          output_fields: ["tool_name"],
          limit: MAX_PRUNE_SCAN,
        }),
      ).data;
      const stale = [...new Set((rows ?? []).map((r) => String(r.tool_name)))]
        .filter((n) => !current.has(n))
        .sort();
      if (stale.length > 0) {
        check(await client.delete({ collection_name: col, ids: stale }));
        logger.info("Pruned %d stale tool embedding(s) from '%s': %s", stale.length, col, stale);
      }
    } catch (e) {
      logger.warning("Tool embedding prune skipped for '%s': %s", col, e);
    }
  }

  /** Return top-k tool names by cosine similarity. */
  async search(query: string, k: number): Promise<string[]> {
    if (!this._ready || !this._client || !this._encoder) return [];
    try {
      const [vector] = await this._encoder([query]);
      const { results } = check(
        await this._client.search({
          collection_name: this._config.collectionName,
          data: vector,
          limit: k,
          output_fields: ["tool_name"],
        }),
      );
      // One query vector gives a flat list; some SDK versions nest it per vector.
      const hits = (Array.isArray(results?.[0]) ? results[0] : (results ?? [])) as Dict[];
      return hits.map((h) => String(h.tool_name));
    } catch (e) {
      logger.warning("Milvus search error: %s", e);
      return [];
    }
  }

  /** Re-upsert tool embeddings after tool list changes. */
  async refresh(toolDefs: ToolLike[]): Promise<void> {
    if (!this._ready || toolDefs.length === 0) return;
    try {
      await this._upsert(toolDefs);
    } catch (e) {
      logger.warning("Registry refresh failed: %s", e);
    }
  }

  get ready(): boolean {
    return this._ready;
  }
}
