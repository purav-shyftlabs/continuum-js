// Port of continuum/memory/providers/mem0.py: the memory provider backed by mem0ai/oss.
// mem0-TS's Memory is natively async, so Python's `asyncio.to_thread` hops become plain awaits, and
// the nine `*_sync` methods are dropped (spec 05 §4.1). Every method except `update` swallows mem0
// errors and returns a neutral value; `update` throws MemoryUpdateError.
import { getLogger, logContent, logId, logOpts, redactDict } from "@shyftlabs/continuum-core";
import {
  BaseMemoryProvider,
  type MemoryAddOptions,
  MemoryAddResult,
  type MemoryConfig,
  MemoryConfigurationError,
  MemoryEntry,
  type MemoryGetAllOptions,
  type MemoryMessages,
  type MemoryScopeOptions,
  type MemorySearchOptions,
  MemorySearchResult,
  MemoryUpdateError,
  type MemoryUpdateOptions,
} from "@shyftlabs/continuum-memory";
import { type ObserveOptions, observe, reportError } from "@shyftlabs/continuum-observability";
import { assertMem0Credentials } from "./credentials.js";
import { buildFilteredMemoryClass, usePreStoreFilter } from "./filtered-memory.js";
import { toMem0TsConfig, withRuntimeHistoryStore } from "./mem0-config.js";
import { loadMem0Memory, type Mem0Memory, type Mem0MemoryClass } from "./mem0-module.js";
import { normalizeTimestampPayloads, replacingPayload } from "./timestamp-payload.js";

const logger = getLogger("continuum.memory.providers.mem0");

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * The mem0 config with its credentials masked. Deliberately not routed through `logContent()`: a
 * provider key is not a debugging convenience an operator should be able to switch back on, and the
 * rest of the config is exactly what they need to see. `redactDict` recurses, which matters here:
 * the keys sit two levels down under `llm.config` and `embedder.config`.
 */
export function _loggableConfig(config: Record<string, unknown>): Record<string, unknown> {
  try {
    return redactDict(config);
  } catch {
    // a config shape redactDict cannot walk must not leak
    return { _redacted: "config could not be masked" };
  }
}

/** Options for {@link Mem0Provider}. */
export interface Mem0ProviderOptions {
  /** The mem0 `Memory` class to gate and build (default: mem0ai/oss's). Tests pass a fake. */
  memoryClass?: Mem0MemoryClass;
}

/** The parts of mem0-TS's Milvus store the Strong-consistency patch and the flush use. */
interface MilvusStore {
  client?: {
    query(req: Record<string, unknown>): Promise<{ data?: Record<string, unknown>[] }>;
    flush(req: Record<string, unknown>): Promise<unknown>;
  };
  collectionName?: string;
  createFilter?(filters: Record<string, unknown>): unknown;
  list?: unknown;
}

/** mem0's identity options from the snake_case identifiers. */
function entity(ids: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (ids.user_id) out.userId = ids.user_id;
  if (ids.agent_id) out.agentId = ids.agent_id;
  if (ids.run_id) out.runId = ids.run_id;
  return out;
}

const nonEmpty = (m: Record<string, unknown> | null | undefined): m is Record<string, unknown> =>
  m != null && Object.keys(m).length > 0;

