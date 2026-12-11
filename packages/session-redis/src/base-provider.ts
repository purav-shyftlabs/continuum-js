// Port of continuum/session/providers/redis.py: the Redis session operations, shared by the ioredis
// and Upstash providers through the RedisLike adapter. Keys, JSON and command order follow
// spec 05 §3.2/§3.3 so Python and TS processes share sessions.
import {
  getLogger,
  logContent,
  logId,
  logOpts,
  PyDateTime,
  pyJsonDumps,
  pyJsonLoads,
} from "@shyftlabs/continuum-core";
import { type ObserveOptions, observe } from "@shyftlabs/continuum-observability";
import {
  type ChatMessage,
  computeSessionId,
  legacySessionId,
  SessionConnectionError,
  SessionMessage,
  SessionMessageLimitError,
  SessionMetadata,
  SessionNotEnabledError,
  SessionNotFoundError,
  sessionMessagesKey,
  sessionMetadataKey,
} from "@shyftlabs/continuum-session";
import { RedisLikeConnection } from "./connection.js";
import { errorMessage, isCorrupt, parseMetadata } from "./parse.js";
import type { RedisLike } from "./redis-like.js";

const logger = getLogger("continuum.session.providers.redis");

/** Log at debug (the caller owns reporting) and surface the failure as SessionConnectionError. */
function surface(op: string, prefix: string, sessionId: string, e: unknown): never {
  logger.debug("Redis %s failed (surfacing to caller): %s", op, errorMessage(e));
  throw new SessionConnectionError(`${prefix}: ${errorMessage(e)}`, {
    sessionId,
    originalError: e as Error,
  });
}

/**
 * Session storage in Redis: a JSON STRING per session for metadata and a LIST of JSON messages in
 * chronological order, both with the configured TTL, and a sliding window for the message limit.
 */
export abstract class RedisLikeSessionProvider extends RedisLikeConnection {
  /** Redis key of a session's messages LIST. */
  _getSessionKey(sessionId: string): string {
    return sessionMessagesKey(this._config.key_prefix, sessionId);
  }

  /** Redis key of a session's metadata STRING. */
  _getMetadataKey(sessionId: string): string {
    return sessionMetadataKey(this._config.key_prefix, sessionId);
  }

  /** Deterministic session id (HMAC-keyed when `hash_session_ids` is on). */
  _computeSessionId(
    sessionId: string | null | undefined,
    userId: string | null | undefined,
    conversationId: string | null | undefined,
  ): string {
    return computeSessionId(sessionId, userId, conversationId, {
      secret: this._config.active_session_id_secret,
    });
  }

  private _dumps(metadata: SessionMetadata): string {
    return pyJsonDumps(metadata.toDict());
  }

  /**
   * Move a pre-hashing plaintext session under its new keyed id. RENAME is atomic, so two workers
   * racing on the first touch are safe: the loser's RENAME fails and it reads the winner's keys.
   * True when a legacy session was moved into place.
   */
  private async _migrateLegacySession(
    redis: RedisLike,
    resolved: string,
    sessionId: string | null,
    userId: string | null,
    conversationId: string | null,
  ): Promise<boolean> {
    if (!this._config.active_session_id_secret) return false;
    const legacy = legacySessionId(sessionId, userId, conversationId);
    if (legacy === null || legacy === resolved) return false;

    const legacyMeta = this._getMetadataKey(legacy);
    if (!(await redis.exists(legacyMeta))) return false;
    try {
      await redis.rename(legacyMeta, this._getMetadataKey(resolved));
    } catch (e) {
      logger.debug("Legacy session migration skipped for %s: %s", logId(resolved), errorMessage(e));
      return false;
    }
    const legacyMessages = this._getSessionKey(legacy);
    if (await redis.exists(legacyMessages)) {
      try {
        await redis.rename(legacyMessages, this._getSessionKey(resolved));
      } catch (e) {
        logger.debug(
          "Legacy message migration skipped for %s: %s",
          logId(resolved),
          errorMessage(e),
        );
      }
    }
    // The stored metadata still carries the old id; correct it.
    const raw = await redis.get(this._getMetadataKey(resolved));
    if (raw) {
      const metadata = SessionMetadata.fromDict(pyJsonLoads(raw) as Record<string, unknown>);
      metadata.sessionId = resolved;
      await redis.set(this._getMetadataKey(resolved), this._dumps(metadata), {
        ex: this._config.ttl_seconds,
      });
    }
    logger.info("Migrated session to keyed id: %s", logId(resolved));
    return true;
  }

