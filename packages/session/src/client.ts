// Port of continuum/session/client.py: the high-level session API. Lazy provider resolution with
// the in-memory fallback, the ownership gate, and the long-term memory write. Globals are in client-global.ts.
import {
  type BackgroundTaskRegistry,
  logId,
  logOpts,
  pySlice,
  pyStr,
} from "@shyftlabs/continuum-core";
import { type ObserveOptions, observe } from "@shyftlabs/continuum-observability";
import type { BaseSessionProvider } from "./base.js";
import { storeInMemory } from "./client-memory.js";
import { requireOwnership } from "./client-ownership.js";
import { emitDegradedMetric, initializeProvider, resolveProvider } from "./client-provider.js";
import {
  type AddMessageOptions,
  internals,
  logger,
  type MemoryClientLike,
  type ProviderArgs,
  type ProviderMethod,
  type ProviderResult,
  type RelevantMemoriesOptions,
  type SessionClientLike,
} from "./client-support.js";
import { SessionConfig } from "./config.js";
import {
  SessionConnectionError,
  SessionError,
  SessionMessageLimitError,
  SessionNotEnabledError,
  SessionNotFoundError,
} from "./exceptions.js";
import { MemorySessionProvider } from "./providers/index.js";
import type { ChatMessage, SessionMetadata } from "./types.js";

const NOT_AVAILABLE =
  "Session provider is not available. " +
  "Check SESSION_ENABLED=true and provider configuration (SESSION_REDIS_HOST, SESSION_REDIS_PORT).";

/** Constructor options of {@link SessionClient}. */
export interface SessionClientOptions {
  /** Defaults to `new SessionConfig()` (global settings). */
  sessionConfig?: SessionConfig | null;
  /** Trusted for the client's lifetime; otherwise resolved live from the container on each use. */
  memoryClient?: MemoryClientLike | null;
  /** Trusted as-is: never probed or swapped for the in-memory fallback. */
  provider?: BaseSessionProvider | null;
  /** Default true. */
  autoInitialize?: boolean;
  /** Registry for background memory writes; defaults to the container's. */
  backgroundTasks?: BackgroundTaskRegistry | null;
}

// The Python `str(e)` of a caught value.
const errText = (e: unknown): string => pyStr(e);

/**
 * Unified session client: short-term history through a session provider (Redis by default, with
 * an in-memory fallback) and long-term memory through the memory client.
 *
 * @example
 * const client = new SessionClient();
 * const sessionId = await client.getOrCreateSession(null, "user-123", "conv-456");
 * await client.addMessage(sessionId, { role: "user", content: "What's the weather like?" });
 * const messages = await client.getConversationHistory(sessionId);
 */
export class SessionClient implements SessionClientLike {
  readonly #config: SessionConfig;
  /** The active provider (null until resolved). Internal. */
  _provider: BaseSessionProvider | null;
  readonly #memoryClient: MemoryClientLike | null;
  readonly #explicitMemoryClient: boolean;
  #backgroundTasks: BackgroundTaskRegistry | null;
  /** Internal. */
  _initialized = false;
  #explicitProvider: boolean;
  #providerResolved: boolean;
  #resolving: Promise<BaseSessionProvider> | null = null;
  /** True once fallen back from Redis to the in-memory store. Internal. */
  _degraded = false;

  constructor(options: SessionClientOptions = {}) {
    this.#config = options.sessionConfig || new SessionConfig();
    this._provider = options.provider ?? null;
    this.#memoryClient = options.memoryClient ?? null;
    this.#explicitMemoryClient = this.#memoryClient !== null;
    this.#backgroundTasks = options.backgroundTasks ?? null;
    this.#explicitProvider = this._provider !== null;
    this.#providerResolved = this._provider !== null;
    if (options.autoInitialize ?? true) this.initialize();
  }

  /** The session provider (legacy synchronous resolution). */
  get provider(): BaseSessionProvider {
    if (!this._provider) this._initializeProvider();
    if (this._provider === null) throw new SessionNotEnabledError(NOT_AVAILABLE);
    return this._provider;
  }

  /** The current configuration. */
  get config(): SessionConfig {
    return this.#config;
  }

