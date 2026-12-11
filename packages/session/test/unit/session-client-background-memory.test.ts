// Ported from tests/unit/test_session_client_background_memory.py @ continuum 2.1.0 (fa2f7de)
//
// SessionClient.addMessage memory-write routing (sync vs background, Temporal forcing, registry
// fallback) and the pre_store_filter delete-after-write path, which fails CLOSED. Facts, ids and
// filter decisions are generated. All collaborators are fakes: no Redis, no mem0.
import { BackgroundTaskRegistry, SETTINGS_FIELDS, settings } from "@shyftlabs/continuum-core";
import { MemoryAccessDeniedError } from "@shyftlabs/continuum-memory";
import fc from "fast-check";
import { describe, expect, it, type Mock, vi } from "vitest";
import { logger } from "../../src/client-support.js";
import {
  bindPrincipal,
  type FactFilter,
  sessionClientInternals as internals,
  SessionClient,
  SessionConfig,
} from "../../src/index.js";
import { fakeMemory, fakeProvider, gate, msg } from "./client-helpers.js";

// Every test drives a session owned by user-1; ownership is enforced by default.
const asOwner = <R>(fn: () => R): R => bindPrincipal("user-1", fn);

function makeClient(
  mode: "sync" | "background",
  { withRegistry = true, add }: { withRegistry?: boolean; add?: Mock } = {},
) {
  const mem = fakeMemory(add);
  const provider = fakeProvider();
  const registry = withRegistry ? new BackgroundTaskRegistry("test") : null;
  const client = new SessionClient({
    sessionConfig: new SessionConfig({ enabled: true, memory_write_mode: mode }),
    memoryClient: mem,
    provider,
    autoInitialize: false,
    backgroundTasks: registry,
  });
  return { client, mem, provider, registry };
}

function gatedAdd(g: { wait: Promise<void> }) {
  return vi.fn(async () => {
    await g.wait;
    return { results: [] };
  });
}

const fact = (text: string, id: string | null) => ({ memory: text, id });
const addReturning = (...facts: unknown[]) => vi.fn(async () => ({ results: facts }));
const deletedIds = (mem: { delete: ReturnType<typeof vi.fn> }) =>
  mem.delete.mock.calls.map((c) => c[0]);

// Distinct fact texts with distinct ids, and a keep/reject decision for each.
const factsArb = fc
  .uniqueArray(fc.stringMatching(/^[a-z][a-z ]{0,20}$/), { minLength: 1, maxLength: 6 })
  .chain((texts) =>
    fc.tuple(
      fc.constant(texts),
      fc.array(fc.boolean(), { minLength: texts.length, maxLength: texts.length }),
    ),
  );
const runs = { numRuns: 25 };

