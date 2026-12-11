// TS-only: Mem0Provider behaviour from spec 05 §3.9 not covered by a ported Python test: every
// swallow-and-neutral return, init and not-configured paths, how options become mem0-TS calls, the
// Milvus Strong-consistency patch and flush, and registration. Inputs are generated.
import { listProviders, MemoryConfigurationError, MemoryEntry } from "@shyftlabs/continuum-memory";
import { captureLogs, overrideSettings } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { MEM0_AVAILABLE, Mem0Provider } from "../../src/index.js";
import { fakeMemoryClass, makeProvider, mem0Config } from "./fakes.js";

const runs = { numRuns: 20 };
const id = fc.string({ minLength: 1, maxLength: 16 });
const failure = fc.string({ maxLength: 20 }).map((m) => new Error(m));
const optId = fc.option(id, { nil: undefined });
const NOT_INIT = "Mem0Provider not initialized. Check configuration and ensure memory is enabled.";

describe("neutral values on mem0 errors", () => {
  it("get returns null on error and when mem0 has no row", async () => {
    await fc.assert(
      fc.asyncProperty(failure, id, async (err, memoryId) => {
        const { provider, mem } = makeProvider();
        mem.get.mockRejectedValueOnce(err).mockResolvedValueOnce(null);
        expect(await provider.get(memoryId)).toBeNull();
        expect(await provider.get(memoryId)).toBeNull();
      }),
      runs,
    );
  });

  it("deleteAll and reset return false on error; delete is true whenever mem0 does not throw", async () => {
    await fc.assert(
      fc.asyncProperty(failure, fc.anything(), id, async (err, anything, memoryId) => {
        const { provider, mem } = makeProvider();
        mem.deleteAll.mockRejectedValue(err);
        mem.reset.mockRejectedValue(err);
        mem.delete.mockResolvedValue(anything);
        expect(await provider.deleteAll({ userId: "u" })).toBe(false);
        expect(await provider.reset()).toBe(false);
        expect(await provider.delete(memoryId)).toBe(true);
      }),
      runs,
    );
  });

  it("rows map to MemoryEntry, run_id back to conversationId", async () => {
    await fc.assert(
      fc.asyncProperty(id, id, id, async (memoryId, text, conv) => {
        const { provider, mem } = makeProvider();
        const row = { id: memoryId, memory: text, run_id: conv, createdAt: "2026-01-01T00:00:00Z" };
        mem.get.mockResolvedValue(row);
        mem.getAll.mockResolvedValue({ results: [row] });
        const entry = await provider.get(memoryId);
        expect(entry).toBeInstanceOf(MemoryEntry);
        expect(entry?.conversationId).toBe(conv);
        expect((await provider.getAll({ userId: "u" }))[0]?.memory).toBe(text);
      }),
      runs,
    );
  });
});

describe("initialization", () => {
  it("declares the pre_store_filter gate", () => {
    expect(makeProvider().provider.supportsPreStoreFilter).toBe(true);
  });

  it("not configured: warns, stays uninitialized, and every call throws", async () => {
    const logged = captureLogs();
    const { cls, built } = fakeMemoryClass();
    const provider = new Mem0Provider(mem0Config({ qdrant_host: "" }), { memoryClass: cls });
    expect(built).toEqual([]);
    expect(provider.isInitialized).toBe(false);
    expect(logged.text().some((l) => l.startsWith("Memory not properly configured"))).toBe(true);
    await expect(provider.add("x", { userId: "u" })).rejects.toThrow(NOT_INIT);
    await expect(provider.search("x")).rejects.toThrow(MemoryConfigurationError);
  });

  it("disabled: builds nothing", () => {
    const { cls, built } = fakeMemoryClass();
    expect(
      new Mem0Provider(mem0Config({ enabled: false }), { memoryClass: cls }).isInitialized,
    ).toBe(false);
    expect(built).toEqual([]);
  });

  it("a failing mem0 constructor becomes MemoryConfigurationError('Failed to initialize mem0: …')", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 30 }), (msg) => {
        class Broken {
          constructor() {
            throw new Error(msg);
          }
          async createMemory(data: string) {
            return data;
          }
          async updateMemory(memoryId: string, data: string) {
            return memoryId + data;
          }
        }
        const err = (() => {
          try {
            new Mem0Provider(mem0Config(), { memoryClass: Broken as never });
          } catch (e) {
            return e;
          }
        })();
        expect(err).toBeInstanceOf(MemoryConfigurationError);
        expect((err as Error).message).toBe(`Failed to initialize mem0: ${msg}`);
        expect((err as MemoryConfigurationError).context).toEqual({ config_key: "mem0" });
      }),
      runs,
    );
  });

  it("an embedder mem0-TS lacks fails at init", () => {
    const { cls } = fakeMemoryClass();
    expect(
      () => new Mem0Provider(mem0Config({ embedder_provider: "cohere" }), { memoryClass: cls }),
    ).toThrow(
      "Failed to initialize mem0: Unsupported embedder provider in the TypeScript mem0 provider: cohere",
    );
  });

  it("builds mem0 from the camelCase config and closes", async () => {
    const { provider, mem } = makeProvider();
    expect(mem.config).toMatchObject({ vectorStore: { provider: "qdrant" }, version: "v1.1" });
    await provider.close();
    expect(provider.isInitialized).toBe(false);
    await expect(provider.get("x")).rejects.toThrow(NOT_INIT);
  });

  it("the init log line masks the embedder key", () => {
    overrideSettings({ logPromptContent: false });
    fc.assert(
      fc.property(fc.stringMatching(/^[A-Za-z0-9]{8,24}$/), (s) => {
        const key = `sk-svcacct-ZZQX-FAKE-KEY-${s}`;
        const logged = captureLogs();
        makeProvider({ embedder_api_key: key });
        const lines = logged.text();
        expect(lines.some((l) => l.includes("Initializing mem0 with config"))).toBe(true);
        expect(lines.filter((l) => l.includes(key))).toEqual([]);
      }),
      { numRuns: 5 },
    );
  });

  it.runIf(MEM0_AVAILABLE)("importing the package registers the mem0 provider", () => {
    expect(listProviders()).toContain("mem0");
  });
});