  /** The explicit memory client, else the container's current one (never cached). */
  _resolveMemoryClient(): MemoryClientLike | null {
    if (this.#explicitMemoryClient) return this.#memoryClient;
    try {
      return (internals.getContainer().memoryClient as MemoryClientLike | null) ?? null;
    } catch {
      // shortcut: no runtime registered a container (standalone use) means no memory client.
      return null;
    }
  }

  /** The effective memory client. @throws Error when none is available. */
  get memoryClient(): MemoryClientLike {
    const client = this._resolveMemoryClient();
    if (client == null) {
      throw new Error(
        "MemoryClient is not available. Ensure memory is enabled " +
          "and properly configured (MEMORY_ENABLED=true).",
      );
    }
    return client;
  }

  /** The background task registry (constructor or container), or null for synchronous writes. */
  get backgroundTasks(): BackgroundTaskRegistry | null {
    if (this.#backgroundTasks === null) {
      try {
        this.#backgroundTasks = internals.getContainer().backgroundTasks;
      } catch {
        return null;
      }
    }
    return this.#backgroundTasks;
  }

  /** Whether sessions are enabled. */
  get isEnabled(): boolean {
    return this.#config.enabled;
  }

  /**
   * True when sessions have fallen back from Redis to the non-durable in-memory store (alert on
   * it). Not set when the in-memory provider was chosen on purpose (`provider='memory'`).
   */
  get persistenceDegraded(): boolean {
    return this._degraded;
  }

  /** Set the session provider explicitly (trusted; never probed or swapped). */
  setProvider(provider: BaseSessionProvider): void {
    this._provider = provider;
    this.#explicitProvider = true;
    this.#providerResolved = true;
  }

  /** Resolve the active provider lazily and exactly once; a failed resolution is retried next call. */
  async _aprovider(): Promise<BaseSessionProvider> {
    if (this._provider !== null && this.#providerResolved) return this._provider;
    this.#resolving ??= this._resolveProvider().then(
      (provider) => {
        this._provider = provider;
        this.#providerResolved = true;
        this.#resolving = null;
        return provider;
      },
      (e: unknown) => {
        this.#resolving = null;
        throw e;
      },
    );
    return this.#resolving;
  }

  /** Pick the concrete provider from configuration and reachability. */
  _resolveProvider(): Promise<BaseSessionProvider> {
    return resolveProvider(this);
  }

  /** Build the in-memory provider and emit the single degradation warning. */
  _makeMemoryFallback(reason: string): BaseSessionProvider {
    logger.warning(
      "Session persistence falling back to non-durable in-memory store: %s. " +
        "Sessions will not survive a restart and are not shared across workers. " +
        "Set SESSION_ENABLED=false to silence this, or configure Redis " +
        "(SESSION_REDIS_HOST / SESSION_REDIS_PORT) for durable sessions.",
      reason,
    );
    this._degraded = true;
    emitDegradedMetric(true);
    return new MemorySessionProvider(this.#config);
  }

  /** Swap to in-memory after a mid-session connection loss; idempotent (one warning). */
  _degradeToMemory(reason: string): void {
    if (this._provider instanceof MemorySessionProvider) return;
    this._provider = this._makeMemoryFallback(reason);
    this.#providerResolved = true;
  }

  /** Invoke a provider method; on a connection loss degrade to in-memory and retry once. */
  async _call<K extends ProviderMethod>(
    method: K,
    ...args: ProviderArgs<K>
  ): Promise<ProviderResult<K>> {
    type Fn = (...a: ProviderArgs<K>) => Promise<ProviderResult<K>>;
    const provider = await this._aprovider();
    try {
      return await (provider[method] as unknown as Fn).apply(provider, args);
    } catch (e) {
      if (
        !(e instanceof SessionConnectionError) ||
        this.#explicitProvider ||
        provider instanceof MemorySessionProvider ||
        this.#config.fallback_mode === "fail"
      ) {
        throw e;
      }
      this._degradeToMemory(`Redis became unreachable mid-session (${errText(e)})`);
      const fallback = this._provider as BaseSessionProvider;
      return (fallback[method] as unknown as Fn).apply(fallback, args);
    }
  }

  /** Legacy synchronous provider resolution from the registry (used by the `provider` getter). */
  _initializeProvider(): void {
    if (this._provider === null) this._provider = initializeProvider(this.#config);
  }

  /** Mark the client initialized. Connects nothing: the provider is resolved on first use. */
  initialize(): boolean {
    this._initialized = true;
    return true;
  }

  /** @throws SessionNotEnabledError when sessions are disabled. */
  _ensureEnabled(): void {
    if (!this.isEnabled) {
      throw new SessionNotEnabledError(
        "Session operations require sessions to be enabled. " +
          "Set SESSION_ENABLED=true in your environment.",
      );
    }
  }

  /** Get an existing session or create one (deterministic ids); returns its id. Not ownership-gated. */
  async getOrCreateSession(
    sessionId: string | null = null,
    userId: string | null = null,
    conversationId: string | null = null,
  ): Promise<string> {
    this._ensureEnabled();
    try {
      const sid = await this._call("getOrCreateSession", sessionId, userId, conversationId);
      logger.info(
        "Session ready: %s",
        logId(sid),
        logOpts({ extra: { user_id: logId(userId), conversation_id: logId(conversationId) } }),
      );
      return sid;
    } catch (e) {
      logger.error("Failed to get or create session: %s", errText(e));
      internals.reportError(e, {
        context: "session_get_or_create",
        user_id: userId,
        metadata: { session_id: sessionId },
      });
      throw e;
    }
  }

  /** Add a message; optionally also write it to long-term memory (sync or background). */
  async addMessage(
    sessionId: string,
    message: ChatMessage,
    options: AddMessageOptions = {},
  ): Promise<void> {
    this._ensureEnabled();
    await requireOwnership(this, sessionId, "add_message");
    const { agentId = null, metadata = null, storeInMemory: store = true } = options;
    try {
      await this._call("addMessage", sessionId, message, { metadata });

      // Best-effort long-term write; the short-term write above is always synchronous.
      const memoryClient = this._resolveMemoryClient();
      if (store && memoryClient?.isEnabled) {
        const registry = this.backgroundTasks;
        // Inside a Temporal activity the write must finish within the durable activity boundary.
        const configuredMode = this.#config.memory_write_mode;
        const inTemporal = internals.inTemporalActivity();
        const effectiveMode = inTemporal ? "sync" : configuredMode;
        const sid = sessionId ? logId(sessionId) : "none";
        const write = (): Promise<void> =>
          storeInMemory(this, {
            sessionId,
            message,
            agentId,
            metadata,
            extractionPrompt: options.extractionPrompt ?? null,
            preStoreFilter: options.preStoreFilter ?? null,
            onStored: options.onStored ?? null,
          });
        if (effectiveMode === "background" && registry !== null) {
          logger.info(
            "🧠 Memory write mode=background — scheduling mem0 write off the response path (session=%s)",
            sid,
          );
          const label = `mem-write:${sessionId ? pySlice(sessionId, 0, 8) : "none"}`;
          // A null spawn (closed registry) runs the write inline so it is never dropped.
          if (registry.spawn(write, { label }) === null) await write();
        } else {
          const reason =
            inTemporal && configuredMode === "background" ? " (forced: Temporal activity)" : "";
          logger.info(
            "🧠 Memory write mode=sync%s — awaiting mem0 write inline (session=%s)",
            reason,
            sid,
          );
          await write();
        }
      }
      logger.debug(
        "Added message to session: %s",
        logId(sessionId),
        logOpts({ extra: { role: message.role, store_in_memory: store } }),
      );
    } catch (e) {
      if (e instanceof SessionNotFoundError || e instanceof SessionMessageLimitError) throw e;
      logger.error("Failed to add message to session: %s", errText(e));
      internals.reportError(e, {
        context: "session_add_message",
        metadata: { session_id: sessionId, message_role: message.role },
      });
      throw new SessionError(`Failed to add message to session: ${errText(e)}`, {
        sessionId,
        originalError: e as Error,
      });
    }
  }

  /** Extract and store long-term memory for one message; never throws. Internal. */
  _storeInMemory(args: Parameters<typeof storeInMemory>[1]): Promise<void> {
    return storeInMemory(this, args);
  }

  /** Conversation history in chronological order; `limit` counts turns (request+response pairs). */
  async getConversationHistory(
    sessionId: string,
    limit: number | null = null,
  ): Promise<ChatMessage[]> {
    this._ensureEnabled();
    await requireOwnership(this, sessionId, "get_conversation_history");
    try {
      return await this._call("getMessages", sessionId, limit);
    } catch (e) {
      if (e instanceof SessionNotFoundError || e instanceof SessionMessageLimitError) throw e;
      throw this.#wrap(e, "get conversation history", "session_get_history", sessionId);
    }
  }

  /** Relevant long-term memories for the session's user and conversation (`[]` without memory). */
  async getRelevantMemories(
    sessionId: string,
    query: string,
    options: RelevantMemoriesOptions = {},
  ): Promise<unknown[]> {
    this._ensureEnabled();
    await requireOwnership(this, sessionId, "get_relevant_memories");
    const memoryClient = this._resolveMemoryClient();
    if (!memoryClient?.isEnabled) {
      logger.warning("Memory client not enabled, returning empty list");
      return [];
    }
    try {
      const metadata = await this._call("getSessionMetadata", sessionId);
      if (!metadata) {
        logger.warning("Session metadata not found: %s", logId(sessionId));
        return [];
      }
      const result = await this.memoryClient.search(query, {
        userId: metadata.userId,
        agentId: options.agentId ?? null,
        conversationId: metadata.conversationId,
        limit: options.limit ?? null,
      });
      return result.results;
    } catch (e) {
      throw this.#wrap(e, "get relevant memories", "session_get_memories", sessionId, {
        query: pySlice(query, 0, 100),
      });
    }
  }

  /** Clear all messages from a session (keeps the metadata). */
  async clearSession(sessionId: string): Promise<boolean> {
    this._ensureEnabled();
    await requireOwnership(this, sessionId, "clear_session");
    try {
      return await this._call("clearSession", sessionId);
    } catch (e) {
      throw this.#wrap(e, "clear session", "session_clear", sessionId);
    }
  }

  /** Delete a session completely (messages and metadata). */
  async deleteSession(sessionId: string): Promise<boolean> {
    this._ensureEnabled();
    await requireOwnership(this, sessionId, "delete_session");
    try {
      return await this._call("deleteSession", sessionId);
    } catch (e) {
      throw this.#wrap(e, "delete session", "session_delete", sessionId);
    }
  }

  /** Session metadata, or null when not found. */
  async getSessionMetadata(sessionId: string): Promise<SessionMetadata | null> {
    this._ensureEnabled();
    await requireOwnership(this, sessionId, "get_session_metadata");
    try {
      return await this._call("getSessionMetadata", sessionId);
    } catch (e) {
      throw this.#wrap(e, "get session metadata", "session_get_metadata", sessionId);
    }
  }

  /** Persist updated session metadata; false (with a warning) when the session does not exist. */
  async updateSessionMetadata(sessionId: string, metadata: SessionMetadata): Promise<boolean> {
    this._ensureEnabled();
    await requireOwnership(this, sessionId, "update_session_metadata");
    try {
      const result = await this._call("updateSessionMetadata", sessionId, metadata);
      if (!result) logger.warning("Session not found when updating metadata: %s", logId(sessionId));
      return result;
    } catch (e) {
      throw this.#wrap(e, "update session metadata", "session_update_metadata", sessionId);
    }
  }

  // Log, report and wrap a failure as `SessionError("Failed to <what>: <e>")`.
  #wrap(
    e: unknown,
    what: string,
    context: string,
    sessionId: string,
    extra: Record<string, unknown> = {},
  ): SessionError {
    logger.error("Failed to %s: %s", what, errText(e));
    internals.reportError(e, { context, metadata: { session_id: sessionId, ...extra } });
    return new SessionError(`Failed to ${what}: ${errText(e)}`, {
      sessionId,
      originalError: e as Error,
    });
  }
}

