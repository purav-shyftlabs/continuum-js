// Ported from tests/unit/test_memory_refactored.py @ continuum 2.1.0 (fa2f7de)
// Scope, registry and type sections (05-WP2). MemoryConfig and MemoryClient sections land with 05-WP3.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  BaseMemoryProvider,
  createProvider,
  getProviderClass,
  isMem0Available,
  listProviders,
  MemoryAddResult,
  MemoryConfig,
  MemoryEntry,
  MemoryFilter,
  MemoryMetadata,
  MemoryScope,
  MemorySearchResult,
  registerProvider,
} from "../../src/index.js";

const id = fc.string({ minLength: 1, maxLength: 40 });
const key = fc.string({ minLength: 1, maxLength: 10 }).filter((k) => k !== "__proto__");
const json = fc.dictionary(key, fc.oneof(fc.string(), fc.integer(), fc.boolean()), {
  maxKeys: 4,
});
const score = fc.double({ min: 0, max: 1, noNaN: true });

class MockProvider extends BaseMemoryProvider {
  #initialized = true;
  constructor(readonly config: object | null = null) {
    super();
  }
  get providerName(): string {
    return "mock";
  }
  get isInitialized(): boolean {
    return this.#initialized;
  }
  async add(): Promise<MemoryAddResult> {
    return new MemoryAddResult({ message: "Added", results: [{ id: "test-1" }] });
  }
  async search(query: string, options: { limit?: number } = {}): Promise<MemorySearchResult> {
    return new MemorySearchResult({
      results: [new MemoryEntry({ id: "test-1", memory: "Test memory", score: 0.9 })],
      query,
      limit: options.limit ?? 5,
      totalResults: 1,
    });
  }
  async get(memoryId: string): Promise<MemoryEntry> {
    return new MemoryEntry({ id: memoryId, memory: "Test memory" });
  }
  async getAll(): Promise<MemoryEntry[]> {
    return [new MemoryEntry({ id: "test-1", memory: "Test memory" })];
  }
  async delete(): Promise<boolean> {
    return true;
  }
  async deleteAll(): Promise<boolean> {
    return true;
  }
  async update(memoryId: string, data: string): Promise<MemoryEntry> {
    return new MemoryEntry({ id: memoryId, memory: data });
  }
  async history(): Promise<Record<string, unknown>[]> {
    return [{ version: 1, memory: "Test memory" }];
  }
  async reset(): Promise<boolean> {
    return true;
  }
  async close(): Promise<void> {
    this.#initialized = false;
  }
}

