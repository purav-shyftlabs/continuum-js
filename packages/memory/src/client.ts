// Port of continuum/memory/client.py: the high-level long-term memory API (policy gate,
// provenance, hidden-character stripping) in front of a provider from the registry.
// Python's nine `*_sync` methods and `_run_sync` are dropped (spec 05 §4.1): JavaScript cannot
// block on a promise, and the ambient policy (AsyncLocalStorage) follows every awaited call.
import {
  compareCodePoints,
  getLogger,
  isPlainObject,
  logContent,
  logId,
  logOpts,
  type PolicyStore,
  pyIsoNow,
  pyLen,
  pyRepr,
  pySlice,
  pyStr,
  resolveActivePolicy,
} from "@shyftlabs/continuum-core";
import { contentText, hasContentParts, stripHiddenChars } from "@shyftlabs/continuum-llm";
import type {
  BaseMemoryProvider,
  MemoryAddOptions,
  MemoryMessages,
  MemoryScopeOptions,
  MemoryUpdateOptions,
  PreStoreFilter,
} from "./base.js";
import { MemoryAccessDeniedError } from "./client-errors.js";
import { MemoryConfig } from "./config.js";
import { MemoryIdentifierError, MemoryNotEnabledError, MemoryNotFoundError } from "./exceptions.js";
import { importSibling } from "./import-sibling.js";
import { createProvider, isMem0Available, listProviders } from "./providers/index.js";
import { MemoryScope } from "./scopes.js";
import { truthy } from "./truthy.js";
import {
  type MemoryAddResult,
  type MemoryEntry,
  MemoryMetadata,
  type MemorySearchResult,
  PROVENANCE_LABELS_KEY,
  REVIEWED_KEY,
} from "./types.js";

const logger = getLogger("continuum.memory.client");

// Loaded by a non-literal specifier: the mem0 provider package (05-WP4) is optional.
const MEM0_PACKAGE: string = "@shyftlabs/continuum-memory-mem0";

/**
 * Remove invisible codepoints from anything going into long-term memory (replayed into every future
 * session). Copies, never mutates. Strings, and the string `content` of plain objects in a list, are
 * cleaned; a TS-only content-part list is reduced to its text (no media reaches extraction or the
 * embedder); anything else passes through.
 */
export function _stripHiddenFromMessages<T>(messages: T): T {
  if (typeof messages === "string") return stripHiddenChars(messages) as T;
  if (!Array.isArray(messages)) return messages;
  return messages.map((item: unknown) => {
    if (typeof item === "string") return stripHiddenChars(item);
    const c = isPlainObject(item) ? item.content : undefined;
    if (typeof c === "string" || hasContentParts(c)) {
      return { ...(item as object), content: stripHiddenChars(contentText(c)) };
    }
    return item; // structured content: left as is
  }) as T;
}

/** Constructor options of {@link MemoryClient}. */
export interface MemoryClientOptions {
  /** Defaults to `new MemoryConfig()` (settings and environment). */
  config?: MemoryConfig | null;
  /** Created from the registry when omitted. */
  provider?: BaseMemoryProvider | null;
  /** Initialize the provider immediately (default true). */
  autoInitialize?: boolean;
}

/** Explicit policy arguments; when no store is given the ambient run policy is used. */
export interface MemoryPolicyOptions {
  policyStore?: PolicyStore | null;
  /** Caller identity for policy evaluation (typically the agent name). */
  subject?: string | null;
  dataLabels?: Set<string> | null;
}

export interface MemoryClientAddOptions extends MemoryScopeOptions, MemoryPolicyOptions {
  metadata?: MemoryMetadata | Record<string, unknown> | null;
  /** Custom prompt for fact extraction. */
  customPrompt?: string | null;
  /** Defaults to true. */
  infer?: boolean;
  /** Veto gate for extracted facts; forwarded only to providers that declare support. */
  preStoreFilter?: PreStoreFilter | null;
}

export interface MemoryClientSearchOptions extends MemoryScopeOptions, MemoryPolicyOptions {
  /** Defaults to `config.search_limit` (0 counts as unset, as in Python). */
  limit?: number | null;
  /** Additional metadata filters (provider-specific). */
  filters?: Record<string, unknown> | null;
}

export interface MemoryClientGetAllOptions extends MemoryScopeOptions {
  limit?: number | null;
}

// MemoryScope.toIdentifiers() keys → provider option keys; custom scope ids pass through as is
// (a provider such as mem0 rejects them, as in Python).
const OPTION_KEYS: Record<string, string> = {
  user_id: "userId",
  agent_id: "agentId",
  conversation_id: "conversationId",
};
const toOptions = (scope: MemoryScope): MemoryScopeOptions =>
  Object.fromEntries(
    Object.entries(scope.toIdentifiers()).map(([k, v]) => [
      Object.hasOwn(OPTION_KEYS, k) ? OPTION_KEYS[k] : k,
      v,
    ]),
  );