  async getOrCreateSession(
    sessionId: string | null = null,
    userId: string | null = null,
    conversationId: string | null = null,
  ): Promise<string> {
    const redis = this._ensureEnabled();
    // InvalidIdentifierError propagates unwrapped (outside the try, as in Python).
    const resolved = this._computeSessionId(sessionId, userId, conversationId);
    const ttl = this._config.ttl_seconds;
    try {
      const metadataKey = this._getMetadataKey(resolved);
      const messagesKey = this._getSessionKey(resolved);
      let raw = await redis.get(metadataKey);
      if (
        !raw &&
        (await this._migrateLegacySession(redis, resolved, sessionId, userId, conversationId))
      ) {
        raw = await redis.get(metadataKey);
      }
      if (raw) {
        // Session exists: refresh TTLs and return.
        const metadata = SessionMetadata.fromDict(pyJsonLoads(raw) as Record<string, unknown>);
        metadata.lastAccessedAt = PyDateTime.now();
        await redis
          .multi()
          .set(metadataKey, this._dumps(metadata), ttl)
          .expire(messagesKey, ttl)
          .exec();
        logger.debug("Retrieved existing session: %s", logId(resolved));
        return resolved;
      }
      // Create atomically with SET NX so concurrent creates of one deterministic key cannot overwrite.
      const metadata = new SessionMetadata({
        sessionId: resolved,
        userId,
        conversationId,
        createdAt: PyDateTime.now(),
        lastAccessedAt: PyDateTime.now(),
        messageCount: 0,
      });
      if (await redis.set(metadataKey, this._dumps(metadata), { ex: ttl, nx: true })) {
        logger.info(
          "Created new session: %s",
          logId(resolved),
          logOpts({ extra: { user_id: logId(userId), conversation_id: logId(conversationId) } }),
        );
      } else {
        // Lost the race: refresh TTLs on the winner's keys.
        await redis.multi().expire(metadataKey, ttl).expire(messagesKey, ttl).exec();
        logger.debug(
          "Race resolved: session already created by concurrent request: %s",
          logId(resolved),
        );
      }
      return resolved;
    } catch (e) {
      if (e instanceof SessionNotEnabledError || e instanceof SessionConnectionError) throw e;
      // The caller (SessionClient) owns logging/reporting; keep this layer quiet.
      surface("get_or_create_session", "Failed to get or create session", resolved, e);
    }
  }