describe("TestSyncMode", () => {
  it("test_shipped_default_is_background", () => {
    expect(SETTINGS_FIELDS.session_memory_write_mode[1]).toBe("background");
    vi.spyOn(settings, "sessionMemoryWriteMode", "get").mockReturnValue("background");
    expect(new SessionConfig().memory_write_mode).toBe("background");
  });

  it("test_sync_awaits_memory_add_before_return", async () => {
    const { client, mem, provider } = makeClient("sync");
    await asOwner(() => client.addMessage("sess-1234abcd", msg()));
    expect(provider.addMessage).toHaveBeenCalledOnce();
    expect(mem.add).toHaveBeenCalledOnce();
  });

  it("test_sync_blocks_until_memory_write_finishes", async () => {
    const g = gate();
    const { client } = makeClient("sync", { add: gatedAdd(g) });
    let done = false;
    const call = asOwner(() => client.addMessage("sess-1234abcd", msg())).then(() => {
      done = true;
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(done).toBe(false);
    g.set();
    await call;
  });
});

describe("TestBackgroundMode", () => {
  it("test_background_returns_before_memory_add_completes", async () => {
    const g = gate();
    let completed = 0;
    const add = vi.fn(async () => {
      await g.wait;
      completed++;
      return { results: [] };
    });
    const { client, provider, registry } = makeClient("background", { add });
    await asOwner(() => client.addMessage("sess-1234abcd", msg()));
    expect(provider.addMessage).toHaveBeenCalledOnce();
    expect(completed).toBe(0);
    expect(registry?.size).toBe(1);
    g.set();
    await registry?.drain(1.0);
    expect(completed).toBe(1);
    expect(registry?.size).toBe(0);
  });

  it("test_redis_write_always_synchronous_in_background_mode", async () => {
    const { client, provider, registry } = makeClient("background");
    await asOwner(() => client.addMessage("sess-1234abcd", msg()));
    expect(provider.addMessage).toHaveBeenCalledOnce();
    await registry?.drain(1.0);
  });

  it("test_falls_back_to_sync_when_no_registry", async () => {
    const { client, mem } = makeClient("background", { withRegistry: false });
    vi.spyOn(internals, "getContainer").mockImplementation(() => {
      throw new Error("no container");
    });
    await asOwner(() => client.addMessage("sess-1234abcd", msg()));
    expect(mem.add).toHaveBeenCalledOnce();
  });
});

describe("TestTemporalDowngrade", () => {
  it("test_temporal_activity_forces_sync_even_in_background_mode", async () => {
    const { client, mem, registry } = makeClient("background");
    vi.spyOn(internals, "inTemporalActivity").mockReturnValue(true);
    await asOwner(() => client.addMessage("sess-1234abcd", msg()));
    expect(mem.add).toHaveBeenCalledOnce();
    expect(registry?.size).toBe(0);
  });

  it("test_non_temporal_uses_background", async () => {
    const g = gate();
    const { client, mem, registry } = makeClient("background", { add: gatedAdd(g) });
    vi.spyOn(internals, "inTemporalActivity").mockReturnValue(false);
    await asOwner(() => client.addMessage("sess-1234abcd", msg()));
    expect(registry?.size).toBe(1);
    g.set();
    await registry?.drain(1.0);
    expect(mem.add).toHaveBeenCalledOnce();
  });
});

describe("TestStoreInMemoryIsBestEffort", () => {
  it("test_memory_failure_does_not_raise", async () => {
    const add = vi.fn(async () => {
      throw new Error("mem0 down");
    });
    const { client, provider } = makeClient("sync", { add });
    await asOwner(() => client.addMessage("sess-1234abcd", msg()));
    expect(provider.addMessage).toHaveBeenCalledOnce();
  });
});

describe("TestPolicyDenialIsQuiet", () => {
  it("test_memory_access_denied_logged_quietly_not_reported", async () => {
    const add = vi.fn(async () => {
      throw new MemoryAccessDeniedError({
        operation: "write",
        scope: "agent",
        policyName: "phi-never-persisted",
      });
    });
    const { client, provider } = makeClient("sync", { add });
    const rep = vi.spyOn(internals, "reportError");
    const err = vi.spyOn(logger, "error");
    const info = vi.spyOn(logger, "info");
    await asOwner(() => client.addMessage("sess-1234abcd", msg()));
    expect(provider.addMessage).toHaveBeenCalledOnce();
    expect(rep).not.toHaveBeenCalled();
    expect(err).not.toHaveBeenCalled();
    const matched = info.mock.calls.filter((c) => String(c[0]).includes("blocked by policy"));
    expect(matched[0]?.[1]).toBe("phi-never-persisted");
  });
});

describe("TestFilterFailsClosed", () => {
  it("test_rejected_fact_is_deleted", async () => {
    await fc.assert(
      fc.asyncProperty(factsArb, async ([texts, keep]) => {
        const facts = texts.map((t, i) => fact(t, `id-${i}`));
        const { client, mem } = makeClient("sync", { add: addReturning(...facts) });
        const kept = new Set(texts.filter((_, i) => keep[i]));
        await asOwner(() =>
          client.addMessage("sess-1234abcd", msg(), {
            preStoreFilter: (ts) => ts.filter((t) => kept.has(t)),
          }),
        );
        expect(deletedIds(mem)).toEqual(facts.filter((f) => !kept.has(f.memory)).map((f) => f.id));
      }),
      runs,
    );
  });

  it("test_filter_that_raises_deletes_everything", async () => {
    const boom: FactFilter = () => {
      throw new Error("scanner unavailable");
    };
    const { client, mem } = makeClient("sync", {
      add: addReturning(fact("a", "id-1"), fact("b", "id-2")),
    });
    await asOwner(() => client.addMessage("sess-1234abcd", msg(), { preStoreFilter: boom }));
    expect(deletedIds(mem).sort()).toEqual(["id-1", "id-2"]);
  });

  it("test_filter_that_raises_is_logged_at_error", async () => {
    const { client } = makeClient("sync", { add: addReturning(fact("a", "id-1")) });
    const err = vi.spyOn(logger, "error");
    await asOwner(() =>
      client.addMessage("sess-1234abcd", msg(), {
        preStoreFilter: () => {
          throw new Error("scanner unavailable");
        },
      }),
    );
    expect(err).toHaveBeenCalled();
  });

  it("test_filter_that_raises_reports_nothing_as_stored", async () => {
    const stored: string[][] = [];
    const { client } = makeClient("sync", { add: addReturning(fact("a", "id-1")) });
    await asOwner(() =>
      client.addMessage("sess-1234abcd", msg(), {
        preStoreFilter: () => {
          throw new Error("scanner unavailable");
        },
        onStored: (f) => stored.push(f),
      }),
    );
    expect(stored).toEqual([]);
  });
});

describe("TestUnconfirmedDeletesAreNotReportedAsRemoved", () => {
  it("test_fact_whose_delete_failed_stays_in_on_stored", async () => {
    const stored: string[][] = [];
    const { client, mem } = makeClient("sync", {
      add: addReturning(fact("keep", "id-1"), fact("drop", "id-2")),
    });
    mem.delete.mockRejectedValue(new Error("milvus refused"));
    await asOwner(() =>
      client.addMessage("sess-1234abcd", msg(), {
        preStoreFilter: (ts) => ts.filter((t) => t === "keep"),
        onStored: (f) => stored.push(f),
      }),
    );
    expect(stored[0]).toContain("drop");
  });

  it("test_failed_delete_is_logged_at_error", async () => {
    const { client, mem } = makeClient("sync", { add: addReturning(fact("drop", "id-2")) });
    mem.delete.mockRejectedValue(new Error("milvus refused"));
    const err = vi.spyOn(logger, "error");
    await asOwner(() => client.addMessage("sess-1234abcd", msg(), { preStoreFilter: () => [] }));
    expect(err).toHaveBeenCalled();
  });

  it("test_fact_with_no_id_cannot_be_deleted_and_is_reported", async () => {
    const stored: string[][] = [];
    const { client, mem } = makeClient("sync", { add: addReturning(fact("drop", null)) });
    const err = vi.spyOn(logger, "error");
    await asOwner(() =>
      client.addMessage("sess-1234abcd", msg(), {
        preStoreFilter: () => [],
        onStored: (f) => stored.push(f),
      }),
    );
    expect(mem.delete).not.toHaveBeenCalled();
    expect(err).toHaveBeenCalled();
    expect(stored[0]).toContain("drop");
  });

  it("test_successful_delete_removes_the_fact_from_on_stored", async () => {
    await fc.assert(
      fc.asyncProperty(factsArb, async ([texts, keep]) => {
        const stored: string[][] = [];
        const { client } = makeClient("sync", {
          add: addReturning(...texts.map((t, i) => fact(t, `id-${i}`))),
        });
        const kept = texts.filter((_, i) => keep[i]);
        await asOwner(() =>
          client.addMessage("sess-1234abcd", msg(), {
            preStoreFilter: (ts) => ts.filter((t) => kept.includes(t)),
            onStored: (f) => stored.push(f),
          }),
        );
        expect(stored).toEqual(kept.length ? [kept] : []);
      }),
      runs,
    );
  });
});

describe("TestRejectedContentIsNotLogged", () => {
  it("test_rejected_fact_text_never_reaches_the_log", async () => {
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^SSN [0-9]{3}-[0-9]{2}-[0-9]{4}$/), async (secret) => {
        const { client } = makeClient("sync", { add: addReturning(fact(secret, "id-1")) });
        const spies = (["debug", "info", "warning", "error"] as const).map((m) =>
          vi.spyOn(logger, m),
        );
        await asOwner(() =>
          client.addMessage("sess-1234abcd", msg(), { preStoreFilter: () => [] }),
        );
        const emitted = spies
          .flatMap((s) => s.mock.calls.map((c) => c.map(String).join(" ")))
          .join(" | ");
        for (const s of spies) s.mockRestore();
        expect(emitted).not.toContain(secret);
      }),
      { numRuns: 10 },
    );
  });
});

