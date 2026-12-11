// Ported from tests/unit/memory/test_memory_policy_gate.py @ continuum 2.1.0 (fa2f7de)
// The MemoryService cases (01-WP3): automatic retrieval goes through the MemoryClient read gate
// (`memory:read:<scope>` plus the legacy `memory:<scope>`), a write-only rule leaves reads alone,
// and a denial is reported at INFO, not as an error. The MemoryClient-only cases are in
// packages/memory. Labels, user ids and policy names are generated.
import { AccessPolicy, PolicyStore, useActivePolicy } from "@shyftlabs/continuum-core";
import {
  type BaseMemoryProvider,
  MemoryAddResult,
  MemoryClient,
  MemoryConfig,
  MemoryEntry,
  MemorySearchResult,
} from "@shyftlabs/continuum-memory";
import { captureLogs } from "@shyftlabs/continuum-test-utils";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { createRunContext, MemoryService, type RunContext } from "../../../src/index.js";
import { agentWith, label, runs } from "../services-fakes.js";

const userId = fc.stringMatching(/^[a-z0-9][a-z0-9._-]{0,11}$/);
const twoLabels = fc.uniqueArray(label, { minLength: 2, maxLength: 2 }) as fc.Arbitrary<
  [string, string]
>;

function rows(labels?: string[]): MemorySearchResult {
  const metadata = labels ? { _data_labels: labels } : {};
  return new MemorySearchResult({
    query: "q",
    limit: 5,
    totalResults: 1,
    results: [new MemoryEntry({ id: "m1", memory: "a remembered fact", metadata, score: 0.9 })],
  });
}

function client(found: MemorySearchResult = rows()) {
  const provider = {
    isInitialized: true,
    providerName: "mock",
    add: vi.fn(async () => new MemoryAddResult({ message: "Added", results: [] })),
    search: vi.fn(async () => found),
  };
  const c = new MemoryClient({
    config: new MemoryConfig({ enabled: true }),
    provider: provider as unknown as BaseMemoryProvider,
  });
  return { client: c, provider };
}

function deny(labels: string[], resources: string[], name = "deny-rule"): PolicyStore {
  const store = new PolicyStore();
  store.addPolicy(new AccessPolicy({ name, subjects: labels, resources, effect: "deny" }));
  return store;
}

const service = (c: MemoryClient) => new MemoryService({ memoryClient: c });
const agent = () => agentWith({}, null, { searchMemories: true, scopeDataLabels: {} }, "ag");
const under = <T>(store: PolicyStore, ctx: RunContext, fn: () => Promise<T>) =>
  useActivePolicy(store, "ag", ctx, fn);

describe("TestAutomaticRetrievalIsGated", () => {
  /** No query is issued, so nothing is disclosed. */
  it("test_denied_read_never_reaches_the_provider", async () => {
    await fc.assert(
      fc.asyncProperty(label, userId, async (l, u) => {
        const { client: c, provider } = client();
        const ctx = createRunContext({ userId: u, dataLabels: [l] });
        const out = await under(deny([l], ["memory:read:*"]), ctx, () =>
          service(c).retrieveMemories(agent(), "q", ctx),
        );
        expect(out).toEqual([]);
        expect(provider.search).not.toHaveBeenCalled();
      }),
      runs,
    );
  });

  it("test_allowed_read_proceeds", async () => {
    await fc.assert(
      fc.asyncProperty(twoLabels, userId, async ([tainted, denied], u) => {
        const { client: c, provider } = client();
        const ctx = createRunContext({ userId: u, dataLabels: [tainted] });
        const out = await under(deny([denied], ["memory:read:*"]), ctx, () =>
          service(c).retrieveMemories(agent(), "q", ctx),
        );
        expect(out).toHaveLength(1);
        expect(provider.search).toHaveBeenCalledOnce();
      }),
      runs,
    );
  });

  it("test_untainted_run_is_unaffected", async () => {
    await fc.assert(
      fc.asyncProperty(label, userId, async (l, u) => {
        const { client: c } = client();
        const ctx = createRunContext({ userId: u });
        const out = await under(deny([l], ["memory:read:*"]), ctx, () =>
          service(c).retrieveMemories(agent(), "q", ctx),
        );
        expect(out).toHaveLength(1);
      }),
      runs,
    );
  });
});

