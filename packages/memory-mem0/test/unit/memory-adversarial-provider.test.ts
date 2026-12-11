// Ported from tests/unit/test_memory_adversarial.py @ continuum 2.1.0 (fa2f7de)
// The Mem0Provider sections: conversation_id → run_id mapping and graceful degradation (every
// operation swallows mem0 errors except update). The client sections are in @shyftlabs/continuum-memory.
// Identifiers and errors are generated.
import { MemoryUpdateError } from "@shyftlabs/continuum-memory";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { makeProvider } from "./fakes.js";

const runs = { numRuns: 20 };
const id = fc.string({ minLength: 1, maxLength: 16 });
const failure = fc
  .tuple(fc.constantFrom(Error, TypeError, RangeError), fc.string({ maxLength: 20 }))
  .map(([E, m]) => new E(m));

describe("TestConversationIdMapping", () => {
  it("test_conversation_id_becomes_run_id", () => {
    fc.assert(
      fc.property(id, (conv) => {
        const result = makeProvider().provider._buildIdentifiers({ conversationId: conv });
        expect(result.run_id).toBe(conv);
        expect("conversation_id" in result).toBe(false);
      }),
      runs,
    );
  });

  it("test_user_id_and_run_id_together", () => {
    fc.assert(
      fc.property(id, id, (user, conv) => {
        const { provider } = makeProvider();
        expect(provider._buildIdentifiers({ userId: user, conversationId: conv })).toEqual({
          user_id: user,
          run_id: conv,
        });
      }),
      runs,
    );
  });

  it("test_none_conversation_id_not_added", () => {
    fc.assert(
      fc.property(id, fc.constantFrom(null, undefined, ""), (user, conv) => {
        const result = makeProvider().provider._buildIdentifiers({
          userId: user,
          conversationId: conv,
        });
        expect("run_id" in result).toBe(false);
      }),
      runs,
    );
  });
});

describe("TestProviderGracefulDegradation", () => {
  it("test_add_swallows_connection_error", async () => {
    await fc.assert(
      fc.asyncProperty(failure, id, async (err, user) => {
        const { provider, mem } = makeProvider();
        mem.add.mockRejectedValue(err);
        const result = await provider.add("fact", { userId: user });
        expect(result.message).toBe("Memory operation failed");
        expect(result.results).toEqual([]);
      }),
      runs,
    );
  });

  it("test_search_swallows_connection_error", async () => {
    await fc.assert(
      fc.asyncProperty(failure, id, async (err, user) => {
        const { provider, mem } = makeProvider();
        mem.search.mockRejectedValue(err);
        const result = await provider.search("query", { userId: user });
        expect(result.totalResults).toBe(0);
        expect(result.results).toEqual([]);
      }),
      runs,
    );
  });

  it("test_delete_returns_false_on_error", async () => {
    await fc.assert(
      fc.asyncProperty(failure, id, async (err, memoryId) => {
        const { provider, mem } = makeProvider();
        mem.delete.mockRejectedValue(err);
        expect(await provider.delete(memoryId)).toBe(false);
      }),
      runs,
    );
  });

  it("test_get_all_returns_empty_on_error", async () => {
    await fc.assert(
      fc.asyncProperty(failure, id, async (err, user) => {
        const { provider, mem } = makeProvider();
        mem.getAll.mockRejectedValue(err);
        expect(await provider.getAll({ userId: user })).toEqual([]);
      }),
      runs,
    );
  });

  it("test_history_returns_empty_on_error", async () => {
    await fc.assert(
      fc.asyncProperty(failure, id, async (err, memoryId) => {
        const { provider, mem } = makeProvider();
        mem.history.mockRejectedValue(err);
        expect(await provider.history(memoryId)).toEqual([]);
      }),
      runs,
    );
  });

  it("test_update_raises_memory_update_error", async () => {
    // update() is the ONLY method that propagates errors: asymmetry by design.
    await fc.assert(
      fc.asyncProperty(failure, id, async (err, memoryId) => {
        const { provider, mem } = makeProvider();
        mem.update.mockRejectedValue(err);
        await expect(provider.update(memoryId, "new data")).rejects.toThrow(MemoryUpdateError);
        await expect(provider.update(memoryId, "new data")).rejects.toThrow(
          `Failed to update memory: ${err.message}`,
        );
      }),
      runs,
    );
  });

  it("test_update_raises_when_mem0_returns_none", async () => {
    await fc.assert(
      fc.asyncProperty(id, fc.constantFrom(null, undefined), async (memoryId, none) => {
        const { provider, mem } = makeProvider();
        mem.update.mockResolvedValue(none);
        const err = await provider.update(memoryId, "new data").catch((e: unknown) => e);
        expect(err).toBeInstanceOf(MemoryUpdateError);
        expect((err as Error).message).toBe("mem0.update() returned None");
      }),
      runs,
    );
  });
});
