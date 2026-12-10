// Ported from tests/unit/memory/test_pre_store_filter_plumbing.py @ continuum 2.1.0 (fa2f7de)
// The MemoryClient half (05-WP3): the client forwards the filter to a provider that opts in and
// never hands it to one that does not. TS has no signature introspection, so a provider opts in by
// declaring `supportsPreStoreFilter` (spec 05 §4.8). The Mem0Provider and SessionClient halves port
// with 05-WP4 and 05-WP7.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { clientWarnings, makeClient, mockProvider, optionsOf, runs } from "../client-helpers.js";
import { userId } from "./policy-helpers.js";

// Generated filters: drop facts containing a generated needle.
const filter = fc
  .string({ minLength: 1, maxLength: 6 })
  .map((needle) => (facts: string[]) => facts.filter((f) => !f.includes(needle)));

describe("TestTheClientPassesItThrough", () => {
  it("test_add_forwards_the_filter_to_the_provider", async () => {
    await fc.assert(
      fc.asyncProperty(filter, userId, async (f, u) => {
        const provider = mockProvider({ supportsPreStoreFilter: true });
        await makeClient("user", provider).add("remember this", { userId: u, preStoreFilter: f });
        expect(optionsOf(provider.add).preStoreFilter).toBe(f);
      }),
      runs,
    );
  });
});

describe("TestProvidersThatDoNotSupportTheGate", () => {
  it("test_a_provider_without_the_parameter_still_writes", async () => {
    await fc.assert(
      fc.asyncProperty(filter, fc.constantFrom(undefined, false), async (f, flag) => {
        const provider = mockProvider({ supportsPreStoreFilter: flag });
        await makeClient("user", provider).add("x", { userId: "u1", preStoreFilter: f });
        expect(provider.add).toHaveBeenCalledOnce();
        expect("preStoreFilter" in optionsOf(provider.add)).toBe(false);
      }),
      runs,
    );
  });

  it("test_the_degradation_is_announced_once", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 6 }), async (writes) => {
        const warnings = clientWarnings();
        const client = makeClient("user", mockProvider());
        for (let i = 0; i < writes; i++) {
          await client.add(`fact ${i}`, { userId: "u1", preStoreFilter: (f) => f });
        }
        expect(warnings().filter((w) => w.includes("pre_store_filter"))).toHaveLength(1);
      }),
      { numRuns: 5 },
    );
  });
});
