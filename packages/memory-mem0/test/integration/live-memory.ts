// The `memory_client` fixture of the live memory suites (test_memory_system / _scenarios / _stress /
// _leak): a real MemoryClient from settings (mem0 + Qdrant + the configured LLM/embedder key),
// skipped when it is not enabled, wrapped so every userId / agentId it sees is deleted afterwards.
import { randomUUID } from "node:crypto";
import { VectorStoreConnector } from "@shyftlabs/continuum-connectors/vector-store";
import {
  MemoryClient,
  type MemoryEntry,
  type MemorySearchResult,
} from "@shyftlabs/continuum-memory";
import {
  type Fixtures,
  type Tracked,
  test,
  trackedMemoryClient,
} from "@shyftlabs/continuum-test-utils";
import type { TestAPI } from "vitest";
import "../../src/index.js"; // registers the "mem0" provider

/** `prefix` plus 10 hex chars (Python `f"{prefix}-{uuid.uuid4().hex[:10]}"`). */
export const uid = (prefix: string, n = 10): string =>
  `${prefix}-${randomUUID().replaceAll("-", "").slice(0, n)}`;

/** Memories joined with spaces, lowercased (the suites' `" ".join(r.memory.lower() ...)`). */
export const text = (r: MemorySearchResult | MemoryEntry[], lower = true): string => {
  const s = ("results" in r ? r.results : r).map((m) => m.memory).join(" ");
  return lower ? s.toLowerCase() : s;
};

/**
 * A real MemoryClient, or null when memory cannot be enabled (service or key absent). Python's
 * mem0 connects to the vector store at init, so an unreachable store leaves the client disabled;
 * mem0-TS connects lazily, so the store is probed here to keep that skip.
 */
export async function liveMemoryClient(
  options: Parameters<typeof MemoryClient.create>[0] = {},
): Promise<MemoryClient | null> {
  const client = await MemoryClient.create(options);
  if (!client.isEnabled) return null;
  return (await new VectorStoreConnector(client.config).aping()) ? client : null;
}

/** vitest `it` with the `memoryClient` fixture. */
export const memoryTest: TestAPI<Fixtures & { memoryClient: Tracked<MemoryClient> }> = test.extend<{
  memoryClient: Tracked<MemoryClient>;
}>({
  memoryClient: async ({ skip }, use) => {
    const client = await liveMemoryClient();
    if (!client) return skip("Memory client not enabled");
    const tracked = trackedMemoryClient(client);
    await use(tracked);
    for (const userId of tracked.created.userIds) {
      await client.deleteAll({ userId }).catch(() => undefined);
    }
    for (const agentId of tracked.created.agentIds) {
      await client.deleteAll({ agentId }).catch(() => undefined);
    }
  },
});
