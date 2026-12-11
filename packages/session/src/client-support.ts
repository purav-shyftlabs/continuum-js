// Shared pieces of the SessionClient (continuum/session/client.py): the module logger, the
// patchable collaborators (`internals`), and the frozen interfaces other groups' fakes implement.
import type { BackgroundTaskRegistry } from "@shyftlabs/continuum-core";
import { getLogger, locateContainer, type OrchestratorLogger } from "@shyftlabs/continuum-core";
import { getMetricsCollector, reportError } from "@shyftlabs/continuum-observability";
import type { BaseSessionProvider } from "./base.js";
import type { ChatMessage, SessionMetadata } from "./types.js";

/** Logger of `continuum.session.client`. */
export const logger: OrchestratorLogger = getLogger("continuum.session.client");

/**
 * A fact filter: returns the facts allowed to stay. Synchronous in Python; TS also accepts a
 * promise, which is awaited.
 */
export type FactFilter = (facts: string[]) => string[] | Promise<string[]>;

/** Called with the fact texts that ended up stored (only when there are some). May return a promise. */
export type OnStored = (facts: string[]) => unknown;

/** The memory-client surface the SessionClient uses (`MemoryClient` satisfies it). Frozen in 05-WP7. */
export interface MemoryClientLike {
  readonly isEnabled: boolean;
  add(
    messages: Record<string, unknown>[],
    options?: {
      userId?: string | null;
      agentId?: string | null;
      conversationId?: string | null;
      metadata?: Record<string, unknown> | null;
      customPrompt?: string | null;
      preStoreFilter?: FactFilter | null;
    },
  ): Promise<{ results: unknown[]; suppressed?: string[] | null }>;
  search(
    query: string,
    options?: {
      userId?: string | null;
      agentId?: string | null;
      conversationId?: string | null;
      limit?: number | null;
    },
  ): Promise<{ results: unknown[] }>;
  /** False (exactly) means the delete failed; undefined counts as success, as Python's `is False`. */
  delete(memoryId: string): Promise<boolean | undefined | undefined>;
}

/** Keyword options of `SessionClient.addMessage` (Python keyword-only arguments). */
export interface AddMessageOptions {
  agentId?: string | null;
  metadata?: Record<string, unknown> | null;
  /** Also store the message in long-term memory (default true). */
  storeInMemory?: boolean;
  extractionPrompt?: string | null;
  preStoreFilter?: FactFilter | null;
  onStored?: OnStored | null;
}

/** Options of `SessionClient.getRelevantMemories`. */
export interface RelevantMemoriesOptions {
  agentId?: string | null;
  limit?: number | null;
}

/** The SessionClient surface other groups (runner, LLM client, fakes) rely on. Frozen in 05-WP7. */
export interface SessionClientLike {
  readonly isEnabled: boolean;
  readonly persistenceDegraded: boolean;
  getOrCreateSession(
    sessionId?: string | null,
    userId?: string | null,
    conversationId?: string | null,
  ): Promise<string>;
  addMessage(sessionId: string, message: ChatMessage, options?: AddMessageOptions): Promise<void>;
  getConversationHistory(sessionId: string, limit?: number | null): Promise<ChatMessage[]>;
  getRelevantMemories(
    sessionId: string,
    query: string,
    options?: RelevantMemoriesOptions,
  ): Promise<unknown[]>;
  getSessionMetadata(sessionId: string): Promise<SessionMetadata | null>;
  updateSessionMetadata(sessionId: string, metadata: SessionMetadata): Promise<boolean>;
}

/** Provider methods `_call` may invoke. */
export type ProviderMethod =
  | "getOrCreateSession"
  | "addMessage"
  | "getMessages"
  | "getSessionMetadata"
  | "clearSession"
  | "deleteSession"
  | "updateSessionMetadata";

/** The args of a provider method. */
export type ProviderArgs<K extends ProviderMethod> = Parameters<BaseSessionProvider[K]>;
/** The resolved result of a provider method. */
export type ProviderResult<K extends ProviderMethod> = Awaited<ReturnType<BaseSessionProvider[K]>>;

interface ActivityModule {
  Context: { current(): unknown };
}

/**
 * True when running inside a Temporal activity right now (Python `_in_temporal_activity`).
 * Synchronous; false when `@temporalio/activity` is not installed or on a runtime without
 * `node:module` (edge, browser).
 */
function inTemporalActivity(): boolean {
  try {
    const g = globalThis as {
      process?: { getBuiltinModule?: (id: string) => typeof import("node:module") | undefined };
    };
    const mod = g.process?.getBuiltinModule?.("node:module");
    if (!mod) return false;
    const req = mod.createRequire(import.meta.url);
    // Context.current() throws outside an activity.
    return Boolean((req("@temporalio/activity") as ActivityModule).Context.current());
  } catch {
    return false;
  }
}

/** The container's memory client and background registry; throws when no runtime is registered. */
function getContainer(): { memoryClient: unknown; backgroundTasks: BackgroundTaskRegistry } {
  return locateContainer();
}

/** Collaborators the tests replace with `vi.spyOn(internals, ...)` (ESM bindings cannot be patched). */
export const internals: {
  inTemporalActivity: () => boolean;
  reportError: typeof reportError;
  getMetricsCollector: typeof getMetricsCollector;
  getContainer: typeof getContainer;
} = { inTemporalActivity, reportError, getMetricsCollector, getContainer };