/**
 * Unified memory client: scoping per isolation mode, the read/write policy gate, provenance and
 * hidden-character stripping, delegating storage to a provider (e.g. Mem0Provider).
 * `await using client = new MemoryClient(...)` closes it.
 */
export class MemoryClient {
  protected _config: MemoryConfig;
  protected _provider: BaseMemoryProvider | null;
  protected _initialized = false;
  protected _warnedSharedWrite = false;
  protected _warnedNoGate = false;

  constructor(options: MemoryClientOptions = {}) {
    this._config = options.config ?? new MemoryConfig();
    this._provider = options.provider ?? null;
    if ((options.autoInitialize ?? true) && this._config.enabled) this._initializeProvider();
  }

  /**
   * Like the constructor, but first loads `@shyftlabs/continuum-memory-mem0` (which registers the "mem0"
   * provider) when no provider is given and it is not registered yet.
   */
  static async create(options: MemoryClientOptions = {}): Promise<MemoryClient> {
    if (!options.provider && !isMem0Available()) {
      try {
        await importSibling(MEM0_PACKAGE);
      } catch {
        // not installed: the registry fallback below logs what is available
      }
    }
    return new MemoryClient(options);
  }

  /** Initialize the provider from the registry. Failures are logged; the client stays disabled. */
  protected _initializeProvider(): void {
    if (this._provider !== null) {
      this._initialized = this._provider.isInitialized;
      return;
    }
    if (!this._config.enabled) {
      logger.info("Memory is disabled. Set MEMORY_ENABLED=true to enable.");
      return;
    }
    try {
      let name = this._config.provider;
      const available = listProviders();
      if (available.length === 0) {
        logger.error(
          "No memory providers available. Install a provider package " +
            "(e.g., @shyftlabs/continuum-memory-mem0 for the mem0 provider)",
        );
        return;
      }
      if (!available.includes(name)) {
        logger.warning(
          "Provider '%s' not available. Available providers: %s. Falling back to '%s'",
          name,
          available,
          available[0],
        );
        name = available[0] as string;
      }
      this._provider = createProvider(name, this._config);
      this._initialized = this._provider.isInitialized;
      logger.info("Memory provider initialized: %s", name);
    } catch (e) {
      logger.error("Failed to initialize memory provider: %s", e, logOpts({ excInfo: e }));
    }
  }

  /** The current configuration. */
  get config(): MemoryConfig {
    return this._config;
  }

  /** The current provider, or null. */
  get provider(): BaseMemoryProvider | null {
    return this._provider;
  }

  /** Whether memory is enabled and initialized. */
  get isEnabled(): boolean {
    return this._config.enabled && this._initialized && this._provider !== null;
  }

  /**
   * Gate one memory operation on the run's data labels; returns the effective labels. Checks
   * `memory:<op>:<scope>` then the legacy `memory:<scope>`, with the labels as extra subjects.
   * Explicit policy arguments win; otherwise the ambient run policy is used.
   * @throws MemoryAccessDeniedError when the policy denies either resource.
   */
  protected _enforceMemoryPolicy(
    operation: string,
    scopeLabel: string,
    policy: MemoryPolicyOptions,
  ): Set<string> {
    const [store, subject, labels] = resolveActivePolicy(
      policy.policyStore,
      policy.subject,
      policy.dataLabels,
    );
    const effective = new Set(labels ?? []);
    if (store === null || subject === null) return effective;
    // A bare subject when there are no labels, not a one-element list (as in Python).
    const subjects =
      effective.size > 0 ? [subject, ...[...effective].sort(compareCodePoints)] : subject;
    for (const resource of [`memory:${operation}:${scopeLabel}`, `memory:${scopeLabel}`]) {
      const decision = store.check(subjects, resource);
      if (!decision.allowed) {
        throw new MemoryAccessDeniedError({
          operation,
          scope: scopeLabel,
          policyName: decision.policyName,
        });
      }
    }
    return effective;
  }

  /** Whether the provider honours `preStoreFilter` (its declared capability, spec 05 §4.8). */
  protected _providerSupportsGate(): boolean {
    return this._provider?.supportsPreStoreFilter === true;
  }

  /** @throws MemoryNotEnabledError when memory is not enabled and initialized. */
  _ensureEnabled(): void {
    if (!this.isEnabled) {
      throw new MemoryNotEnabledError(
        "Memory operations require memory to be enabled. " +
          "Set MEMORY_ENABLED=true in your environment.",
      );
    }
  }