// @observe spans, as Python's decorators (names verbatim); span inputs are keyed by Python's
// parameter names (the keyword-only ones are read from the options object).
const SID = ["session_id"];
const SPANS: Record<string, ObserveOptions> = {
  getOrCreateSession: {
    name: "session_get_or_create",
    argNames: ["session_id", "user_id", "conversation_id"],
    defaults: { session_id: null, user_id: null, conversation_id: null },
  },
  addMessage: {
    name: "session_add_message",
    argNames: ["session_id", "message"],
    kwNames: [
      ...["agent_id", "metadata", "store_in_memory", "extraction_prompt", "pre_store_filter"],
      "on_stored",
    ],
    defaults: { store_in_memory: true },
  },
  getConversationHistory: {
    name: "session_get_history",
    argNames: ["session_id", "limit"],
    defaults: { limit: null },
  },
  getRelevantMemories: {
    name: "session_get_memories",
    argNames: ["session_id", "query"],
    kwNames: ["agent_id", "limit"],
  },
  clearSession: { name: "session_clear", argNames: SID },
  deleteSession: { name: "session_delete", argNames: SID },
  getSessionMetadata: { name: "session_get_metadata", argNames: SID },
  updateSessionMetadata: { name: "session_update_metadata", argNames: ["session_id", "metadata"] },
};
const proto = SessionClient.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
for (const [method, opts] of Object.entries(SPANS)) {
  proto[method] = observe({ ...opts, captureOutput: true })(
    proto[method] as (...a: unknown[]) => unknown,
  );
}
