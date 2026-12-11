// Ported from tests/unit/memory/test_memory_write_policy.py @ continuum 2.1.0 (fa2f7de)
// The data-label memory-WRITE gate in MemoryClient.add. Labels, subjects and ids are generated; the
// policy store is a recording fake (Python's MagicMock with a fixed PolicyDecision).
import {
  PolicyDecision,
  type PolicyStore,
  resolveActivePolicy,
  useActivePolicy,
} from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it, type Mock, vi } from "vitest";
import { MemoryAccessDeniedError } from "../../../src/index.js";
import { makeClient, mockProvider, runs } from "../client-helpers.js";
import { label, runContext, userId } from "./policy-helpers.js";

const subject = label;
const labels = fc.uniqueArray(label, { minLength: 1, maxLength: 4 });

function store(allowed: boolean, policyName: string | null = null): PolicyStore & { check: Mock } {
  return {
    check: vi.fn(
      () => new PolicyDecision({ allowed, policyName, reason: allowed ? "ok" : "deny" }),
    ),
  } as unknown as PolicyStore & { check: Mock };
}

describe("TestResolveActivePolicy", () => {
  it("test_explicit_values_returned_as_is", () => {
    fc.assert(
      fc.property(subject, labels, (s, ls) => {
        const ps = store(true);
        const [st, subj, lab] = resolveActivePolicy(ps, s, new Set(ls));
        expect(st).toBe(ps);
        expect(subj).toBe(s);
        expect(lab).toEqual(new Set(ls));
      }),
      runs,
    );
  });

  it("test_falls_back_to_ambient_when_no_store", () => {
    fc.assert(
      fc.property(subject, labels, (s, ls) => {
        const ambient = store(true);
        const [st, subj, lab] = useActivePolicy(ambient, s, runContext(ls), () =>
          resolveActivePolicy(null, null, null),
        );
        expect(st).toBe(ambient);
        expect(subj).toBe(s);
        expect(lab).toEqual(new Set(ls));
      }),
      runs,
    );
  });

  it("test_no_ambient_no_explicit_returns_none", () => {
    expect(resolveActivePolicy(null, null, null)).toEqual([null, null, null]);
  });
});

describe("TestMemoryWritePolicy", () => {
  it("test_denied_label_raises_before_provider_write", async () => {
    await fc.assert(
      fc.asyncProperty(subject, labels, userId, async (s, ls, u) => {
        const ps = store(false, "no_pii_memory");
        const provider = mockProvider();
        const add = makeClient("user", provider).add("remember this", {
          userId: u,
          policyStore: ps,
          subject: s,
          dataLabels: new Set(ls),
        });
        await expect(add).rejects.toThrow(MemoryAccessDeniedError);
        await expect(add).rejects.toThrow(
          "Access denied: memory write is blocked by policy 'no_pii_memory'",
        );
        expect(provider.add).not.toHaveBeenCalled();
        // The precise resource is checked first; its deny short-circuits the legacy form.
        expect(ps.check.mock.calls).toEqual([[[s, ...[...ls].sort()], `memory:write:${u}`]]);
      }),
      runs,
    );
  });

  it("test_allowed_label_proceeds_to_write", async () => {
    await fc.assert(
      fc.asyncProperty(subject, labels, userId, async (s, ls, u) => {
        const ps = store(true);
        const provider = mockProvider();
        await makeClient("user", provider).add("remember this", {
          userId: u,
          policyStore: ps,
          subject: s,
          dataLabels: new Set(ls),
        });
        expect(provider.add).toHaveBeenCalledOnce();
        const subjects = [s, ...[...ls].sort()];
        expect(ps.check.mock.calls).toEqual([
          [subjects, `memory:write:${u}`],
          [subjects, `memory:${u}`],
        ]);
      }),
      runs,
    );
  });

  it("test_uses_ambient_policy_when_not_passed", async () => {
    await fc.assert(
      fc.asyncProperty(subject, labels, userId, async (s, ls, agentId) => {
        const ps = store(false, "p");
        const provider = mockProvider();
        await expect(
          useActivePolicy(ps, s, runContext(ls), () =>
            makeClient("agent", provider).add("remember this", { agentId }),
          ),
        ).rejects.toThrow(MemoryAccessDeniedError);
        expect(provider.add).not.toHaveBeenCalled();
        expect(ps.check.mock.calls).toEqual([[[s, ...[...ls].sort()], `memory:write:${agentId}`]]);
      }),
      runs,
    );
  });

  it("test_no_policy_no_ambient_means_no_gate", async () => {
    await fc.assert(
      fc.asyncProperty(userId, async (u) => {
        const provider = mockProvider();
        await makeClient("user", provider).add("remember this", { userId: u });
        expect(provider.add).toHaveBeenCalledOnce();
      }),
      runs,
    );
  });

  it("test_subject_only_when_no_labels", async () => {
    await fc.assert(
      fc.asyncProperty(subject, userId, async (s, u) => {
        const ps = store(true);
        await makeClient().add("x", { userId: u, policyStore: ps, subject: s });
        // A bare subject, not a one-element list.
        expect(ps.check.mock.calls).toEqual([
          [s, `memory:write:${u}`],
          [s, `memory:${u}`],
        ]);
      }),
      runs,
    );
  });
});