  /**
   * The scope for the configured isolation mode.
   * @throws MemoryIdentifierError when the mode's required identifier is missing.
   */
  _buildScope(ids: MemoryScopeOptions = {}): MemoryScope {
    const mode = this._config.memory_isolation;
    try {
      return MemoryScope.fromIsolationMode(mode, ids);
    } catch (e) {
      throw new MemoryIdentifierError((e as Error).message, {
        isolationLevel: mode,
        requiredIdentifier: mode !== "shared" ? mode : null,
        originalError: e as Error,
      });
    }
  }

  // The non-null provider; only called after _ensureEnabled().
  private get _p(): BaseMemoryProvider {
    return this._provider as BaseMemoryProvider;
  }

  /** Add memories from messages or text (gated as `write`). */
  async add(
    messages: MemoryMessages,
    options: MemoryClientAddOptions = {},
  ): Promise<MemoryAddResult> {
    this._ensureEnabled();
    const { userId, agentId, conversationId, metadata, preStoreFilter } = options;
    // The session-save write path threads no RunContext; the ambient policy reaches it here.
    const labels = this._enforceMemoryPolicy("write", scopeLabel(agentId, userId), options);
    const identifiers = toOptions(this._buildScope({ userId, agentId, conversationId }));

    if (this._config.memory_isolation === "shared" && !this._warnedSharedWrite) {
      this._warnedSharedWrite = true;
      logger.warning(
        "memory_isolation='shared': this write goes to a single global scope " +
          "visible to every user and agent, so anything stored here -- including a " +
          "fact extracted from attacker-influenced content -- is recalled for " +
          "everyone. Set MEMORY_ISOLATION=user (the default) unless a shared " +
          "knowledge base is intended, and deny 'memory:shared' in a PolicyStore " +
          "for runs whose data must not become global.",
      );
    }

    const cleaned = _stripHiddenFromMessages(messages);
    let metadataDict = metadata instanceof MemoryMetadata ? metadata.toDict() : (metadata ?? null);
    // Provenance stamp (F6), copied not mutated; a clean row gets no key at all.
    if (labels.size > 0) {
      metadataDict = {
        ...metadataDict,
        [PROVENANCE_LABELS_KEY]: [...labels].sort(compareCodePoints),
      };
    }

    const gate: Pick<MemoryAddOptions, "preStoreFilter"> = {};
    if (preStoreFilter != null) {
      if (this._providerSupportsGate()) {
        gate.preStoreFilter = preStoreFilter;
      } else if (!this._warnedNoGate) {
        this._warnedNoGate = true;
        logger.warning(
          "%s does not accept pre_store_filter, so rejected facts are deleted " +
            "AFTER the write rather than stopped before it. That delete can lose a " +
            "race with the store's write visibility and leave the fact searchable. " +
            "Use a provider that supports the gate, or infer=False for content that " +
            "must never be written.",
          this._provider?.constructor.name,
        );
      }
    }

    return this._p.add(cleaned, {
      ...gate,
      ...identifiers,
      metadata: metadataDict,
      customPrompt: options.customPrompt ?? null,
      infer: options.infer ?? true,
    });
  }

  /** Search memories by semantic similarity (gated as `read`). */
  async search(
    query: string,
    options: MemoryClientSearchOptions = {},
  ): Promise<MemorySearchResult> {
    this._ensureEnabled();
    const { userId, agentId, conversationId, filters = null } = options;
    // Bound the query before the embedder (input cap ~8191 tokens; a token spans >= 1 char).
    const max = this._config.max_query_chars;
    if (max !== null && pyLen(query) > max) {
      logger.warning(
        "Memory search query of %s chars exceeds max_query_chars=%s; truncating before embedding. Raise MemoryConfig.max_query_chars (or set it to None) to change this.",
        pyLen(query),
        max,
      );
      query = pySlice(query, 0, max);
    }
    this._enforceMemoryPolicy("read", scopeLabel(agentId, userId), options);
    const scope = this._buildScope({ userId, agentId, conversationId });
    const identifiers = scope.toIdentifiers();
    const limit = options.limit || this._config.search_limit;
    logger.info(
      "🔍 MEMORY CLIENT SEARCH: query=%s, isolation=%s, identifiers=%s, limit=%s, filters=%s",
      logContent(query),
      this._config.memory_isolation,
      logId(identifiers),
      limit,
      filters,
    );
    const result = await this._p.search(query, { ...toOptions(scope), limit, filters });
    logger.info(
      "✅ MEMORY CLIENT SEARCH RESULT: found %s memories (total_results=%s)",
      result.results.length,
      "totalResults" in result ? result.totalResults : "N/A",
    );
    return result;
  }