/** A mem0ai add-result item in Python mem0's shape: `event` at the top level, not in `metadata`. */
function hoistEvent(item: Record<string, unknown>): Record<string, unknown> {
  const { metadata, ...rest } = item;
  if (!isRecord(metadata) || !("event" in metadata)) return item;
  const { event, ...others } = metadata;
  return { ...rest, event, ...(Object.keys(others).length > 0 ? { metadata: others } : {}) };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * mem0ai history rows in Python mem0's shape: `old_memory`/`new_memory`/`event`, boolean
 * `is_deleted`, `actor_id`/`role`, oldest first (Python orders by created_at, then updated_at).
 */
function toPythonHistory(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  const out = rows.map((r) => ({
    id: r.id,
    memory_id: r.memory_id,
    old_memory: r.old_memory ?? r.previous_value ?? null,
    new_memory: r.new_memory ?? r.new_value ?? null,
    event: r.event ?? r.action,
    created_at: r.created_at ?? null,
    updated_at: r.updated_at ?? null,
    is_deleted: Boolean(r.is_deleted),
    actor_id: r.actor_id ?? null,
    role: r.role ?? null,
  }));
  // SQLite text order, as Python's ORDER BY; nulls first. Stable, so equal keys keep mem0ai's order.
  const key = (v: unknown): string => (v == null ? "" : String(v));
  const cmp = (a: unknown, b: unknown): number => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
  return out
    .reverse()
    .sort((a, b) => cmp(a.created_at, b.created_at) || cmp(a.updated_at, b.updated_at));
}

/**
 * Memory provider using mem0 (Qdrant or Milvus). The `Memory` is built with the pre_store_filter gate
 * mixed in (see filtered-memory), so the filter vetoes facts before mem0 writes them.
 */
export class Mem0Provider extends BaseMemoryProvider {
  override readonly supportsPreStoreFilter: boolean = true;
  protected _config: MemoryConfig;
  protected _memory: Mem0Memory | null = null;
  protected _mem0Config: Record<string, unknown> | null = null;
  protected _initialized = false;
  private readonly _memoryClass: Mem0MemoryClass;

  /** @throws Error (Python ImportError) when mem0ai is not installed and no class is given. */
  constructor(config: MemoryConfig, options: Mem0ProviderOptions = {}) {
    super();
    const memoryClass = options.memoryClass ?? loadMem0Memory();
    if (!memoryClass) {
      throw Object.assign(new Error("mem0ai package not installed. Run: npm install mem0ai"), {
        name: "ImportError",
      });
    }
    this._memoryClass = memoryClass;
    this._config = config;
    if (config.enabled) this._initialize();
  }

  /** Build the gated mem0 Memory. @throws MemoryConfigurationError when mem0 cannot be built. */
  protected _initialize(): void {
    if (this._initialized) return;
    if (!this._config.enabled) {
      logger.info("Memory is disabled");
      return;
    }
    if (!this._config.is_configured()) {
      logger.warning(
        "Memory not properly configured. Check required settings: " +
          "QDRANT_HOST, MEMORY_LLM_MODEL, EMBEDDER_MODEL, EMBEDDING_DIMS",
      );
      return;
    }
    try {
      this._mem0Config = this._config.to_mem0_config();
      // Only the credentials go, whatever LOG_PROMPT_CONTENT says (to_mem0_config embeds live keys).
      logger.debug("Initializing mem0 with config: %s", _loggableConfig(this._mem0Config));
      // `new`, not Memory.fromConfig(): mem0-TS's fromConfig returns a plain Memory, dropping the gate.
      assertMem0Credentials(this._mem0Config); // Python mem0's clients raise here; mem0ai/oss's do not
      const GatedMemory = buildFilteredMemoryClass(this._memoryClass);
      this._memory = new GatedMemory(withRuntimeHistoryStore(toMem0TsConfig(this._mem0Config)));
      this._initialized = true;
      this._patchMilvusStrongConsistency();
      // After the Milvus patch, so it wraps the patched list() (spec 05 §4.6 item 6).
      normalizeTimestampPayloads(this._memory);
      const c = this._config;
      logger.info(
        "Mem0Provider initialized successfully",
        logOpts({
          extra: {
            vector_store: c.vector_store_provider,
            qdrant_host: c.qdrant_host,
            embedder_provider: c.embedder_provider,
            embedder_model: c.embedder_model,
            embedder_api_base: c.embedder_api_base,
            isolation: c.memory_isolation,
          },
        }),
      );
    } catch (e) {
      logger.error("Failed to initialize Mem0Provider: %s", message(e));
      reportError(e, { context: "mem0_provider_init" });
      throw new MemoryConfigurationError(`Failed to initialize mem0: ${message(e)}`, {
        configKey: "mem0",
        originalError: e instanceof Error ? e : null,
      });
    }
  }

  protected _milvusStore(): MilvusStore | null {
    if (this._config.vector_store_provider !== "milvus") return null;
    const vs = (this._memory as { vectorStore?: MilvusStore } | null)?.vectorStore;
    return vs?.client && vs.collectionName ? vs : null;
  }

  /**
   * Make the Milvus store's `list()` query with Strong consistency, so filter queries (getAll,
   * deleteAll) see writes still in growing segments, instead of flushing after every write.
   */
  protected _patchMilvusStrongConsistency(): void {
    try {
      const vs = this._milvusStore();
      if (!vs) return;
      const client = vs.client as NonNullable<MilvusStore["client"]>;
      vs.list = async (filters?: Record<string, unknown>, topK = 100) => {
        const filter = filters && vs.createFilter ? vs.createFilter(filters) : null;
        const res = await client.query({
          collection_name: vs.collectionName,
          filter: filter ?? "",
          limit: topK,
          output_fields: ["id", "metadata"],
          consistency_level: "Strong",
        });
        const rows = (res?.data ?? []).map((row) => ({
          id: String(row.id),
          payload: (row.metadata as Record<string, unknown> | undefined) ?? {},
        }));
        return [rows, rows.length];
      };
      logger.debug("Patched MilvusDB.list() with consistency_level=Strong");
    } catch (e) {
      logger.debug("Milvus consistency patch skipped: %s", message(e));
    }
  }

  /** Flush Milvus before deleteAll, so mem0's list() sees every growing segment. */
  protected async _flushMilvus(): Promise<void> {
    try {
      const vs = this._milvusStore();
      if (vs) await vs.client?.flush({ collection_names: [vs.collectionName] });
    } catch (e) {
      logger.debug("Milvus flush skipped: %s", message(e));
    }
  }

  /** @throws MemoryConfigurationError when the provider is not initialized. */
  protected _ensureInitialized(): Mem0Memory {
    if (!this._initialized || !this._memory) {
      throw new MemoryConfigurationError(
        "Mem0Provider not initialized. Check configuration and ensure memory is enabled.",
      );
    }
    return this._memory;
  }

  /** mem0 identifiers: `conversationId` becomes `run_id`; only truthy values are included. */
  _buildIdentifiers(options: MemoryScopeOptions = {}): Record<string, string> {
    const ids: Record<string, string> = {};
    if (options.userId) ids.user_id = options.userId;
    if (options.agentId) ids.agent_id = options.agentId;
    // mem0 has no native conversation_id; it uses run_id for conversation-level scoping
    if (options.conversationId) ids.run_id = options.conversationId;
    return ids;
  }

  /** The provider name. */
  get providerName(): string {
    return "mem0";
  }

  /** Whether the provider is initialized. */
  get isInitialized(): boolean {
    return this._initialized;
  }

  /** Add memories (mem0 extracts facts, embeds and stores them) behind the pre_store_filter gate. */
  async add(messages: MemoryMessages, options: MemoryAddOptions = {}): Promise<MemoryAddResult> {
    const memory = this._ensureInitialized();
    const { metadata, customPrompt, infer = true, preStoreFilter } = options;
    const kwargs: Record<string, unknown> = { ...entity(this._buildIdentifiers(options)) };
    if (nonEmpty(metadata)) kwargs.metadata = metadata;
    if (!infer) kwargs.infer = false;
    // mem0ai 3.3.1 has no per-call prompt (only `customInstructions` in its config); kept for parity.
    if (customPrompt) kwargs.prompt = customPrompt;
    try {
      logger.debug(
        "mem0.add() with: user_id=%s, agent_id=%s, conversation_id=%s",
        logId(options.userId),
        logId(options.agentId),
        logId(options.conversationId),
      );
      const [response, suppressed] = await usePreStoreFilter(
        memory,
        preStoreFilter,
        async (sup): Promise<[unknown, string[]]> => [await memory.add(messages, kwargs), [...sup]],
      );
      const result = MemoryAddResult.fromMem0Response(response as Record<string, unknown>);
      result.results = result.results.map(hoistEvent);
      result.suppressed = suppressed;
      if (suppressed.length > 0) {
        logger.info(
          "🚫 pre_store_filter suppressed %d fact(s) before the write",
          suppressed.length,
        );
      }
      logger.debug("mem0.add() result: %s, %s memories", result.message, result.results.length);
      return result;
    } catch (e) {
      logger.error("mem0.add() failed: %s", message(e), logOpts({ excInfo: e }));
      reportError(e, { context: "memory_add" });
      return new MemoryAddResult({ message: "Memory operation failed", results: [] });
    }
  }

  /** Semantic search; mem0 applies the metadata `filters` natively. */
  async search(query: string, options: MemorySearchOptions = {}): Promise<MemorySearchResult> {
    const memory = this._ensureInitialized();
    const limit = options.limit ?? 5;
    // The scope identifiers win over caller filters, as in mem0's own filter building.
    const filters: Record<string, unknown> = {
      ...(nonEmpty(options.filters) ? options.filters : {}),
      ...this._buildIdentifiers(options),
    };
    try {
      logger.debug("mem0.search() query='%s', limit=%s", logContent(query), limit);
      // mem0ai defaults threshold to 0.1; Python mem0 (threshold=None) drops nothing. 0 is its floor.
      const response = await memory.search(query, { topK: limit, filters, threshold: 0 });
      const result = MemorySearchResult.fromMem0Response(
        response as Record<string, unknown>,
        query,
        limit,
      );
      logger.debug("mem0.search() found %s results", result.totalResults);
      return result;
    } catch (e) {
      logger.error("mem0.search() failed: %s", message(e), logOpts({ excInfo: e }));
      reportError(e, { context: "memory_search" });
      return new MemorySearchResult({ results: [], query, limit, totalResults: 0 });
    }
  }

  /** One memory by id, or null (also on error). */
  async get(memoryId: string): Promise<MemoryEntry | null> {
    const memory = this._ensureInitialized();
    try {
      logger.debug("mem0.get() memory_id=%s", logId(memoryId));
      const response = await memory.get(memoryId);
      return response ? MemoryEntry.fromMem0Result(response as Record<string, unknown>) : null;
    } catch (e) {
      logger.error(
        "mem0.get() failed for %s: %s",
        logId(memoryId),
        message(e),
        logOpts({ excInfo: e }),
      );
      reportError(e, { context: "memory_get" });
      return null;
    }
  }

  /** Every memory of a scope ([] on error). */
  async getAll(options: MemoryGetAllOptions = {}): Promise<MemoryEntry[]> {
    const memory = this._ensureInitialized();
    const ids = this._buildIdentifiers(options);
    const kwargs: Record<string, unknown> = { filters: ids };
    if (options.limit) kwargs.topK = options.limit;
    try {
      logger.debug("mem0.get_all() with: %s", logId(ids));
      const response = (await memory.getAll(kwargs)) as { results?: Record<string, unknown>[] };
      const memories = (response.results ?? []).map((m) => MemoryEntry.fromMem0Result(m));
      logger.debug("mem0.get_all() returned %s memories", memories.length);
      return memories;
    } catch (e) {
      logger.error("mem0.get_all() failed: %s", message(e), logOpts({ excInfo: e }));
      reportError(e, { context: "memory_get_all" });
      return [];
    }
  }

  /** Delete one memory; true whenever mem0 does not throw. */
  async delete(memoryId: string): Promise<boolean> {
    const memory = this._ensureInitialized();
    try {
      logger.debug("mem0.delete() memory_id=%s", logId(memoryId));
      await memory.delete(memoryId);
      logger.info("Memory deleted: %s", logId(memoryId));
      return true;
    } catch (e) {
      logger.error(
        "mem0.delete() failed for %s: %s",
        logId(memoryId),
        message(e),
        logOpts({ excInfo: e }),
      );
      reportError(e, { context: "memory_delete" });
      return false;
    }
  }

  /** Delete every memory of a scope (flushes Milvus first). */
  async deleteAll(options: MemoryScopeOptions = {}): Promise<boolean> {
    const memory = this._ensureInitialized();
    const ids = this._buildIdentifiers(options);
    try {
      logger.debug("mem0.delete_all() with: %s", logId(ids));
      await this._flushMilvus();
      await memory.deleteAll(entity(ids));
      logger.info("All memories deleted for: %s", logId(ids));
      return true;
    } catch (e) {
      logger.error("mem0.delete_all() failed: %s", message(e), logOpts({ excInfo: e }));
      reportError(e, { context: "memory_delete_all" });
      return false;
    }
  }

  /**
   * Update a memory. Given `metadata` REPLACES the payload (mem0's core keys survive), as in Python
   * mem0; mem0ai 3.3.1 would merge it, so the store write is scoped to drop the other keys. Without
   * `metadata` the row's metadata is kept (Python mem0 would wipe it; see docs/memory.md).
   * @throws MemoryUpdateError when mem0 fails or returns nothing.
   */
  async update(
    memoryId: string,
    data: string,
    options: MemoryUpdateOptions = {},
  ): Promise<MemoryEntry> {
    const memory = this._ensureInitialized();
    const kwargs: Record<string, unknown> = { text: data };
    if (options.metadata != null) kwargs.metadata = options.metadata;
    if (options.customPrompt) kwargs.prompt = options.customPrompt;
    let response: unknown;
    try {
      logger.debug("mem0.update() memory_id=%s", logId(memoryId));
      const metadata = options.metadata;
      response = await (metadata != null
        ? replacingPayload(metadata, () => memory.update(memoryId, kwargs))
        : memory.update(memoryId, kwargs));
    } catch (e) {
      logger.error(
        "mem0.update() failed for %s: %s",
        logId(memoryId),
        message(e),
        logOpts({ excInfo: e }),
      );
      reportError(e, { context: "memory_update" });
      throw new MemoryUpdateError(`Failed to update memory: ${message(e)}`, {
        memoryId,
        originalError: e instanceof Error ? e : null,
      });
    }
    if (response == null) throw new MemoryUpdateError("mem0.update() returned None", { memoryId });
    logger.info("Memory updated: %s", logId(memoryId));
    return MemoryEntry.fromMem0Result(response as Record<string, unknown>);
  }

  /** Every version of a memory ([] on error). */
  async history(memoryId: string): Promise<Record<string, unknown>[]> {
    const memory = this._ensureInitialized();
    try {
      logger.debug("mem0.history() memory_id=%s", logId(memoryId));
      const history = toPythonHistory(
        (await memory.history(memoryId)) as Record<string, unknown>[],
      );
      logger.debug("mem0.history() returned %s versions", history.length);
      return history;
    } catch (e) {
      logger.error(
        "mem0.history() failed for %s: %s",
        logId(memoryId),
        message(e),
        logOpts({ excInfo: e }),
      );
      reportError(e, { context: "memory_history" });
      return [];
    }
  }

  /** Reset the entire memory store. WARNING: deletes ALL memories. */
  async reset(): Promise<boolean> {
    const memory = this._ensureInitialized();
    try {
      logger.warning("mem0.reset() - Resetting entire memory store");
      await memory.reset();
      logger.info("Memory store reset successfully");
      return true;
    } catch (e) {
      logger.error("mem0.reset() failed: %s", message(e), logOpts({ excInfo: e }));
      reportError(e, { context: "memory_reset" });
      return false;
    }
  }

  /** Close the provider and release resources. */
  async close(): Promise<void> {
    this._initialized = false;
    this._memory = null;
    this._mem0Config = null;
    logger.debug("Mem0Provider closed");
  }
}

// Python's @observe(name=..., capture_output=True) on add and search; span inputs are keyed by
// Python's parameter names (the keyword-only ones are read from the options object).
const SCOPE = ["user_id", "agent_id", "conversation_id"];
const SPANS: Record<string, ObserveOptions> = {
  add: {
    name: "memory_add",
    argNames: ["messages"],
    kwNames: [...SCOPE, "metadata", "custom_prompt", "infer", "pre_store_filter"],
    defaults: { infer: true },
  },
  search: {
    name: "memory_search",
    argNames: ["query"],
    kwNames: [...SCOPE, "limit", "filters"],
    defaults: { limit: 5 },
  },
};
const proto = Mem0Provider.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
for (const [method, opts] of Object.entries(SPANS)) {
  proto[method] = observe({ ...opts, captureOutput: true })(
    proto[method] as (...a: unknown[]) => unknown,
  );
}
