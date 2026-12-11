// Shared fakes: a mem0 `Memory` stand-in (Python's MagicMock `_sync_memory`) injected through
// `new Mem0Provider(config, {memoryClass})`, and a configured MemoryConfig.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryConfig, type MemoryConfigInit } from "@shyftlabs/continuum-memory";
import { type Mock, vi } from "vitest";
import { Mem0Provider } from "../../src/index.js";

export interface FakeMemory {
  config: Record<string, unknown>;
  add: Mock;
  search: Mock;
  get: Mock;
  getAll: Mock;
  delete: Mock;
  deleteAll: Mock;
  update: Mock;
  history: Mock;
  reset: Mock;
  /** Rows the gated createMemory let through. */
  written: string[];
  createMemory(data: string, existingEmbeddings: unknown, metadata?: unknown): Promise<unknown>;
  updateMemory(
    memoryId: unknown,
    data: string,
    existingEmbeddings: unknown,
    metadata?: unknown,
  ): Promise<unknown>;
  vectorStore?: unknown;
}

/** A fake mem0 Memory class; `built` holds the instances the provider constructed. */
export function fakeMemoryClass(): {
  cls: new (config: Record<string, unknown>) => FakeMemory;
  built: FakeMemory[];
} {
  const built: FakeMemory[] = [];
  class Fake {
    written: string[] = [];
    add = vi.fn(async () => ({ results: [] }));
    search = vi.fn(async () => ({ results: [] }));
    get = vi.fn(async () => null);
    getAll = vi.fn(async () => ({ results: [] }));
    delete = vi.fn(async () => ({ message: "Memory deleted successfully!" }));
    deleteAll = vi.fn(async () => ({ message: "Memories deleted successfully!" }));
    update = vi.fn(async () => ({ message: "Memory updated successfully!" }));
    history = vi.fn(async () => []);
    reset = vi.fn(async () => undefined);
    constructor(readonly config: Record<string, unknown>) {
      built.push(this as unknown as FakeMemory);
    }
    async createMemory(data: string, _existingEmbeddings: unknown, _metadata?: unknown) {
      this.written.push(data);
      return `id-${this.written.length}`;
    }
    async updateMemory(
      memoryId: unknown,
      data: string,
      _existingEmbeddings: unknown,
      _metadata?: unknown,
    ) {
      this.written.push(data);
      return memoryId;
    }
  }
  return { cls: Fake as unknown as new (config: Record<string, unknown>) => FakeMemory, built };
}

/** A MemoryConfig that is_configured() (Python `_make_mem0_provider`'s config). */
export function mem0Config(init: MemoryConfigInit = {}): MemoryConfig {
  // Python mem0 builds real OpenAI clients at init, so the provider requires a key (restored after
  // each test by unstubEnvs). Tests that check the missing-credential path unset it themselves.
  vi.stubEnv("OPENAI_API_KEY", "test-openai-key");
  return new MemoryConfig({
    enabled: true,
    vector_store_provider: "qdrant",
    qdrant_host: "localhost",
    memory_llm_model: "gpt-4o-mini",
    embedder_provider: "openai",
    embedder_model: "text-embedding-3-small",
    embedding_dims: 1536,
    // the parent (the OS temp dir) exists, so to_mem0_config creates nothing
    history_db_path: join(tmpdir(), "continuum_mem0_test.db"),
    ...init,
  });
}

/** A real Mem0Provider over a fake mem0 Memory (Python `_make_mem0_provider`). */
export function makeProvider(init: MemoryConfigInit = {}): {
  provider: Mem0Provider;
  mem: FakeMemory;
} {
  const { cls, built } = fakeMemoryClass();
  const provider = new Mem0Provider(mem0Config(init), { memoryClass: cls });
  const mem = built[0];
  if (!mem) throw new Error("Mem0Provider did not construct the memory class");
  return { provider, mem };
}