describe("TestMemoryScope", () => {
  it("test_shared_scope", () => {
    const scope = MemoryScope.shared();
    expect(scope.agentId).toBe("shared");
    expect(scope.userId).toBeNull();
    expect(scope.conversationId).toBeNull();
    expect(scope.toIdentifiers()).toEqual({ agent_id: "shared" });
  });

  it("test_user_scope", () => {
    fc.assert(
      fc.property(id, (u) => {
        const scope = MemoryScope.user(u);
        expect([scope.userId, scope.agentId, scope.conversationId]).toEqual([u, null, null]);
        expect(scope.toIdentifiers()).toEqual({ user_id: u });
      }),
    );
  });

  it("test_agent_scope", () => {
    fc.assert(
      fc.property(id, (a) => {
        const scope = MemoryScope.agent(a);
        expect([scope.userId, scope.agentId, scope.conversationId]).toEqual([null, a, null]);
        expect(scope.toIdentifiers()).toEqual({ agent_id: a });
      }),
    );
  });

  it("test_conversation_scope", () => {
    fc.assert(
      fc.property(id, (c) => {
        const scope = MemoryScope.conversation(c);
        expect([scope.userId, scope.agentId, scope.conversationId]).toEqual([null, null, c]);
        expect(scope.toIdentifiers()).toEqual({ conversation_id: c });
      }),
    );
  });

  it("test_from_isolation_mode_shared", () => {
    fc.assert(
      fc.property(fc.option(id), fc.option(id), (u, c) => {
        // Shared short-circuits: identifiers passed in never reach the scope.
        const scope = MemoryScope.fromIsolationMode("shared", { userId: u, conversationId: c });
        expect(scope.agentId).toBe("shared");
        expect(scope.toIdentifiers()).toEqual({ agent_id: "shared" });
      }),
    );
  });

  it("test_from_isolation_mode_user", () => {
    fc.assert(
      fc.property(id, fc.option(id), fc.option(id), (u, a, c) => {
        const scope = MemoryScope.fromIsolationMode("user", {
          userId: u,
          agentId: a,
          conversationId: c,
        });
        expect(scope.userId).toBe(u);
        // Other identifiers are not set in the scope
        expect(scope.agentId).toBeNull();
        expect(scope.conversationId).toBeNull();
      }),
    );
  });

  it("test_from_isolation_mode_missing_identifier", () => {
    const missing = fc.constantFrom(null, undefined, "");
    fc.assert(
      fc.property(missing, (v) => {
        expect(() => MemoryScope.fromIsolationMode("user", { userId: v })).toThrow(
          /user_id.*required/,
        );
        expect(() => MemoryScope.fromIsolationMode("agent", { agentId: v })).toThrow(
          /agent_id.*required/,
        );
        expect(() => MemoryScope.fromIsolationMode("conversation", { conversationId: v })).toThrow(
          /conversation_id.*required/,
        );
      }),
    );
  });

  it("test_from_identifiers", () => {
    fc.assert(
      fc.property(id, id, id, (u, a, c) => {
        const scope = MemoryScope.fromIdentifiers({ userId: u, agentId: a, conversationId: c });
        expect([scope.userId, scope.agentId, scope.conversationId]).toEqual([u, a, c]);
        expect(scope.toIdentifiers()).toEqual({ user_id: u, agent_id: a, conversation_id: c });
      }),
    );
  });

  it("test_to_metadata", () => {
    fc.assert(
      fc.property(id, id, (u, a) => {
        const scope = new MemoryScope({ userId: u, agentId: a });
        expect(scope.toMetadata()).toEqual({ _user_id: u, _agent_id: a });
      }),
    );
  });

  it("test_validate_for_mode", () => {
    fc.assert(
      fc.property(id, (u) => {
        const scope = new MemoryScope({ userId: u });
        expect(scope.validateForMode("user")).toEqual([true, null]);
        const [ok, error] = scope.validateForMode("agent");
        expect(ok).toBe(false);
        expect(error).toContain("agent_id");
        expect(error).toContain("required");
      }),
    );
  });

  it("test_is_empty", () => {
    expect(new MemoryScope().isEmpty()).toBe(true);
    fc.assert(
      fc.property(id, (u) => {
        expect(new MemoryScope({ userId: u }).isEmpty()).toBe(false);
      }),
    );
  });

  it("test_repr", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[\w-]{1,20}$/), (u) => {
        expect(new MemoryScope({ userId: u }).repr()).toContain(`user_id='${u}'`);
      }),
    );
    expect(new MemoryScope().repr()).toContain("empty");
  });
});

describe("TestProviderRegistry", () => {
  it("test_list_providers", () => {
    const providers = listProviders();
    expect(Array.isArray(providers)).toBe(true);
    if (isMem0Available()) expect(providers).toContain("mem0");
  });

  it("test_is_mem0_available", () => {
    expect(typeof isMem0Available()).toBe("boolean");
  });

  it("test_register_provider", () => {
    fc.assert(
      fc.property(key, (name) => {
        registerProvider(name, MockProvider);
        expect(listProviders()).toContain(name);
      }),
    );
  });

  it("test_get_provider_class", () => {
    registerProvider("mock", MockProvider);
    expect(getProviderClass("mock")).toBe(MockProvider);
  });

  it("test_get_provider_class_not_found", () => {
    fc.assert(
      fc.property(key, (name) => {
        fc.pre(!listProviders().includes(name));
        expect(() => getProviderClass(name)).toThrow(`Unknown memory provider: ${name}`);
      }),
    );
  });

  it("test_create_provider", () => {
    registerProvider("mock", MockProvider);
    const config = new MemoryConfig({ enabled: true });
    const provider = createProvider("mock", config);
    expect(provider).toBeInstanceOf(MockProvider);
    expect(provider.providerName).toBe("mock");
    expect((provider as MockProvider).config).toBe(config);
  });
});