  async addMessage(
    sessionId: string,
    message: ChatMessage,
    { metadata = null }: { metadata?: Record<string, unknown> | null } = {},
  ): Promise<void> {
    const redis = this._ensureEnabled();
    const ttl = this._config.ttl_seconds;
    try {
      const metadataKey = this._getMetadataKey(sessionId);
      const raw = await redis.get(metadataKey);
      if (!raw) throw new SessionNotFoundError(`Session not found: ${sessionId}`, { sessionId });
      let sessionMetadata: SessionMetadata;
      try {
        sessionMetadata = parseMetadata(raw);
      } catch (e) {
        if (!isCorrupt(e)) throw e;
        logger.error(
          "Corrupt session metadata for %s: %s. Raw preview: %s",
          logId(sessionId),
          errorMessage(e),
          logContent(raw),
        );
        throw new SessionConnectionError(`Corrupt session metadata for session: ${sessionId}`, {
          sessionId,
          originalError: e as Error,
        });
      }
      sessionMetadata.lastAccessedAt = PyDateTime.now();
      const messagesKey = this._getSessionKey(sessionId);
      // The list length is the atomic source of truth; the stored counter can drift.
      sessionMetadata.messageCount = await redis.llen(messagesKey);
      if (sessionMetadata.messageCount >= this._config.max_messages) {
        if (this._config.message_limit_strategy === "error") {
          throw new SessionMessageLimitError(
            `Session message limit exceeded: ${sessionMetadata.messageCount} >= ${this._config.max_messages}`,
            {
              sessionId,
              currentCount: sessionMetadata.messageCount,
              maxMessages: this._config.max_messages,
            },
          );
        }
        // Sliding window: LTRIM keeps from trim_count to the end.
        const trimCount = this._config.sliding_window_trim_count;
        await redis.ltrim(messagesKey, trimCount, -1);
        const actualCount = await redis.llen(messagesKey);
        sessionMetadata.messageCount = actualCount;
        logger.info(
          "Sliding window triggered: trimmed %s oldest messages",
          trimCount,
          logOpts({
            extra: {
              session_id: logId(sessionId),
              trimmed_count: trimCount,
              new_count: actualCount,
            },
          }),
        );
      }
      const sessionMessage = new SessionMessage({
        message,
        timestamp: PyDateTime.now(),
        metadata: metadata ?? {},
      });
      // RPUSH's reply is the new list length: the authoritative message_count.
      const [length] = await redis
        .multi()
        .rpush(messagesKey, pyJsonDumps(sessionMessage.toDict()))
        .expire(messagesKey, ttl)
        .exec();
      sessionMetadata.messageCount = Number(length);
      await redis.set(metadataKey, this._dumps(sessionMetadata), { ex: ttl });
      logger.debug(
        "Added message to session: %s",
        logId(sessionId),
        logOpts({ extra: { message_count: sessionMetadata.messageCount, role: message.role } }),
      );
    } catch (e) {
      // As in Python, the corrupt-metadata error is wrapped again here ("Failed to add ...: Corrupt ...").
      if (e instanceof SessionNotFoundError || e instanceof SessionMessageLimitError) throw e;
      surface("add_message", "Failed to add message to session", sessionId, e);
    }
  }

  async getMessages(sessionId: string, limit: number | null = null): Promise<ChatMessage[]> {
    const redis = this._ensureEnabled();
    const ttl = this._config.ttl_seconds;
    try {
      const metadataKey = this._getMetadataKey(sessionId);
      const raw = await redis.get(metadataKey);
      if (!raw) throw new SessionNotFoundError(`Session not found: ${sessionId}`, { sessionId });
      const messagesKey = this._getSessionKey(sessionId);
      let messages: ChatMessage[] = [];
      for (const entry of await redis.lrange(messagesKey, 0, -1)) {
        try {
          messages.push(
            SessionMessage.fromDict(pyJsonLoads(entry) as Record<string, unknown>).message,
          );
        } catch (e) {
          // Malformed entries (bad JSON, wrong types, failed validation) are skipped.
          logger.warning(
            "Skipping malformed session message in %s: %s. Raw preview: %s",
            logId(sessionId),
            errorMessage(e),
            logContent(entry),
          );
        }
      }
      // `limit` counts complete turns: the last limit*2 messages, cut to the first user message.
      if (limit && limit > 0) {
        const sliced = messages.slice(-(limit * 2));
        const firstUser = sliced.findIndex((m) => m.role === "user");
        messages = sliced.slice(firstUser === -1 ? sliced.length : firstUser);
      }
      // Always refresh, even for an empty list, so the messages key never outlives the metadata.
      const metadata = SessionMetadata.fromDict(pyJsonLoads(raw) as Record<string, unknown>);
      metadata.lastAccessedAt = PyDateTime.now();
      await redis
        .multi()
        .set(metadataKey, this._dumps(metadata), ttl)
        .expire(messagesKey, ttl)
        .exec();
      logger.debug(
        "Retrieved %s messages from session: %s",
        messages.length,
        logId(sessionId),
        logOpts({ extra: { limit } }),
      );
      return messages;
    } catch (e) {
      if (e instanceof SessionNotFoundError) throw e;
      surface("get_messages", "Failed to get messages from session", sessionId, e);
    }
  }

