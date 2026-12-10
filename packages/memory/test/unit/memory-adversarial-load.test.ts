// Ported from tests/unit/test_memory_adversarial.py @ continuum 2.1.0 (fa2f7de)
// MemoryClient concurrency and identifier-misuse sections (05-WP3); the other client sections are in
// memory-adversarial-client.test.ts. Inputs are generated.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  MemoryAddResult,
  MemoryConfig,
  MemoryEntry,
  MemoryIdentifierError,
  MemorySearchResult,
} from "../../src/index.js";
import {
  anId,
  firstArg,
  type Isolation,
  makeClient,
  mockProvider,
  optionsOf,
  runs,
  text,
} from "./client-helpers.js";

describe("TestConcurrentAccess", () => {
  const n = fc.integer({ min: 2, max: 20 });

  it("test_concurrent_adds_do_not_crash", async () => {
    await fc.assert(
      fc.asyncProperty(n, async (k) => {
        const client = makeClient();
        const results = await Promise.all(
          Array.from({ length: k }, (_, i) => client.add(`fact ${i}`, { userId: "u-1" })),
        );
        expect(results).toHaveLength(k);
        expect(results.every((r) => r != null)).toBe(true);
      }),
      runs,
    );
  });

  it("test_concurrent_searches_do_not_crash", async () => {
    await fc.assert(
      fc.asyncProperty(n, async (k) => {
        const client = makeClient();
        const results = await Promise.all(
          Array.from({ length: k }, (_, i) => client.search(`query ${i}`, { userId: "u-1" })),
        );
        expect(results.every((r) => r != null)).toBe(true);
      }),
      runs,
    );
  });

  it("test_concurrent_add_and_search_do_not_crash", async () => {
    await fc.assert(
      fc.asyncProperty(n, async (k) => {
        const client = makeClient();
        const results = await Promise.all([
          ...Array.from({ length: k }, (_, i) => client.add(`fact ${i}`, { userId: "u-1" })),
          ...Array.from({ length: k }, (_, i) => client.search(`query ${i}`, { userId: "u-1" })),
        ]);
        expect(results).toHaveLength(2 * k);
      }),
      runs,
    );
  });

  it("test_concurrent_different_users_do_not_mix", async () => {
    await fc.assert(
      fc.asyncProperty(fc.uniqueArray(anId, { minLength: 1, maxLength: 8 }), async (users) => {
        const provider = mockProvider();
        const client = makeClient("user", provider);
        await Promise.all(users.map((userId) => client.add("fact", { userId })));
        const seen = provider.add.mock.calls.map((c) => (c[1] as { userId: string }).userId);
        expect(seen.sort()).toEqual([...users].sort());
      }),
      runs,
    );
  });
});

