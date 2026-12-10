// Port of continuum/memory/base.py: the abstract memory provider contract.
// Python's nine `*_sync` methods are dropped (spec 05 §4.1): JavaScript cannot block on a promise.
// Python's keyword-only arguments become one options object per method.
import type { MemoryAddResult, MemoryEntry, MemorySearchResult } from "./types.js";

/**
 * Veto gate run on the extracted facts before mem0 writes them; returns the facts to keep.
 * Python's is synchronous; TS also accepts a promise (the caller awaits it).
 */
export type PreStoreFilter = (facts: string[]) => string[] | Promise<string[]>;

/** Messages a provider extracts memories from: one text, several texts, or chat messages. */
export type MemoryMessages = string | string[] | Record<string, unknown>[];

/** Scope identifiers shared by the provider methods. */
export interface MemoryScopeOptions {
  userId?: string | null;
  agentId?: string | null;
  conversationId?: string | null;
}

export interface MemoryAddOptions extends MemoryScopeOptions {
  metadata?: Record<string, unknown> | null;
  /** Custom prompt for fact extraction. */
  customPrompt?: string | null;
  /** Defaults to true. */
  infer?: boolean;
  /** Only honoured by providers that declare `supportsPreStoreFilter`. */
  preStoreFilter?: PreStoreFilter | null;
}

export interface MemorySearchOptions extends MemoryScopeOptions {
  /** Defaults to 5. */
  limit?: number;
  /** Additional metadata filters (provider-specific). */
  filters?: Record<string, unknown> | null;
}

export interface MemoryGetAllOptions extends MemoryScopeOptions {
  limit?: number | null;
}

export interface MemoryUpdateOptions {
  customPrompt?: string | null;
  /**
   * Replacement metadata for the row, or null/undefined to leave it alone. Implementations
   * REPLACE rather than merge, so a caller editing one key must pass the whole payload back.
   */
  metadata?: Record<string, unknown> | null;
}

/**
 * Abstract base class for memory providers (mem0, Pinecone, Weaviate, ...). Every provider
 * implements this interface to work with `MemoryClient`. `await using provider = ...` closes it.
 */
export abstract class BaseMemoryProvider {
  /**
   * Whether `add()` honours `preStoreFilter` (spec 05 §4.8: replaces Python's signature check).
   * Providers that leave it unset get the client's warn-once path and never see the filter.
   */
  readonly supportsPreStoreFilter?: boolean;

  /** Add memories from messages or text. */
  abstract add(messages: MemoryMessages, options?: MemoryAddOptions): Promise<MemoryAddResult>;

  /** Search memories by semantic similarity. */
  abstract search(query: string, options?: MemorySearchOptions): Promise<MemorySearchResult>;

  /** Get one memory by id, or null when it does not exist. */
  abstract get(memoryId: string): Promise<MemoryEntry | null>;

  /** Get all memories of a scope. */
  abstract getAll(options?: MemoryGetAllOptions): Promise<MemoryEntry[]>;

  /** Delete one memory by id; true when deleted. */
  abstract delete(memoryId: string): Promise<boolean>;

  /** Delete all memories of a scope; true when deleted. */
  abstract deleteAll(options?: MemoryScopeOptions): Promise<boolean>;

  /** Update one memory's text (and, when given, replace its metadata). */
  abstract update(
    memoryId: string,
    data: string,
    options?: MemoryUpdateOptions,
  ): Promise<MemoryEntry>;

  /** Every version of a memory. */
  abstract history(memoryId: string): Promise<Record<string, unknown>[]>;

  /** Reset the entire memory store (USE WITH CAUTION): deletes ALL memories. */
  abstract reset(): Promise<boolean>;

  /** Close the provider and release resources. */
  abstract close(): Promise<void>;

  /** The provider name (e.g. "mem0"). */
  abstract get providerName(): string;

  /** Whether the provider is initialized and ready. */
  abstract get isInitialized(): boolean;

  /** Python `__aexit__`: `await using` closes the provider. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