describe("TestResourceSplit", () => {
  /** A write-only deny ("never stored") must leave retrieval alone. */
  it("test_write_only_rule_does_not_block_reads", async () => {
    await fc.assert(
      fc.asyncProperty(label, userId, async (l, u) => {
        const { client: c, provider } = client();
        const ctx = createRunContext({ userId: u, dataLabels: [l] });
        const out = await under(deny([l], ["memory:write:*"]), ctx, () =>
          service(c).retrieveMemories(agent(), "q", ctx),
        );
        expect(out).toHaveLength(1);
        expect(provider.search).toHaveBeenCalledOnce();
      }),
      runs,
    );
  });
});

/** `memory:*` and an exact `memory:<scope>` predate the split and keep working for reads. */
describe("TestLegacyRulesKeepWorking", () => {
  it("test_glob_rule_blocks_reads", async () => {
    await fc.assert(
      fc.asyncProperty(label, userId, async (l, u) => {
        const { client: c, provider } = client();
        const ctx = createRunContext({ userId: u, dataLabels: [l] });
        const out = await under(deny([l], ["memory:*"]), ctx, () =>
          service(c).retrieveMemories(agent(), "q", ctx),
        );
        expect(out).toEqual([]);
        expect(provider.search).not.toHaveBeenCalled();
      }),
      runs,
    );
  });

  /** `resources=["memory:<user>"]` matches neither new form by glob; the legacy string is checked too. */
  it("test_exact_legacy_resource_still_blocks_reads", async () => {
    await fc.assert(
      fc.asyncProperty(label, userId, async (l, u) => {
        const { client: c, provider } = client();
        const ctx = createRunContext({ userId: u, dataLabels: [l] });
        const out = await under(deny([l], [`memory:${u}`]), ctx, () =>
          service(c).retrieveMemories(agent(), "q", ctx),
        );
        expect(out).toEqual([]);
        expect(provider.search).not.toHaveBeenCalled();
      }),
      runs,
    );
  });
});

describe("TestDenialIsReportedQuietly", () => {
  /** An expected denial is logged at INFO naming the policy: no traceback, no error. */
  it("test_denied_read_is_reported_at_info_naming_the_policy", async () => {
    await fc.assert(
      fc.asyncProperty(label, userId, label, async (l, u, policy) => {
        const logs = captureLogs({ logger: "continuum.agent.services.memory_service" });
        const start = logs.records.length;
        const { client: c } = client();
        const ctx = createRunContext({ userId: u, dataLabels: [l] });
        await under(deny([l], ["memory:read:*"], policy), ctx, () =>
          service(c).retrieveMemories(agent(), "q", ctx),
        );
        const seen = logs.records.slice(start);
        const infos = seen.filter((r) => r.levelname === "INFO").map((r) => r.getMessage());
        expect(infos.some((m) => m.includes(`'${policy}'`))).toBe(true);
        expect(seen.filter((r) => r.levelname === "WARNING" && r.excInfo)).toEqual([]);
        expect(seen.filter((r) => r.levelno >= 40)).toEqual([]);
      }),
      runs,
    );
  });
});

describe("TestReadTaintDoesNotSelfBlockUnderAWriteRule", () => {
  /** Row provenance taints the reader; a write-only deny must not disable the next read. */
  it("test_second_read_still_works_when_only_writes_are_denied", async () => {
    await fc.assert(
      fc.asyncProperty(label, userId, async (l, u) => {
        const { client: c, provider } = client(rows([l]));
        const ctx = createRunContext({ userId: u });
        const svc = service(c);
        const a = agent();
        await under(deny([l], ["memory:write:*"]), ctx, async () => {
          const first = await svc.retrieveMemories(a, "q1", ctx);
          expect(ctx.dataLabels.has(l)).toBe(true);
          const second = await svc.retrieveMemories(a, "q2", ctx);
          expect(first).toHaveLength(1);
          expect(second).toHaveLength(1);
        });
        expect(provider.search).toHaveBeenCalledTimes(2);
      }),
      runs,
    );
  });
});
