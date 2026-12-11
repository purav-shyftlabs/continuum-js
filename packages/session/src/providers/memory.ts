// Port of continuum/session/providers/memory.py: the process-local session fallback.
//
// Used when Redis-backed persistence is unavailable: either explicitly unconfigured or unreachable
// at runtime. State is NOT durable: it lives only for the process lifetime and is not shared across
// workers, so this is a graceful-degradation path, not a production persistence backend. Semantics
// mirror the Redis provider (deterministic ids, sliding window, metadata bookkeeping); operations
// never raise connection errors. Python's threading.Lock is not needed: no section below awaits.
import { getLogger, logId, PyDateTime } from "@shyftlabs/continuum-core";
import { BaseSessionProvider } from "../base.js";
import type { SessionConfig } from "../config.js";
import { SessionMessageLimitError, SessionNotFoundError } from "../exceptions.js";
import { computeSessionId, legacySessionId } from "../identity.js";
import { type ChatMessage, SessionMessage, SessionMetadata } from "../types.js";

const logger = getLogger("continuum.session.providers.memory");

/** One stored session: its metadata and its messages in chronological order. */
export interface MemorySessionEntry {
  metadata: SessionMetadata;
  messages: SessionMessage[];
}

/**
 * Session provider backed by an in-process map. Functionally equivalent to the Redis provider for a
 * single process, minus durability and cross-process sharing; the automatic fallback when Redis is
 * disabled, unconfigured, or unreachable.
 */
export class MemorySessionProvider extends BaseSessionProvider {
  /** session id -> entry. Internal; exposed for tests that share one store between providers. */
  _store: Map<string, MemorySessionEntry> = new Map();
  private readonly _config: SessionConfig;
  private _initialized: boolean;

  /** `autoInitialize` is accepted for signature parity with the Redis provider and ignored. */
  constructor(config: SessionConfig, _autoInitialize = true) {
    super();
    this._config = config;
    this._initialized = config.enabled;
  }

  get providerName(): string {
    return "memory";
  }

  get config(): SessionConfig {
    return this._config;
  }

  get isInitialized(): boolean {
    return this._config.enabled && this._initialized;
  }

  /** No external resource to set up; ready immediately when enabled. */
  initialize(): boolean {
    this._initialized = this._config.enabled;
    return this._initialized;
  }

  /** Deterministic session id, same scheme as the Redis provider (HMAC-keyed when configured). */
  _computeSessionId(
    sessionId: string | null | undefined,
    userId: string | null | undefined,
    conversationId: string | null | undefined,
  ): string {
    return computeSessionId(sessionId, userId, conversationId, {
      secret: this._config.active_session_id_secret,
    });
  }

  /**
   * Move a pre-hashing plaintext session under its new keyed id. Sessions move on first touch and
   * the plaintext key is removed, so the guessable id stops resolving.
   */
  private _migrateLegacySession(
    resolved: string,
    sessionId: string | null | undefined,
    userId: string | null | undefined,
    conversationId: string | null | undefined,
  ): MemorySessionEntry | null {
    if (!this._config.active_session_id_secret) return null;
    const legacy = legacySessionId(sessionId, userId, conversationId);
    if (legacy === null || legacy === resolved) return null;
    const entry = this._store.get(legacy);
    if (entry === undefined) return null;
    this._store.delete(legacy);
    entry.metadata.sessionId = resolved;
    this._store.set(resolved, entry);
    logger.info("Migrated session to keyed id: %s", logId(resolved));
    return entry;
  }

  async getOrCreateSession(
    sessionId: string | null = null,
    userId: string | null = null,
    conversationId: string | null = null,
  ): Promise<string> {
    const resolved = this._computeSessionId(sessionId, userId, conversationId);
    const entry =
      this._store.get(resolved) ??
      this._migrateLegacySession(resolved, sessionId, userId, conversationId);
    const now = PyDateTime.now();
    if (entry) {
      entry.metadata.lastAccessedAt = now;
      return resolved;
    }
    this._store.set(resolved, {
      metadata: new SessionMetadata({
        sessionId: resolved,
        userId,
        conversationId,
        createdAt: now,
        lastAccessedAt: now,
        messageCount: 0,
      }),
      messages: [],
    });
    return resolved;
  }

  private _entry(sessionId: string): MemorySessionEntry {
    const entry = this._store.get(sessionId);
    if (entry === undefined) {
      throw new SessionNotFoundError(`Session not found: ${sessionId}`, { sessionId });
    }
    return entry;
  }

  async addMessage(
    sessionId: string,
    message: ChatMessage,
    { metadata = null }: { metadata?: Record<string, unknown> | null } = {},
  ): Promise<void> {
    const entry = this._entry(sessionId);
    const messages = entry.messages;
    if (messages.length >= this._config.max_messages) {
      if (this._config.message_limit_strategy === "error") {
        throw new SessionMessageLimitError(
          `Session message limit exceeded: ${messages.length} >= ${this._config.max_messages}`,
          { sessionId, currentCount: messages.length, maxMessages: this._config.max_messages },
        );
      }
      // Sliding window: drop the oldest messages to make room.
      const n = this._config.sliding_window_trim_count;
      // Python `del messages[:n]`: a negative n counts from the end.
      messages.splice(0, n >= 0 ? n : Math.max(0, messages.length + n));
    }
    messages.push(
      new SessionMessage({ message, timestamp: PyDateTime.now(), metadata: metadata ?? {} }),
    );
    entry.metadata.messageCount = messages.length;
    entry.metadata.lastAccessedAt = PyDateTime.now();
  }

  async getMessages(sessionId: string, limit: number | null = null): Promise<ChatMessage[]> {
    const entry = this._entry(sessionId);
    let messages = entry.messages.map((sm) => sm.message);
    entry.metadata.lastAccessedAt = PyDateTime.now();
    // `limit` counts complete turns; trim to the first user message, as the Redis provider does.
    if (limit && limit > 0) {
      const sliced = messages.slice(-(limit * 2));
      const firstUser = sliced.findIndex((m) => m.role === "user");
      messages = sliced.slice(firstUser === -1 ? sliced.length : firstUser);
    }
    return messages;
  }

  async getSessionMetadata(sessionId: string): Promise<SessionMetadata | null> {
    const entry = this._store.get(sessionId);
    if (entry === undefined) return null;
    entry.metadata.messageCount = entry.messages.length;
    return entry.metadata;
  }

  /** Replaces the stored metadata object; false when the session does not exist. */
  async updateSessionMetadata(sessionId: string, metadata: SessionMetadata): Promise<boolean> {
    const entry = this._store.get(sessionId);
    if (entry === undefined) return false;
    entry.metadata = metadata;
    return true;
  }

  async clearSession(sessionId: string): Promise<boolean> {
    const entry = this._store.get(sessionId);
    if (entry !== undefined) {
      entry.messages = [];
      entry.metadata.messageCount = 0;
      entry.metadata.lastAccessedAt = PyDateTime.now();
    }
    return true;
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    this._store.delete(sessionId);
    return true;
  }

  /** Release in-memory state. No external connections to close. */
  async close(): Promise<void> {
    this._store.clear();
    this._initialized = false;
  }
}
