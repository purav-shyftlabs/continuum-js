// Ported from tests/unit/memory/test_pre_store_filter_plumbing.py @ continuum 2.1.0 (fa2f7de)
//
// The SessionClient half: the filter reaches the memory client, and on_stored matches what is in
// the store (a fact the gate suppressed is neither deleted nor reported). The provider and
// MemoryClient halves are in @shyftlabs/continuum-memory-mem0 and @shyftlabs/continuum-memory.
import { describe, expect, it, vi } from "vitest";
import { type FactFilter, SessionClient, SessionConfig } from "../../src/index.js";
import { fakeMemory, metadata, msg } from "./client-helpers.js";

// Python builds the client with __new__ and stubs `_resolve_memory_client` and `_call`.
function sessionClient(addResult: unknown) {
  const mem = fakeMemory(vi.fn(async () => addResult));
  mem.delete.mockResolvedValue(true);
  const sc = new SessionClient({
    sessionConfig: new SessionConfig({ enabled: true }),
    memoryClient: mem,
    autoInitialize: false,
  });
  sc._call = vi.fn(async () => metadata("s1", "u1")) as unknown as SessionClient["_call"];
  return { sc, mem };
}

const store = (
  sc: SessionClient,
  preStoreFilter: FactFilter | null,
  onStored: ((f: string[]) => void) | null,
) =>
  sc._storeInMemory({
    sessionId: "s1",
    message: msg("..."),
    agentId: null,
    metadata: null,
    extractionPrompt: null,
    preStoreFilter,
    onStored,
  });

describe("TestOnStoredMatchesTheStore", () => {
  it("test_a_suppressed_fact_is_not_reported_as_stored", async () => {
    const { sc } = sessionClient({
      results: [
        { id: null, memory: "SSN is 123-45-6789", event: "ADD" },
        { id: "keep-1", memory: "Prefers morning appointments", event: "ADD" },
      ],
      suppressed: ["SSN is 123-45-6789"],
    });
    const stored: string[][] = [];
    await store(
      sc,
      (f) => f,
      (f) => stored.push(f),
    );
    expect(stored).toEqual([["Prefers morning appointments"]]);
  });

  it("test_nothing_is_deleted_when_the_gate_suppressed_it", async () => {
    const { sc, mem } = sessionClient({
      results: [{ id: null, memory: "SSN is 123-45-6789", event: "ADD" }],
      suppressed: ["SSN is 123-45-6789"],
    });
    await store(sc, () => [], null);
    expect(mem.delete).not.toHaveBeenCalled();
  });

  it("test_a_fact_that_slips_past_the_gate_is_still_deleted", async () => {
    const { sc, mem } = sessionClient({
      results: [{ id: "leaked-1", memory: "SSN is 123-45-6789", event: "ADD" }],
      suppressed: [],
    });
    await store(sc, (facts) => facts.filter((f) => !f.includes("SSN")), null);
    expect(mem.delete).toHaveBeenCalledExactlyOnceWith("leaked-1");
  });

  it("test_the_filter_reaches_the_client", async () => {
    const { sc, mem } = sessionClient({ results: [], suppressed: [] });
    const f: FactFilter = (facts) => facts;
    await store(sc, f, null);
    expect(mem.add.mock.calls[0]?.[1]?.preStoreFilter).toBe(f);
  });
});

describe("TestBackwardCompatibility", () => {
  it("test_a_provider_result_without_suppressed_still_works", async () => {
    const { sc } = sessionClient({ results: [{ id: "a", memory: "kept" }] });
    const stored: string[][] = [];
    await store(sc, null, (f) => stored.push(f));
    expect(stored).toEqual([["kept"]]);
  });
});
