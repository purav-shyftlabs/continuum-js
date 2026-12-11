// Ported from tests/unit/memory/test_memory_sync_policy_context.py @ continuum 2.1.0 (fa2f7de)
// Rewritten (spec 05 §4.1): TS has no `*_sync` methods or `_run_sync` thread hand-off, so finding
// F12 (a worker thread starting with an empty context and skipping the gate) cannot happen. The
// intent is kept: a synchronous tool wrapper that returns the client's promise still runs under the
// run's ambient policy (AsyncLocalStorage), and nothing set inside a call leaks back out.
import {
  getActivePolicy,
  PolicyStore,
  setActivePolicy,
  useActivePolicy,
} from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MemoryAccessDeniedError, type MemoryClient } from "../../../src/index.js";
import { makeClient, mockProvider, runs } from "../client-helpers.js";
import { deny, label, runContext, userId } from "./policy-helpers.js";

// A sync tool: no `async`, it just hands back the client's promise (deferred a macrotask, so the
// call starts outside the caller's synchronous frame).
const syncTool =
  <T>(fn: () => Promise<T>) =>
  (): Promise<T> =>
    new Promise<T>((resolve, reject) => setTimeout(() => fn().then(resolve, reject), 0));

describe("TestSyncMethodsInsideARun", () => {
  it("test_denied_search_sync_is_blocked", async () => {
    await fc.assert(
      fc.asyncProperty(label, userId, async (l, u) => {
        const provider = mockProvider();
        const client = makeClient("user", provider);
        const tool = syncTool(() => client.search("q", { userId: u }));
        await expect(
          useActivePolicy(deny([l], ["memory:read:*"]), "ag", runContext([l]), tool),
        ).rejects.toThrow(MemoryAccessDeniedError);
        expect(provider.search).not.toHaveBeenCalled();
      }),
      runs,
    );
  });

  it("test_denied_add_sync_is_blocked", async () => {
    await fc.assert(
      fc.asyncProperty(label, userId, async (l, u) => {
        const provider = mockProvider();
        const client = makeClient("user", provider);
        const tool = syncTool(() => client.add("a fact", { userId: u }));
        await expect(
          useActivePolicy(deny([l], ["memory:write:*"]), "ag", runContext([l]), tool),
        ).rejects.toThrow(MemoryAccessDeniedError);
        expect(provider.add).not.toHaveBeenCalled();
      }),
      runs,
    );
  });

  it("test_allowed_sync_calls_still_proceed", async () => {
    await fc.assert(
      fc.asyncProperty(label, label, userId, async (mine, other, u) => {
        fc.pre(mine !== other);
        const provider = mockProvider();
        const client = makeClient("user", provider);
        await useActivePolicy(deny([other], ["memory:*"]), "ag", runContext([mine]), async () => {
          await syncTool(() => client.add("a fact", { userId: u }))();
          await syncTool(() => client.search("q", { userId: u }))();
        });
        expect(provider.add).toHaveBeenCalledOnce();
        expect(provider.search).toHaveBeenCalledOnce();
      }),
      runs,
    );
  });

  it("test_the_worker_sees_the_same_policy", async () => {
    const store = new PolicyStore();
    const seen = await useActivePolicy(
      store,
      "ag",
      runContext(),
      syncTool(async () => getActivePolicy()),
    );
    expect(seen?.policyStore).toBe(store);
  });
});

describe("TestWhatMustNotChange", () => {
  it("test_sync_caller_without_a_loop_is_still_gated", async () => {
    // A direct call inside the policy scope (no deferral) is gated as well.
    const provider = mockProvider();
    const client: MemoryClient = makeClient("user", provider);
    await expect(
      useActivePolicy(deny(["pii"], ["memory:read:*"]), "ag", runContext(["pii"]), () =>
        client.search("q", { userId: "u1" }),
      ),
    ).rejects.toThrow(MemoryAccessDeniedError);
    expect(provider.search).not.toHaveBeenCalled();
  });

  it("test_no_policy_means_no_gate", async () => {
    const provider = mockProvider();
    await syncTool(() => makeClient("user", provider).search("q", { userId: "u1" }))();
    expect(provider.search).toHaveBeenCalledOnce();
  });

  it("test_the_worker_cannot_leak_a_policy_back", async () => {
    await syncTool(async () => {
      setActivePolicy(new PolicyStore(), "leak", null);
    })();
    expect(getActivePolicy()).toBeNull();
  });
});
