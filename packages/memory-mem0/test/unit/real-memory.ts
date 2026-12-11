// The real mem0ai Memory, gated, with telemetry and notices stubbed out, a fake LLM and embedder,
// the in-process vector store and an in-memory history (no network). Node only: it needs
// better-sqlite3's native addon.
import { createRequire } from "node:module";
import { activePreStoreFilter, buildFilteredMemoryClass, loadMem0Memory } from "../../src/index.js";

const Memory = loadMem0Memory();

export interface Embedder {
  embed(text: string, action?: string): Promise<number[]>;
  embedBatch(texts: string[], action?: string): Promise<number[][]>;
}

export type Real = {
  add(
    messages: string,
    options: Record<string, unknown>,
  ): Promise<{ results: { id: string | null; memory: string }[] }>;
  getAll(options: Record<string, unknown>): Promise<{ results: { memory: string }[] }>;
  embedder: Embedder;
  llm: { generateResponse(...args: unknown[]): Promise<string> };
};

export const realConfig = {
  embedder: { provider: "openai", config: { apiKey: "unused", embeddingDims: 4 } },
  vectorStore: { provider: "memory", config: { dimension: 4, dbPath: ":memory:" } },
  llm: { provider: "openai", config: { apiKey: "unused" } },
  disableHistory: true,
};

/** The real mem0 Memory with telemetry and notices stubbed out, gated, with fake LLM and embedder. */
export function realMemory(
  extracted: string[],
  seen: unknown[] = [],
  config: object = realConfig,
): Real {
  const Mem0 = Memory as NonNullable<typeof Memory>;
  class Quiet extends (Mem0 as unknown as new (c: object) => object) {
    async _initializeTelemetry() {}
    async _captureEvent() {}
    async _getTelemetryId() {
      return "test";
    }
    async _getNoticeTelemetryId() {}
    async _displayFirstRunNotice() {}
    async _displayScaleThresholdNotice() {}
    async _displayTemporalUsageNotice() {}
    async _displayDecayUsageNotice() {}
  }
  const memory = new (buildFilteredMemoryClass(Quiet))(config) as unknown as Real;
  memory.embedder = {
    embed: async () => {
      seen.push(activePreStoreFilter(memory));
      return [1, 0, 0, 0];
    },
    embedBatch: async (texts) => {
      seen.push(activePreStoreFilter(memory));
      return texts.map((_, i) => [0, 1, i, 0]);
    },
  };
  memory.llm = {
    generateResponse: async () => JSON.stringify({ memory: extracted.map((text) => ({ text })) }),
  };
  return memory;
}

// mem0's in-process stores need better-sqlite3's native addon, which Bun and Deno cannot load.
export function sqliteLoads(): boolean {
  try {
    const Database = createRequire(import.meta.url)("better-sqlite3") as new (
      p: string,
    ) => {
      close(): void;
    };
    new Database(":memory:").close();
    return true;
  } catch {
    return false;
  }
}