  /** Metadata with message_count reconciled from LLEN; null when missing. Does not refresh the TTL. */
  async getSessionMetadata(sessionId: string): Promise<SessionMetadata | null> {
    const redis = this._ensureEnabled();
    try {
      const raw = await redis.get(this._getMetadataKey(sessionId));
      if (!raw) return null;
      const metadata = SessionMetadata.fromDict(pyJsonLoads(raw) as Record<string, unknown>);
      metadata.messageCount = await redis.llen(this._getSessionKey(sessionId));
      return metadata;
    } catch (e) {
      surface("get_session_metadata", "Failed to get session metadata", sessionId, e);
    }
  }

  async updateSessionMetadata(sessionId: string, metadata: SessionMetadata): Promise<boolean> {
    const redis = this._ensureEnabled();
    const ttl = this._config.ttl_seconds;
    try {
      const metadataKey = this._getMetadataKey(sessionId);
      if (!(await redis.exists(metadataKey))) return false;
      await redis
        .multi()
        .set(metadataKey, this._dumps(metadata), ttl)
        .expire(this._getSessionKey(sessionId), ttl)
        .exec();
      logger.debug("Updated session metadata: %s", logId(sessionId));
      return true;
    } catch (e) {
      surface("update_session_metadata", "Failed to update session metadata", sessionId, e);
    }
  }

  async clearSession(sessionId: string): Promise<boolean> {
    const redis = this._ensureEnabled();
    try {
      const messagesKey = this._getSessionKey(sessionId);
      const metadataKey = this._getMetadataKey(sessionId);
      const raw = await redis.get(metadataKey);
      if (raw) {
        const metadata = SessionMetadata.fromDict(pyJsonLoads(raw) as Record<string, unknown>);
        metadata.messageCount = 0;
        metadata.lastAccessedAt = PyDateTime.now();
        // One transaction, so a concurrent add_message cannot leave the count wrong.
        await redis
          .multi()
          .del(messagesKey)
          .set(metadataKey, this._dumps(metadata), this._config.ttl_seconds)
          .exec();
      } else {
        await redis.del(messagesKey);
      }
      logger.info("Cleared session: %s", logId(sessionId));
      return true;
    } catch (e) {
      surface("clear_session", "Failed to clear session", sessionId, e);
    }
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    const redis = this._ensureEnabled();
    try {
      await redis.del(this._getSessionKey(sessionId), this._getMetadataKey(sessionId));
      logger.info("Deleted session: %s", logId(sessionId));
      return true;
    } catch (e) {
      surface("delete_session", "Failed to delete session", sessionId, e);
    }
  }
}

// Python's @observe(name=..., capture_output=True) on each operation; span inputs are keyed by
// Python's parameter names (the keyword-only `metadata` of add_message comes from the options).
const SID = ["session_id"];
const SPANS: Record<string, ObserveOptions> = {
  getOrCreateSession: {
    name: "session_provider_get_or_create",
    argNames: ["session_id", "user_id", "conversation_id"],
    defaults: { session_id: null, user_id: null, conversation_id: null },
  },
  addMessage: {
    name: "session_provider_add_message",
    argNames: ["session_id", "message"],
    kwNames: ["metadata"],
  },
  getMessages: {
    name: "session_provider_get_messages",
    argNames: ["session_id", "limit"],
    defaults: { limit: null },
  },
  getSessionMetadata: { name: "session_provider_get_metadata", argNames: SID },
  updateSessionMetadata: {
    name: "session_provider_update_metadata",
    argNames: ["session_id", "metadata"],
  },
  clearSession: { name: "session_provider_clear", argNames: SID },
  deleteSession: { name: "session_provider_delete", argNames: SID },
};
const proto = RedisLikeSessionProvider.prototype as unknown as Record<
  string,
  (...a: unknown[]) => unknown
>;
for (const [method, opts] of Object.entries(SPANS)) {
  proto[method] = observe({ ...opts, captureOutput: true })(
    proto[method] as (...a: unknown[]) => unknown,
  );
}