describe("TestConcurrencyUnderLoad", () => {
  const n = fc.integer({ min: 1, max: 12 });

  it("test_parallel_add_search_delete_same_user", async () => {
    await fc.assert(
      fc.asyncProperty(n, async (k) => {
        const client = makeClient();
        const ops = Array.from({ length: k }, (_, i) => [
          client.add(`fact ${i}`, { userId: "u-load" }),
          client.search(`query ${i}`, { userId: "u-load" }),
          client.delete(`m-${i}`),
        ]).flat();
        const results = await Promise.all(ops);
        expect(results).toHaveLength(3 * k);
        expect(results.every((r) => r != null)).toBe(true);
      }),
      runs,
    );
  });

  it("test_add_search_delete_correct_call_counts", async () => {
    await fc.assert(
      fc.asyncProperty(n, n, n, async (a, s, d) => {
        const provider = mockProvider();
        const client = makeClient("user", provider);
        await Promise.all([
          ...Array.from({ length: a }, (_, i) => client.add(`f${i}`, { userId: "u-1" })),
          ...Array.from({ length: s }, (_, i) => client.search(`q${i}`, { userId: "u-1" })),
          ...Array.from({ length: d }, (_, i) => client.delete(`m-${i}`)),
        ]);
        expect(provider.add).toHaveBeenCalledTimes(a);
        expect(provider.search).toHaveBeenCalledTimes(s);
        expect(provider.delete).toHaveBeenCalledTimes(d);
      }),
      runs,
    );
  });

  it("test_concurrent_adds_all_reach_provider", async () => {
    await fc.assert(
      fc.asyncProperty(n, text, async (k, fact) => {
        const provider = mockProvider();
        const client = makeClient("user", provider);
        await Promise.all(Array.from({ length: k }, () => client.add(fact, { userId: "u-1" })));
        expect(provider.add).toHaveBeenCalledTimes(k); // dedup is the provider's job
      }),
      runs,
    );
  });

  it("test_search_after_concurrent_adds_returns_results", async () => {
    const client = makeClient();
    await Promise.all(
      Array.from({ length: 15 }, (_, i) => client.add(`item ${i}`, { userId: "u-1" })),
    );
    const result = await client.search("item", { userId: "u-1" });
    expect(result.totalResults).toBeGreaterThanOrEqual(0);
  });

  it("test_mixed_users_facts_stay_separated_under_load", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 6 }),
        fc.integer({ min: 1, max: 5 }),
        async (u, f) => {
          const provider = mockProvider();
          provider.add.mockImplementation(async () => new MemoryAddResult({ message: "Added" }));
          const client = makeClient("user", provider);
          await Promise.all(
            Array.from({ length: u * f }, (_, i) =>
              client.add(`fact ${i}`, { userId: `user-${i % u}` }),
            ),
          );
          const seen = provider.add.mock.calls.map((c) => (c[1] as { userId: string }).userId);
          for (let i = 0; i < u; i++) expect(seen.filter((x) => x === `user-${i}`)).toHaveLength(f);
        },
      ),
      runs,
    );
  });

  it("test_concurrent_updates_to_same_memory_all_reach_provider", async () => {
    await fc.assert(
      fc.asyncProperty(n, anId, async (k, id) => {
        const provider = mockProvider();
        const client = makeClient("user", provider);
        await Promise.all(Array.from({ length: k }, (_, i) => client.update(id, `version-${i}`)));
        expect(provider.update).toHaveBeenCalledTimes(k);
        expect(provider.update.mock.calls.every((c) => c[0] === id)).toBe(true);
      }),
      runs,
    );
  });

  it("test_update_error_mid_burst_does_not_cancel_others", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 10 }), fc.nat(), async (k, which) => {
        const failing = which % k;
        let calls = 0;
        const provider = mockProvider();
        provider.update.mockImplementation(async (id: string, data: string) => {
          if (calls++ === failing) throw new Error("transient store error");
          return new MemoryEntry({ id, memory: data });
        });
        const client = makeClient("user", provider);
        const results = await Promise.allSettled(
          Array.from({ length: k }, (_, i) => client.update("m-1", `v${i}`)),
        );
        expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(k - 1);
      }),
      runs,
    );
  });

  it("test_delete_then_concurrent_searches_return_empty_gracefully", async () => {
    const empty = new MemorySearchResult({ results: [], query: "", limit: 5, totalResults: 0 });
    const client = makeClient("user", mockProvider({ searchResult: empty }));
    await client.delete("m-1");
    const results = await Promise.all(
      Array.from({ length: 8 }, () => client.search("anything", { userId: "u-1" })),
    );
    expect(results.every((r) => r.totalResults === 0)).toBe(true);
  });
});