describe("options become mem0-TS calls", () => {
  const meta = fc.dictionary(fc.string({ maxLength: 5 }), fc.string(), { maxKeys: 3 });

  it("add: ids camelCase, metadata only when non-empty, infer only when false, prompt when set", async () => {
    await fc.assert(
      fc.asyncProperty(
        optId,
        optId,
        optId,
        meta,
        fc.boolean(),
        fc.option(id, { nil: undefined }),
        async (u, a, c, m, infer, prompt) => {
          const { provider, mem } = makeProvider();
          await provider.add("msg", {
            userId: u,
            agentId: a,
            conversationId: c,
            metadata: m,
            infer,
            customPrompt: prompt,
          });
          const expected: Record<string, unknown> = {};
          if (u) expected.userId = u;
          if (a) expected.agentId = a;
          if (c) expected.runId = c;
          if (Object.keys(m).length > 0) expected.metadata = m;
          if (!infer) expected.infer = false;
          if (prompt) expected.prompt = prompt;
          expect(mem.add).toHaveBeenCalledWith("msg", expected);
        },
      ),
      runs,
    );
  });

  it("search: topK is the limit (default 5), threshold 0, scope ids win over caller filters", async () => {
    await fc.assert(
      fc.asyncProperty(
        id,
        fc.option(fc.integer({ min: 1, max: 50 }), { nil: undefined }),
        meta,
        async (u, limit, filters) => {
          const { provider, mem } = makeProvider();
          await provider.search("q", {
            userId: u,
            limit,
            filters: { ...filters, user_id: "spoofed" },
          });
          expect(mem.search).toHaveBeenCalledWith("q", {
            topK: limit ?? 5,
            filters: { ...filters, user_id: u },
            threshold: 0,
          });
        },
      ),
      runs,
    );
  });

  it("getAll: topK only when the limit is truthy; deleteAll: camelCase ids", async () => {
    await fc.assert(
      fc.asyncProperty(id, fc.constantFrom(0, null, undefined, 3, 20), async (u, limit) => {
        const { provider, mem } = makeProvider();
        await provider.getAll({ userId: u, limit });
        await provider.deleteAll({ userId: u, conversationId: "c" });
        expect(mem.getAll).toHaveBeenCalledWith({
          filters: { user_id: u },
          ...(limit ? { topK: limit } : {}),
        });
        expect(mem.deleteAll).toHaveBeenCalledWith({ userId: u, runId: "c" });
      }),
      runs,
    );
  });

  it("update: text, metadata when not null (even {}), prompt when set", async () => {
    await fc.assert(
      fc.asyncProperty(
        id,
        id,
        fc.option(meta, { nil: null }),
        fc.option(id, { nil: undefined }),
        async (memoryId, text, m, prompt) => {
          const { provider, mem } = makeProvider();
          await provider.update(memoryId, text, { metadata: m, customPrompt: prompt });
          expect(mem.update).toHaveBeenCalledWith(memoryId, {
            text,
            ...(m !== null ? { metadata: m } : {}),
            ...(prompt ? { prompt } : {}),
          });
        },
      ),
      runs,
    );
  });
});

describe("Milvus", () => {
  function milvusProvider() {
    const { provider, mem } = makeProvider({
      vector_store_provider: "milvus",
      milvus_host: "localhost",
    });
    return { provider, mem };
  }

  it("list() is patched to query with Strong consistency; deleteAll flushes first", async () => {
    const client = {
      query: vi.fn(async () => ({ data: [{ id: 7, metadata: { data: "x" } }, { id: "8" }] })),
      flush: vi.fn(async () => undefined),
    };
    const vectorStore = {
      client,
      collectionName: "coll",
      createFilter: () => 'user_id == "u"',
      list: null as unknown,
    };
    const { cls } = fakeMemoryClass();
    class WithStore extends (cls as new (c: Record<string, unknown>) => object) {
      vectorStore = vectorStore;
    }
    const provider = new Mem0Provider(
      mem0Config({ vector_store_provider: "milvus", milvus_host: "localhost" }),
      {
        memoryClass: WithStore as never,
      },
    );
    const list = vectorStore.list as (f?: Record<string, unknown>, k?: number) => Promise<unknown>;
    expect(await list({ user_id: "u" }, 3)).toEqual([
      [
        { id: "7", payload: { data: "x" } },
        { id: "8", payload: {} },
      ],
      2,
    ]);
    expect(client.query).toHaveBeenCalledWith({
      collection_name: "coll",
      filter: 'user_id == "u"',
      limit: 3,
      output_fields: ["id", "metadata"],
      consistency_level: "Strong",
    });
    expect(await provider.deleteAll({ userId: "u" })).toBe(true);
    expect(client.flush).toHaveBeenCalledWith({ collection_names: ["coll"] });
  });

  it("a failing flush is swallowed and deleteAll still runs", async () => {
    const { provider, mem } = milvusProvider();
    mem.vectorStore = {
      client: { flush: vi.fn(async () => Promise.reject(new Error("down"))) },
      collectionName: "c",
    };
    expect(await provider.deleteAll({ userId: "u" })).toBe(true);
    expect(mem.deleteAll).toHaveBeenCalledOnce();
  });
});
