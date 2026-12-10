// Port of continuum/session/base.py: the contract every session provider implements.
import type { ChatMessage, SessionMetadata } from "./types.js";

/**
 * Abstract base class for session providers (memory, Redis, Upstash, ...). Arguments stay positional
 * in Python's order. `await using provider = ...` closes the provider (Python `async with`).
 */
export abstract class BaseSessionProvider {
  /** Get an existing session or create one; returns its id. */
  abstract getOrCreateSession(
    sessionId?: string | null,
    userId?: string | null,
    conversationId?: string | null,
  ): Promise<string>;

  /** Add a message to the session. */
  abstract addMessage(
    sessionId: string,
    message: ChatMessage,
    options?: { metadata?: Record<string, unknown> | null },
  ): Promise<void>;

  /** Conversation history in chronological order; `limit` counts turns. */
  abstract getMessages(sessionId: string, limit?: number | null): Promise<ChatMessage[]>;

  /** Session metadata, or null when the session does not exist. */
  abstract getSessionMetadata(sessionId: string): Promise<SessionMetadata | null>;

  /** Clear all messages (keep the metadata). */
  abstract clearSession(sessionId: string): Promise<boolean>;

  /** Delete the session completely (messages and metadata). */
  abstract deleteSession(sessionId: string): Promise<boolean>;

  /**
   * Persist updated metadata; false when the session does not exist. Implementations must refresh
   * the TTL on both the metadata key and the messages key.
   */
  abstract updateSessionMetadata(sessionId: string, metadata: SessionMetadata): Promise<boolean>;

  /** Close the provider and release resources. */
  abstract close(): Promise<void>;

  /** The provider name (e.g. "redis"). */
  abstract get providerName(): string;

  /** Whether the provider is initialized and ready. */
  abstract get isInitialized(): boolean;

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

/** Key of a session's metadata STRING (`{prefix}:{id}:metadata`), shared by the key-value providers. */
export function sessionMetadataKey(keyPrefix: string, sessionId: string): string {
  return `${keyPrefix}:${sessionId}:metadata`;
}

/** Key of a session's messages LIST (`{prefix}:{id}:messages`), shared by the key-value providers. */
export function sessionMessagesKey(keyPrefix: string, sessionId: string): string {
  return `${keyPrefix}:${sessionId}:messages`;
}
