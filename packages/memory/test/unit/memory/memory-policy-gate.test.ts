// Ported from tests/unit/memory/test_memory_policy_gate.py @ continuum 2.1.0 (fa2f7de)
// The MemoryClient cases (05-WP3). The cases that drive MemoryService.retrieve_memories port with
// the agent group (01-WP3, see parity-exceptions.yaml). Labels and ids are generated.
import { PolicyStore, useActivePolicy } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MemoryAccessDeniedError } from "../../../src/index.js";
import { makeClient, mockProvider, runs } from "../client-helpers.js";
import { deny, label, runContext, userId } from "./policy-helpers.js";

describe("TestAutomaticRetrievalIsGated", () => {
  it("test_explicit_policy_args_still_win", async () => {
    await fc.assert(
      fc.asyncProperty(label, userId, async (l, u) => {
        const provider = mockProvider();
        const client = makeClient("user", provider);
        await expect(
          useActivePolicy(new PolicyStore(), "ag", runContext(), () =>
            client.search("q", {
              userId: u,
              policyStore: deny([l], ["memory:read:*"]),
              subject: "ag",
              dataLabels: new Set([l]),
            }),
          ),
        ).rejects.toThrow(MemoryAccessDeniedError);
        expect(provider.search).not.toHaveBeenCalled();
      }),
      runs,
    );
  });
});

describe("TestResourceSplit", () => {
  it("test_write_only_rule_still_blocks_writes", async () => {
    await fc.assert(
      fc.asyncProperty(label, userId, async (l, u) => {
        const provider = mockProvider();
        await expect(
          useActivePolicy(deny([l], ["memory:write:*"]), "ag", runContext([l]), () =>
            makeClient("user", provider).add("a fact", { userId: u }),
          ),
        ).rejects.toThrow(MemoryAccessDeniedError);
        expect(provider.add).not.toHaveBeenCalled();
      }),
      runs,
    );
  });

  it("test_read_only_rule_does_not_block_writes", async () => {
    await fc.assert(
      fc.asyncProperty(label, userId, async (l, u) => {
        const provider = mockProvider();
        await useActivePolicy(deny([l], ["memory:read:*"]), "ag", runContext([l]), () =>
          makeClient("user", provider).add("a fact", { userId: u }),
        );
        expect(provider.add).toHaveBeenCalledOnce();
      }),
      runs,
    );
  });
});

describe("TestLegacyRulesKeepWorking", () => {
  it("test_glob_rule_blocks_writes", async () => {
    await fc.assert(
      fc.asyncProperty(label, userId, async (l, u) => {
        await expect(
          useActivePolicy(deny([l], ["memory:*"]), "ag", runContext([l]), () =>
            makeClient().add("a fact", { userId: u }),
          ),
        ).rejects.toThrow(MemoryAccessDeniedError);
      }),
      runs,
    );
  });

  it("test_exact_legacy_resource_still_blocks_writes", async () => {
    await fc.assert(
      fc.asyncProperty(label, userId, async (l, u) => {
        // `memory:<scope>` matches neither new form by glob, so the legacy string is checked too.
        const provider = mockProvider();
        await expect(
          useActivePolicy(deny([l], [`memory:${u}`]), "ag", runContext([l]), () =>
            makeClient("user", provider).add("a fact", { userId: u }),
          ),
        ).rejects.toThrow(MemoryAccessDeniedError);
        expect(provider.add).not.toHaveBeenCalled();
      }),
      runs,
    );
  });
});