describe("TestMemoryTypes", () => {
  it("test_memory_entry_from_mem0_result", () => {
    fc.assert(
      fc.property(id, fc.string(), id, id, json, score, (i, memory, hash, u, metadata, s) => {
        const entry = MemoryEntry.fromMem0Result({
          id: i,
          memory,
          hash,
          user_id: u,
          metadata,
          score: s,
        });
        expect(entry.id).toBe(i);
        expect(entry.memory).toBe(memory);
        expect(entry.hash).toBe(hash);
        expect(entry.userId).toBe(u);
        expect(entry.metadata).toEqual(metadata);
        expect(entry.score).toBe(s);
      }),
    );
  });

  it("test_memory_entry_with_none_metadata", () => {
    const notADict = fc.oneof(
      fc.constant(null),
      fc.string(),
      fc.integer(),
      fc.array(fc.string()),
      fc.constant(undefined),
    );
    fc.assert(
      fc.property(id, notADict, (i, metadata) => {
        expect(MemoryEntry.fromMem0Result({ id: i, memory: "Test", metadata }).metadata).toEqual(
          {},
        );
      }),
    );
  });

  it("test_memory_search_result_from_mem0", () => {
    const row = fc.record({ id, memory: fc.string(), score });
    fc.assert(
      fc.property(fc.array(row, { maxLength: 8 }), fc.string(), fc.nat(50), (rows, q, limit) => {
        const result = MemorySearchResult.fromMem0Response({ results: rows }, q, limit);
        expect(result.totalResults).toBe(rows.length);
        expect(result.query).toBe(q);
        expect(result.limit).toBe(limit);
        expect(result.results.map((e) => e.id)).toEqual(rows.map((r) => r.id));
      }),
    );
  });

  it("test_memory_search_result_get_top_k", () => {
    const scores = fc.array(fc.option(score, { nil: null }), { maxLength: 12 });
    fc.assert(
      fc.property(scores, fc.nat(14), (ss, k) => {
        const results = ss.map((s, i) => new MemoryEntry({ id: String(i), memory: "m", score: s }));
        const result = new MemorySearchResult({ results, query: "test", limit: 10 });
        const top = result.getTopK(k);
        expect(top).toHaveLength(Math.min(k, ss.length));
        const value = (e: MemoryEntry): number => e.score ?? 0;
        for (let j = 1; j < top.length; j++) {
          const [a, b] = [top[j - 1] as MemoryEntry, top[j] as MemoryEntry];
          expect(value(a)).toBeGreaterThanOrEqual(value(b));
          // Stable like Python's sort: equal scores keep their original order.
          if (value(a) === value(b)) expect(Number(a.id)).toBeLessThan(Number(b.id));
        }
      }),
    );
  });

  it("test_memory_add_result_from_string", () => {
    fc.assert(
      fc.property(fc.string(), (m) => {
        expect(MemoryAddResult.fromMem0Response(m).message).toBe(m);
      }),
    );
  });

  it("test_memory_add_result_from_dict", () => {
    fc.assert(
      fc.property(
        fc.option(fc.string(), { nil: undefined }),
        fc.array(json, { maxLength: 4 }),
        (message, results) => {
          const r = MemoryAddResult.fromMem0Response({ message, results, relations: [] });
          expect(r.message).toBe(message ?? "Memory added successfully");
          expect(r.results).toHaveLength(results.length);
          expect(r.suppressed).toEqual([]);
        },
      ),
    );
  });

  it("test_memory_metadata_to_dict", () => {
    const custom = fc.dictionary(
      key.filter((k) => !["category", "tags", "source"].includes(k)),
      fc.string(),
      { maxKeys: 3 },
    );
    fc.assert(
      fc.property(id, fc.array(id, { minLength: 1 }), id, custom, (category, tags, source, c) => {
        const result = new MemoryMetadata({ category, tags, source, custom: c }).toDict();
        expect(result.category).toBe(category);
        expect(result.tags).toEqual(tags);
        expect(result.source).toBe(source);
        for (const [k, v] of Object.entries(c)) expect(result[k]).toBe(v); // Custom merged
      }),
    );
  });

  it("test_memory_filter_to_mem0_filter", () => {
    const custom = fc.dictionary(
      key.filter((k) => !["user_id", "category", "tags"].includes(k)),
      fc.string(),
      { maxKeys: 3 },
    );
    fc.assert(
      fc.property(id, id, fc.array(id, { minLength: 1 }), custom, (u, category, tags, metadata) => {
        const result = new MemoryFilter({ userId: u, category, tags, metadata }).toMem0Filter();
        expect(result.user_id).toBe(u);
        expect(result.category).toBe(category);
        expect(result.tags).toEqual(tags);
        for (const [k, v] of Object.entries(metadata)) expect(result[k]).toBe(v);
      }),
    );
  });
});