  /** One memory by id, or null. */
  async get(memoryId: string): Promise<MemoryEntry | null> {
    this._ensureEnabled();
    return this._p.get(memoryId);
  }

  /** Every memory of the scope. */
  async getAll(options: MemoryClientGetAllOptions = {}): Promise<MemoryEntry[]> {
    this._ensureEnabled();
    const { limit = null, ...ids } = options;
    return this._p.getAll({ ...toOptions(this._buildScope(ids)), limit });
  }

  /** Delete one memory by id; true when deleted. */
  async delete(memoryId: string): Promise<boolean> {
    this._ensureEnabled();
    return this._p.delete(memoryId);
  }

  /** Delete every memory of the scope; true when deleted. */
  async deleteAll(options: MemoryScopeOptions = {}): Promise<boolean> {
    this._ensureEnabled();
    return this._p.deleteAll(toOptions(this._buildScope(options)));
  }

  /**
   * Update one memory. `metadata` REPLACES the row's metadata (mem0 keeps only a fixed set of
   * keys), so pass the whole payload back with the edit applied; it is forwarded only when given,
   * since even null would be a replacement. To clear provenance after review, use markReviewed.
   */
  async update(
    memoryId: string,
    data: string,
    options: MemoryUpdateOptions = {},
  ): Promise<MemoryEntry> {
    this._ensureEnabled();
    const forwarded: MemoryUpdateOptions = { customPrompt: options.customPrompt ?? null };
    if (options.metadata != null) forwarded.metadata = options.metadata;
    return this._p.update(memoryId, data, forwarded);
  }

  /**
   * Record that a person reviewed a tainted row: its provenance label is replaced by a review
   * record `{by, at, cleared}`, so the row stops tainting runs that recall it.
   * @param options.reviewer Who reviewed it, recorded verbatim (a staff identity, not the end user).
   * @throws MemoryNotFoundError when the row does not exist.
   */
  async markReviewed(memoryId: string, options: { reviewer: string }): Promise<MemoryEntry> {
    this._ensureEnabled();
    const entry = await this._p.get(memoryId);
    if (entry == null) {
      throw new MemoryNotFoundError(`No memory with id ${pyRepr(memoryId)} to review`, {
        memoryId,
      });
    }
    const metadata: Record<string, unknown> = isPlainObject(entry.metadata)
      ? { ...entry.metadata }
      : {};
    const cleared = metadata[PROVENANCE_LABELS_KEY];
    delete metadata[PROVENANCE_LABELS_KEY];
    metadata[REVIEWED_KEY] = {
      by: options.reviewer,
      at: pyIsoNow(),
      cleared: Array.isArray(cleared) ? [...cleared].map(pyStr).sort(compareCodePoints) : [],
    };
    return this.update(memoryId, entry.memory, { metadata });
  }

  /** Every version of a memory. */
  async history(memoryId: string): Promise<Record<string, unknown>[]> {
    this._ensureEnabled();
    return this._p.history(memoryId);
  }

  /** Reset the entire memory store (USE WITH CAUTION). */
  async reset(): Promise<boolean> {
    this._ensureEnabled();
    return this._p.reset();
  }

  /** Close the provider and release resources. */
  async close(): Promise<void> {
    if (this._provider) await this._provider.close();
    this._initialized = false;
    logger.debug("Memory client closed");
  }

  /** Python `__aexit__`: `await using` closes the client. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

// Python `agent_id or user_id or "unknown"`, rendered as an f-string would.
const scopeLabel = (agentId: unknown, userId: unknown): string =>
  pyStr(truthy(agentId) ? agentId : truthy(userId) ? userId : "unknown");

// Global client state (one JS thread: no lock needed).
let globalClient: MemoryClient | null = null;
let globalInitialized = false;

/** Initialize the global memory client once at startup; true when it ends up enabled. */
export function initializeGlobalMemory(config: MemoryConfig | null = null): boolean {
  if (globalInitialized) return globalClient?.isEnabled ?? false;
  globalClient = new MemoryClient({ config, autoInitialize: true });
  globalInitialized = true;
  return globalClient.isEnabled;
}

/** The global memory client, initialized on first use. */
export function getGlobalMemoryClient(): MemoryClient {
  if (!globalInitialized) initializeGlobalMemory();
  if (globalClient === null) {
    globalClient = new MemoryClient({ autoInitialize: true });
    globalInitialized = true;
  }
  return globalClient;
}

/** Reset the global memory client (for tests). */
export function resetGlobalMemory(): void {
  globalClient = null;
  globalInitialized = false;
}
