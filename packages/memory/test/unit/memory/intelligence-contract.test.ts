// Ported from tests/unit/memory/test_intelligence_contract.py @ continuum 2.1.0 (fa2f7de)
// IntelligentMemoryClient is a drop-in MemoryClient, so the policy arguments must reach the base
// call. TestSignatureCompatibility is py-only (inspect.signature): the TS compiler checks that the
// overrides take MemoryClient's option types (parity-exceptions.yaml).
import type { PolicyStore } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { MemoryClient, MemorySearchResult } from "../../../src/index.js";
import { anId, runs } from "../client-helpers.js";
import { intelClient, recordWrites } from "./intelligence-helpers.js";

const labels = fc.uniqueArray(fc.string({ minLength: 1, maxLength: 8 }), { maxLength: 4 });

describe("TestPolicyArgumentsAreForwarded", () => {
  it("test_add_forwards_policy_arguments", async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), anId, anId, labels, async (infer, userId, subject, ls) => {
        const writes = recordWrites();
        const client = intelClient({
          enable_scoring: false,
          enable_entity_memory: false,
          enable_user_profiles: false,
        });
        const policyStore = {} as PolicyStore; // a sentinel, as Python's object()
        const dataLabels = new Set(ls);
        await client.add("hello", { userId, infer, policyStore, subject, dataLabels });

        const options = writes[0]?.options ?? {};
        expect(options.infer).toBe(infer);
        expect(options.policyStore).toBe(policyStore);
        expect(options.subject).toBe(subject);
        expect(options.dataLabels).toBe(dataLabels);
      }),
      runs,
    );
  });

  it("test_search_forwards_policy_arguments", async () => {
    await fc.assert(
      fc.asyncProperty(anId, anId, fc.string(), async (userId, subject, query) => {
        const search = vi
          .spyOn(MemoryClient.prototype, "search")
          .mockImplementation(
            async (q) => new MemorySearchResult({ results: [], query: q, limit: 10 }),
          );
        try {
          const client = intelClient({ enable_scoring: false, enable_decay: false });
          const policyStore = {} as PolicyStore;
          await client.search(query, { userId, policyStore, subject });

          const options = search.mock.calls[0]?.[1] ?? {};
          expect(options.policyStore).toBe(policyStore);
          expect(options.subject).toBe(subject);
        } finally {
          search.mockRestore();
        }
      }),
      runs,
    );
  });
});