describe("TestFilterHappyPathUnchanged", () => {
  it("test_filter_keeping_everything_deletes_nothing", async () => {
    const stored: string[][] = [];
    const { client, mem } = makeClient("sync", {
      add: addReturning(fact("a", "id-1"), fact("b", "id-2")),
    });
    await asOwner(() =>
      client.addMessage("sess-1234abcd", msg(), {
        preStoreFilter: (ts) => [...ts],
        onStored: (f) => stored.push(f),
      }),
    );
    expect(mem.delete).not.toHaveBeenCalled();
    expect(stored).toEqual([["a", "b"]]);
  });

  it("test_no_filter_configured_changes_nothing", async () => {
    const stored: string[][] = [];
    const { client, mem } = makeClient("sync", { add: addReturning(fact("a", "id-1")) });
    await asOwner(() =>
      client.addMessage("sess-1234abcd", msg(), { onStored: (f) => stored.push(f) }),
    );
    expect(mem.delete).not.toHaveBeenCalled();
    expect(stored).toEqual([["a"]]);
  });
});

describe("TestFalsyDeleteCountsAsFailure", () => {
  it("test_falsy_delete_is_reported_as_still_stored", async () => {
    const { client, mem } = makeClient("sync", { add: addReturning(fact("drop", "id-2")) });
    mem.delete.mockResolvedValue(false);
    const err = vi.spyOn(logger, "error");
    await asOwner(() => client.addMessage("sess-1234abcd", msg(), { preStoreFilter: () => [] }));
    expect(err).toHaveBeenCalled();
  });

  it("test_falsy_delete_keeps_the_fact_in_on_stored", async () => {
    const stored: string[][] = [];
    const { client, mem } = makeClient("sync", {
      add: addReturning(fact("keep", "id-1"), fact("drop", "id-2")),
    });
    mem.delete.mockResolvedValue(false);
    await asOwner(() =>
      client.addMessage("sess-1234abcd", msg(), {
        preStoreFilter: (ts) => ts.filter((t) => t === "keep"),
        onStored: (f) => stored.push(f),
      }),
    );
    expect(stored[0]).toContain("drop");
  });

  it("test_truthy_delete_still_counts_as_removed", async () => {
    const stored: string[][] = [];
    const { client, mem } = makeClient("sync", {
      add: addReturning(fact("keep", "id-1"), fact("drop", "id-2")),
    });
    mem.delete.mockResolvedValue(true);
    await asOwner(() =>
      client.addMessage("sess-1234abcd", msg(), {
        preStoreFilter: (ts) => ts.filter((t) => t === "keep"),
        onStored: (f) => stored.push(f),
      }),
    );
    expect(stored).toEqual([["keep"]]);
  });

  it("test_none_return_is_not_treated_as_failure", async () => {
    const stored: string[][] = [];
    const { client, mem } = makeClient("sync", { add: addReturning(fact("drop", "id-2")) });
    mem.delete.mockResolvedValue(undefined);
    await asOwner(() =>
      client.addMessage("sess-1234abcd", msg(), {
        preStoreFilter: () => [],
        onStored: (f) => stored.push(f),
      }),
    );
    expect(stored).toEqual([]);
  });
});