describe("TestIdentifierMisuse", () => {
  const raises: [string, Isolation, Record<string, unknown>, "add" | "search"][] = [
    [
      "test_conversation_id_passed_instead_of_user_id_in_user_mode",
      "user",
      { conversationId: "c" },
      "add",
    ],
    ["test_agent_id_passed_instead_of_user_id_in_user_mode", "user", { agentId: "bot-1" }, "add"],
    [
      "test_user_id_passed_instead_of_conversation_id_in_conversation_mode",
      "conversation",
      { userId: "alice" },
      "add",
    ],
    [
      "test_user_id_passed_instead_of_agent_id_in_agent_mode",
      "agent",
      { userId: "alice" },
      "search",
    ],
    ["test_empty_string_user_id_raises", "user", { userId: "" }, "add"],
    ["test_none_user_id_raises", "user", { userId: null }, "add"],
    ["test_empty_agent_id_raises", "agent", { agentId: "" }, "add"],
    ["test_empty_conversation_id_raises", "conversation", { conversationId: "" }, "add"],
  ];
  for (const [name, mode, ids, op] of raises) {
    it(name, async () => {
      const provider = mockProvider();
      await expect(makeClient(mode, provider)[op]("fact", ids)).rejects.toThrow(
        MemoryIdentifierError,
      );
      expect(provider.add).not.toHaveBeenCalled();
      expect(provider.search).not.toHaveBeenCalled();
    });
  }

  const passThrough: [string, fc.Arbitrary<string>][] = [
    [
      "test_sql_injection_in_user_id_passes_through",
      fc.constantFrom("' OR 1=1; DROP TABLE memories --", '"; --'),
    ],
    [
      "test_path_traversal_in_user_id_passes_through",
      fc.stringMatching(/^(\.\.\/){1,4}[a-z]{1,8}$/),
    ],
    ["test_newline_in_user_id_passes_through", fc.tuple(anId, anId).map(([a, b]) => `${a}\n${b}`)],
    [
      "test_very_long_user_id_passes_through",
      fc.integer({ min: 10_000, max: 100_000 }).map((k) => "u".repeat(k)),
    ],
    ["test_conv_id_value_as_user_id_silently_misroutes", anId.map((s) => `conv-${s}`)],
  ];
  for (const [name, payload] of passThrough) {
    it(name, async () => {
      await fc.assert(
        fc.asyncProperty(payload, async (userId) => {
          const provider = mockProvider();
          await makeClient("user", provider).add("fact", { userId });
          expect(optionsOf(provider.add).userId).toBe(userId);
        }),
        { numRuns: 10 },
      );
    });
  }

  it("test_alice_data_stored_then_searched_as_bob_returns_different_scope", async () => {
    await fc.assert(
      fc.asyncProperty(anId, anId, async (alice, bob) => {
        const provider = mockProvider();
        const client = makeClient("user", provider);
        await client.add("alice's secret", { userId: alice });
        await client.search("alice secret", { userId: bob });
        expect(optionsOf(provider.add, 0).userId).toBe(alice);
        expect(optionsOf(provider.search, 0).userId).toBe(bob);
      }),
      runs,
    );
  });

  const payloads: [string, unknown][] = [
    ["test_integer_messages_passes_through_to_provider", 99],
    ["test_none_messages_passes_through_to_provider", null],
    ["test_plain_dict_messages_passes_through_to_provider", { role: "user", content: "hi" }],
    ["test_list_of_mixed_types_passes_through", [{ role: "user" }, 42, null]],
  ];
  for (const [name, payload] of payloads) {
    it(name, async () => {
      const provider = mockProvider();
      await makeClient("user", provider).add(payload as string, { userId: "u-1" });
      expect(firstArg(provider.add)).toEqual(payload);
    });
  }

  it("test_pydantic_rejects_invalid_isolation_literal", () => {
    fc.assert(
      fc.property(fc.string(), (mode) => {
        fc.pre(!["shared", "user", "agent", "conversation"].includes(mode));
        expect(
          () => new MemoryConfig({ enabled: true, memory_isolation: mode as Isolation }),
        ).toThrow(expect.objectContaining({ name: "ValidationError" }));
      }),
      runs,
    );
  });
});
