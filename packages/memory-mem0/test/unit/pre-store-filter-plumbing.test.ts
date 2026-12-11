// Ported from tests/unit/memory/test_pre_store_filter_plumbing.py @ continuum 2.1.0 (fa2f7de)
// The Mem0Provider half: the provider puts the filter in scope around the call into mem0. The
// MemoryClient half is in @shyftlabs/continuum-memory (05-WP3), the SessionClient half ports with 05-WP7.
// Facts and filters are generated; the fake mem0 writes through the real gate.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { activePreStoreFilter, type PreStoreFilter } from "../../src/index.js";
import { makeProvider } from "./fakes.js";

const runs = { numRuns: 20 };
const userId = fc.string({ minLength: 1, maxLength: 12 }).filter((s) => s.trim().length > 0);

describe("TestTheProviderScopesTheFilter", () => {
  it("test_the_filter_is_active_while_mem0_runs", async () => {
    // Asserted from inside the call: a filter set after mem0 has written is no filter at all.
    await fc.assert(
      fc.asyncProperty(userId, async (u) => {
        const { provider, mem } = makeProvider();
        const seen: unknown[] = [];
        mem.add.mockImplementation(async () => {
          seen.push(activePreStoreFilter(mem)?.filter ?? null);
          return { results: [] };
        });
        const myFilter: PreStoreFilter = (facts) => facts;
        await provider.add("hello", { userId: u, preStoreFilter: myFilter });
        expect(seen, "the filter was not in scope").toEqual([myFilter]);
      }),
      runs,
    );
  });

  it("test_the_scope_is_released_afterwards", async () => {
    await fc.assert(
      fc.asyncProperty(userId, async (u) => {
        const { provider, mem } = makeProvider();
        await provider.add("hello", { userId: u, preStoreFilter: (f) => f });
        expect(activePreStoreFilter(mem)).toBeNull();
      }),
      runs,
    );
  });

  it("test_suppressed_texts_come_back_to_the_caller", async () => {
    // Otherwise the caller cannot tell a suppressed fact from a stored one.
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.tuple(fc.string({ minLength: 1 }), fc.boolean()), {
          selector: ([f]) => f,
        }),
        async (items) => {
          const { provider, mem } = makeProvider();
          const rejected = new Set(items.filter(([, r]) => r).map(([f]) => f));
          mem.add.mockImplementation(async () => {
            // mem0's infer=false path: one createMemory per fact, listed whatever it returned.
            const results = [];
            for (const [f] of items) {
              results.push({ id: await mem.createMemory(f, {}), memory: f, event: "ADD" });
            }
            return { results };
          });
          const result = await provider.add("x", {
            userId: "u1",
            preStoreFilter: (facts) => facts.filter((f) => !rejected.has(f)),
          });
          expect(result.suppressed).toEqual(items.filter(([, r]) => r).map(([f]) => f));
          expect(mem.written).toEqual(items.filter(([, r]) => !r).map(([f]) => f));
        },
      ),
      runs,
    );
  });

  it("test_no_filter_leaves_no_scope", async () => {
    await fc.assert(
      fc.asyncProperty(userId, async (u) => {
        const { provider, mem } = makeProvider();
        const seen: unknown[] = [];
        mem.add.mockImplementation(async () => {
          seen.push(activePreStoreFilter(mem));
          return { results: [] };
        });
        await provider.add("hello", { userId: u });
        expect(seen).toEqual([null]);
      }),
      runs,
    );
  });
});
