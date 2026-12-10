// Ported from tests/unit/test_shared_user_id_collision.py @ continuum 2.1.0 (fa2f7de)
// The memory classes (05-WP3); the session-key and playground classes are in
// packages/session/test/unit/shared-user-id-collision.test.ts. Ids and texts are generated.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MemoryEntry, MemorySearchResult } from "../../src/index.js";
import { anId, makeClient, mockProvider, optionsOf, runs, text } from "./client-helpers.js";

describe("TestMemoryBucketCollision", () => {
  it("test_person_A_and_B_write_to_identical_provider_kwargs", async () => {
    await fc.assert(
      fc.asyncProperty(anId, text, text, async (shared, a, b) => {
        const provider = mockProvider(); // same provider = same store
        await makeClient("user", provider).add(a, { userId: shared });
        await makeClient("user", provider).add(b, { userId: shared });
        // The provider cannot tell the two callers apart.
        expect(optionsOf(provider.add, 0).userId).toBe(shared);
        expect(optionsOf(provider.add, 1).userId).toBe(shared);
      }),
      runs,
    );
  });

  it("test_person_B_search_returns_person_A_memories", async () => {
    await fc.assert(
      fc.asyncProperty(anId, text, async (shared, memory) => {
        const provider = mockProvider({
          searchResult: new MemorySearchResult({
            results: [new MemoryEntry({ id: "m-1", memory, score: 0.95 })],
            query: "pets",
            limit: 5,
            totalResults: 1,
          }),
        });
        const result = await makeClient("user", provider).search("pets", { userId: shared });
        expect(result.totalResults).toBe(1);
        expect(result.results[0]?.memory).toBe(memory);
        expect(optionsOf(provider.search).userId).toBe(shared);
      }),
      runs,
    );
  });

  it("test_person_B_delete_all_wipes_person_A_memories_too", async () => {
    await fc.assert(
      fc.asyncProperty(anId, async (shared) => {
        const provider = mockProvider();
        await makeClient("user", provider).deleteAll({ userId: shared });
        expect(provider.deleteAll).toHaveBeenCalledOnce();
        expect(optionsOf(provider.deleteAll).userId).toBe(shared);
      }),
      runs,
    );
  });
});

describe("TestConversationIdAsPartialFix", () => {
  it("test_user_mode_ignores_conversation_id_for_memory_scope", async () => {
    await fc.assert(
      fc.asyncProperty(anId, anId, anId, async (user, convA, convB) => {
        const provider = mockProvider();
        const client = makeClient("user", provider);
        await client.add("I like dogs", { userId: user, conversationId: convA });
        await client.add("I like cats", { userId: user, conversationId: convB });
        // User isolation drops conversationId: both land in the same bucket.
        const expected = { userId: user, metadata: null, customPrompt: null, infer: true };
        expect(optionsOf(provider.add, 0)).toEqual(expected);
        expect(optionsOf(provider.add, 1)).toEqual(expected);
      }),
      runs,
    );
  });

  it("test_conversation_mode_separates_memory_buckets", async () => {
    await fc.assert(
      fc.asyncProperty(anId, anId, async (convA, convB) => {
        fc.pre(convA !== convB);
        const provider = mockProvider();
        const client = makeClient("conversation", provider);
        await client.add("I like dogs", { conversationId: convA });
        await client.add("I like cats", { conversationId: convB });
        expect(optionsOf(provider.add, 0).conversationId).toBe(convA);
        expect(optionsOf(provider.add, 1).conversationId).toBe(convB);
      }),
      runs,
    );
  });
});
