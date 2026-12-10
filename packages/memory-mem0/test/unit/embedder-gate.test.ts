// TS-only: the part of the gate that has no Python counterpart (plan/spikes/SPIKE-mem0.md §a/§b).
// mem0ai 3.x writes add(infer=true) facts in one batch without createMemory, so the gate also guards
// the embedder. Checked on a stub and, when mem0ai/oss and better-sqlite3 load (Node), against the
// real Memory with a fake LLM and embedder, the in-process vector store and no history (telemetry
// stubbed out: no network).
import { createRequire } from "node:module";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  activePreStoreFilter,
  buildFilteredMemoryClass,
  filteredMemory,
  Memory,
  usePreStoreFilter,
} from "../../src/index.js";

interface Embedder {
  embed(text: string, action?: string): Promise<number[]>;
  embedBatch(texts: string[], action?: string): Promise<number[][]>;
}

const fact = fc.string({ minLength: 1, maxLength: 20 });
const unitEmbedder = (): Embedder => ({
  embed: async () => [1, 0, 0, 0],
  embedBatch: async (texts) => texts.map(() => [0, 1, 0, 0]),
});

function stubMemory() {
  class Base {
    embedder: Embedder = unitEmbedder();
    async createMemory(data: string) {
      return data;
    }
    async updateMemory(memoryId: string, data: string) {
      return memoryId + data;
    }
  }
  return new (filteredMemory(Base))() as Base;
}

describe("the embedder gate (stub)", () => {
  it("rejects only 'add' embeddings of rejected texts, inside the scope", async () => {
    await fc.assert(
      fc.asyncProperty(fc.uniqueArray(fact, { minLength: 2, maxLength: 6 }), async (texts) => {
        const memory = stubMemory();
        const [bad, ...good] = texts as [string, ...string[]];
        const suppressed = await usePreStoreFilter(
          memory,
          (fs) => fs.filter((f) => f !== bad),
          async (sup) => {
            await expect(memory.embedder.embed(bad, "add")).rejects.toThrow(
              "pre_store_filter suppressed a fact",
            );
            await expect(memory.embedder.embed(bad, "search")).resolves.toHaveLength(4);
            await expect(memory.embedder.embedBatch(texts, "add")).rejects.toThrow();
            await expect(memory.embedder.embedBatch(good, "add")).resolves.toHaveLength(
              good.length,
            );
            return sup;
          },
        );
        expect(suppressed, "asked once per text per scope").toEqual([bad]);
        // Outside the scope nothing is gated.
        await expect(memory.embedder.embed(bad, "add")).resolves.toHaveLength(4);
      }),
      { numRuns: 20 },
    );
  });

  it("an embedder assigned later (mem0's reset) is gated too", async () => {
    const memory = stubMemory();
    memory.embedder = unitEmbedder();
    await usePreStoreFilter(
      memory,
      () => [],
      async () => {
        await expect(memory.embedder.embed("x", "add")).rejects.toThrow();
      },
    );
  });
});

type Real = {
  add(
    messages: string,
    options: Record<string, unknown>,
  ): Promise<{ results: { id: string | null; memory: string }[] }>;
  getAll(options: Record<string, unknown>): Promise<{ results: { memory: string }[] }>;
  embedder: Embedder;
  llm: { generateResponse(...args: unknown[]): Promise<string> };
};

const realConfig = {
  embedder: { provider: "openai", config: { apiKey: "unused", embeddingDims: 4 } },
  vectorStore: { provider: "memory", config: { dimension: 4, dbPath: ":memory:" } },
  llm: { provider: "openai", config: { apiKey: "unused" } },
  disableHistory: true,
};

/** The real mem0 Memory with telemetry and notices stubbed out, gated, with fake LLM and embedder. */
function realMemory(extracted: string[], seen: unknown[] = []): Real {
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
  const memory = new (buildFilteredMemoryClass(Quiet))(realConfig) as unknown as Real;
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

// Facts unlikely to collide with entity texts, so the checks below are about facts only.
const facts = fc
  .uniqueArray(fc.tuple(fc.integer({ min: 0, max: 999 }), fc.boolean()), {
    minLength: 1,
    maxLength: 4,
    selector: ([n]) => n,
  })
  .map((xs) => xs.map(([n, reject]): [string, boolean] => [`fact number ${n} about tea`, reject]));

// mem0's in-process stores need better-sqlite3's native addon, which Bun and Deno cannot load.
function sqliteLoads(): boolean {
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

describe.skipIf(!Memory || !sqliteLoads())("the gate inside the real mem0ai Memory", () => {
  it("the async-context scope reaches every embedder call mem0 makes", async () => {
    const seen: unknown[] = [];
    const memory = realMemory(["likes tea"], seen);
    await usePreStoreFilter(
      memory,
      (f) => f,
      async () => {
        await memory.add("hello", { userId: "u1", infer: false });
        await memory.add("I like tea", { userId: "u1" });
      },
    );
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s !== null)).toBe(true);
  });

  it("infer=true: a rejected fact gets no row; allowed facts are stored", async () => {
    await fc.assert(
      fc.asyncProperty(facts, async (items) => {
        const memory = realMemory(items.map(([f]) => f));
        const rejected = new Set(items.filter(([, r]) => r).map(([f]) => f));
        const allowed = items.filter(([, r]) => !r).map(([f]) => f);
        const suppressed = await usePreStoreFilter(
          memory,
          (fs) => fs.filter((f) => !rejected.has(f)),
          async (sup) => {
            await memory.add("we talked about tea", { userId: "u1" });
            return sup;
          },
        );
        const stored = (await memory.getAll({ filters: { user_id: "u1" } })).results.map(
          (r) => r.memory,
        );
        expect(stored.toSorted()).toEqual(allowed.toSorted());
        expect(suppressed.filter((s) => s.startsWith("fact number")).toSorted()).toEqual(
          [...rejected].toSorted(),
        );
      }),
      { numRuns: 5 },
    );
  });

  it("infer=false: a rejected message is listed with a null id and never stored", async () => {
    const memory = realMemory([]);
    const result = await usePreStoreFilter(
      memory,
      () => [],
      () => memory.add("SSN is 123-45-6789", { userId: "u1", infer: false }),
    );
    expect(result.results).toEqual([
      expect.objectContaining({ id: null, memory: "SSN is 123-45-6789" }),
    ]);
    expect((await memory.getAll({ filters: { user_id: "u1" } })).results).toEqual([]);
  });

  it("mem0-TS's fromConfig drops a subclass, which is why the provider uses new", () => {
    // Read, not run: constructing a plain Memory would start mem0's telemetry.
    const src = Function.prototype.toString.call(
      (Memory as unknown as { fromConfig: () => unknown }).fromConfig,
    );
    expect(src).not.toMatch(/new this\b/);
    expect(src).toMatch(/new _?Memory\(/);
  });
});
