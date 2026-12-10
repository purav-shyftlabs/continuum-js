// Ported from tests/unit/test_security_policy.py @ continuum 2.1.0 (fa2f7de)
//
// The deny-overrides policy engine. Agent names, tools and labels are generated; each Python
// example becomes a property over them.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AccessPolicy, PolicyDecision, PolicyStore } from "../../../src/index.js";

const allow = (name: string, subjects: string[], resources: string[]): AccessPolicy =>
  new AccessPolicy({ name, subjects, resources, effect: "allow" });
const deny = (name: string, subjects: string[], resources: string[]): AccessPolicy =>
  new AccessPolicy({ name, subjects, resources, effect: "deny" });

/** Identifiers without glob metacharacters, so a literal pattern matches only itself. */
const ident = fc.stringMatching(/^[a-z][a-z0-9_]{0,15}$/);
const anyText = fc.string({ unit: "grapheme", maxLength: 20 });
const twoIdents = fc.uniqueArray(ident, { minLength: 2, maxLength: 2 }) as fc.Arbitrary<
  [string, string]
>;

describe("test_security_policy", () => {
  describe("TestPolicyDecision", () => {
    it("test_fields", () => {
      fc.assert(
        fc.property(fc.boolean(), ident, anyText, (allowed, policyName, reason) => {
          const d = new PolicyDecision({ allowed, policyName, reason });
          expect(d.allowed).toBe(allowed);
          expect(d.policyName).toBe(policyName);
          expect(d.reason).toBe(reason);
          expect(d.denialMessage).toBe("");
        }),
      );
    });
  });

  describe("TestPolicyStoreOpenDefault", () => {
    it("test_no_policies_allows_everything", () => {
      fc.assert(
        fc.property(anyText, anyText, (subject, resource) => {
          const result = new PolicyStore().check(subject, resource);
          expect(result.allowed).toBe(true);
          expect(result.policyName).toBeNull();
        }),
      );
    });

    it("test_reason_mentions_open_default", () => {
      fc.assert(
        fc.property(ident, ident, (agent, tool) => {
          const reason = new PolicyStore().check(agent, `tool:${tool}`).reason.toLowerCase();
          expect(reason.includes("open") || reason.includes("no matching")).toBe(true);
        }),
      );
    });
  });

  describe("TestPolicyStoreExplicitAllow", () => {
    it("test_matching_allow_is_allowed", () => {
      fc.assert(
        fc.property(ident, ident, ident, (name, agent, tool) => {
          const store = new PolicyStore();
          store.addPolicy(allow(name, [agent], [`tool:${tool}`]));
          const result = store.check(agent, `tool:${tool}`);
          expect(result.allowed).toBe(true);
          expect(result.policyName).toBe(name);
        }),
      );
    });

    it("test_non_matching_subject_falls_to_default", () => {
      fc.assert(
        fc.property(twoIdents, ident, ([agent, other], tool) => {
          const store = new PolicyStore();
          store.addPolicy(allow("p1", [agent], [`tool:${tool}`]));
          const result = store.check(other, `tool:${tool}`);
          expect(result.allowed).toBe(true); // open default
          expect(result.policyName).toBeNull();
        }),
      );
    });

    it("test_non_matching_resource_falls_to_default", () => {
      fc.assert(
        fc.property(ident, twoIdents, (agent, [tool, other]) => {
          const store = new PolicyStore();
          store.addPolicy(allow("p1", [agent], [`tool:${tool}`]));
          const result = store.check(agent, `tool:${other}`);
          expect(result.allowed).toBe(true);
          expect(result.policyName).toBeNull();
        }),
      );
    });
  });

  describe("TestPolicyStoreDenyOverrides", () => {
    it("test_explicit_deny_blocks", () => {
      fc.assert(
        fc.property(ident, ident, (agent, suffix) => {
          const store = new PolicyStore();
          store.addPolicy(deny("block_shell", ["*"], ["tool:shell_*"]));
          const result = store.check(agent, `tool:shell_${suffix}`);
          expect(result.allowed).toBe(false);
          expect(result.policyName).toBe("block_shell");
        }),
      );
    });

    it("test_deny_beats_allow_same_resource", () => {
      fc.assert(
        fc.property(ident, ident, fc.boolean(), (agent, tool, denyFirst) => {
          const policies = [
            allow("allow_all", ["*"], ["tool:*"]),
            deny("block_dangerous", ["*"], [`tool:${tool}`]),
          ];
          const store = new PolicyStore();
          for (const p of denyFirst ? policies.reverse() : policies) store.addPolicy(p);
          expect(store.check(agent, `tool:${tool}`).allowed).toBe(false);
        }),
      );
    });

    it("test_deny_does_not_affect_non_matching_resource", () => {
      fc.assert(
        fc.property(ident, ident, (agent, tool) => {
          fc.pre(!tool.startsWith("shell_"));
          const store = new PolicyStore();
          store.addPolicy(deny("block_shell", ["*"], ["tool:shell_*"]));
          expect(store.check(agent, `tool:${tool}`).allowed).toBe(true);
        }),
      );
    });
  });

  describe("TestPolicyStoreGlobMatching", () => {
    it("test_wildcard_subject", () => {
      fc.assert(
        fc.property(ident, ident, ident, (agent, a, b) => {
          fc.pre(!b.startsWith("delete_"));
          const store = new PolicyStore();
          store.addPolicy(deny("block_all_delete", ["*"], ["tool:delete_*"]));
          expect(store.check(agent, `tool:delete_${a}`).allowed).toBe(false);
          expect(store.check(agent, `tool:${b}`).allowed).toBe(true);
        }),
      );
    });

    it("test_specific_subject_pattern", () => {
      fc.assert(
        fc.property(ident, ident, ident, (suffix, other, tool) => {
          fc.pre(!other.startsWith("billing_"));
          const store = new PolicyStore();
          store.addPolicy(allow("billing_only", ["billing_*"], ["tool:invoice_*"]));
          expect(store.check(`billing_${suffix}`, `tool:invoice_${tool}`).policyName).toBe(
            "billing_only",
          );
          const other_ = store.check(other, `tool:invoice_${tool}`);
          expect(other_.allowed).toBe(true); // open default
          expect(other_.policyName).toBeNull();
        }),
      );
    });

    it("test_data_label_resource", () => {
      fc.assert(
        fc.property(ident, twoIdents, (agent, [label, other]) => {
          const store = new PolicyStore();
          store.addPolicy(deny("no_pii", [agent], [`data:${label}`]));
          expect(store.check(agent, `data:${label}`).allowed).toBe(false);
          expect(store.check(agent, `data:${other}`).allowed).toBe(true);
        }),
      );
    });
  });

  describe("TestPolicyStoreMultiSubject", () => {
    const store = (label: string, tool: string): PolicyStore => {
      const s = new PolicyStore();
      s.addPolicy(deny("no_pii_email", [label], [`tool:${tool}`]));
      return s;
    };

    it("test_single_string_subject_still_works", () => {
      fc.assert(
        fc.property(twoIdents, ident, ([agent, label], tool) => {
          expect(store(label, tool).check(agent, `tool:${tool}`).allowed).toBe(true);
        }),
      );
    });

    it("test_label_in_subjects_triggers_deny", () => {
      fc.assert(
        fc.property(twoIdents, ident, ([agent, label], tool) => {
          const s = store(label, tool);
          expect(s.check([agent], `tool:${tool}`).allowed).toBe(true);
          const decision = s.check([agent, label], `tool:${tool}`);
          expect(decision.allowed).toBe(false);
          expect(decision.policyName).toBe("no_pii_email");
        }),
      );
    });

    it("test_label_only_denies_matching_resource", () => {
      fc.assert(
        fc.property(twoIdents, twoIdents, ([agent, label], [tool, other]) => {
          expect(store(label, tool).check([agent, label], `tool:${other}`).allowed).toBe(true);
        }),
      );
    });

    it("test_any_subject_match_is_enough", () => {
      fc.assert(
        fc.property(
          fc.uniqueArray(ident, { minLength: 3, maxLength: 6 }),
          ident,
          fc.nat(),
          (subjects, tool, at) => {
            const [blocked, ...others] = subjects as [string, ...string[]];
            const s = new PolicyStore();
            s.addPolicy(deny("block", [blocked], ["tool:*"]));
            const withBlocked = [...others];
            withBlocked.splice(at % (others.length + 1), 0, blocked);
            expect(s.check(withBlocked, `tool:${tool}`).allowed).toBe(false);
            expect(s.check(others, `tool:${tool}`).allowed).toBe(true);
          },
        ),
      );
    });

    it("test_empty_extra_subjects_behaves_like_agent_only", () => {
      fc.assert(
        fc.property(twoIdents, ident, ([agent, label], tool) => {
          const s = store(label, tool);
          expect(s.check([agent], `tool:${tool}`)).toEqual(s.check(agent, `tool:${tool}`));
        }),
      );
    });
  });

  describe("TestPolicyStoreMutability", () => {
    it("test_add_replaces_existing_name", () => {
      fc.assert(
        fc.property(ident, ident, ident, (name, agent, tool) => {
          const store = new PolicyStore();
          store.addPolicy(allow(name, [agent], [`tool:${tool}`]));
          store.addPolicy(deny(name, [agent], [`tool:${tool}`])); // replace
          expect(store.listPolicies()).toHaveLength(1);
          expect(store.listPolicies()[0]?.effect).toBe("deny");
        }),
      );
    });

    it("test_remove_existing", () => {
      fc.assert(
        fc.property(ident, ident, ident, (name, agent, tool) => {
          const store = new PolicyStore();
          store.addPolicy(deny(name, ["*"], [`tool:${tool}`]));
          expect(store.removePolicy(name)).toBe(true);
          expect(store.check(agent, `tool:${tool}`).allowed).toBe(true);
        }),
      );
    });

    it("test_remove_nonexistent_returns_false", () => {
      fc.assert(
        fc.property(anyText, (name) => {
          expect(new PolicyStore().removePolicy(name)).toBe(false);
        }),
      );
    });

    it("test_list_policies_returns_copy", () => {
      const store = new PolicyStore();
      store.addPolicy(allow("p1", ["a"], ["b"]));
      const lst = store.listPolicies();
      lst.length = 0;
      expect(store.listPolicies()).toHaveLength(1);
    });
  });

  describe("TestPolicyStoreDefaultEffect", () => {
    it("test_default_is_allow_backward_compatible", () => {
      fc.assert(
        fc.property(anyText, anyText, (agent, resource) => {
          const store = new PolicyStore();
          expect(store.defaultEffect).toBe("allow");
          expect(store.check(agent, resource).allowed).toBe(true);
        }),
      );
    });

    it("test_default_deny_blocks_unmatched", () => {
      fc.assert(
        fc.property(anyText, anyText, (agent, resource) => {
          const decision = new PolicyStore({ defaultEffect: "deny" }).check(agent, resource);
          expect(decision.allowed).toBe(false);
          expect(decision.policyName).toBeNull();
          expect(decision.reason.toLowerCase()).toContain("default");
        }),
      );
    });

    it("test_default_deny_allows_explicitly_allowed", () => {
      fc.assert(
        fc.property(ident, twoIdents, (agent, [tool, other]) => {
          const store = new PolicyStore({ defaultEffect: "deny" });
          store.addPolicy(allow("p1", [agent], [`tool:${tool}`]));
          expect(store.check(agent, `tool:${tool}`).allowed).toBe(true);
          // Anything not explicitly allowed is blocked.
          expect(store.check(agent, `tool:${other}`).allowed).toBe(false);
        }),
      );
    });

    it("test_default_deny_still_honours_explicit_deny", () => {
      fc.assert(
        fc.property(ident, twoIdents, (agent, [blocked, tool]) => {
          const store = new PolicyStore({ defaultEffect: "deny" });
          store.addPolicy(allow("all", ["*"], ["tool:*"]));
          store.addPolicy(deny("no_shell", ["*"], [`tool:${blocked}`]));
          expect(store.check(agent, `tool:${blocked}`).allowed).toBe(false);
          expect(store.check(agent, `tool:${tool}`).allowed).toBe(true);
        }),
      );
    });
  });

  describe("TestPolicyStoreDefaultDenyFactory", () => {
    it("test_default_deny_factory_denies_by_default", () => {
      fc.assert(
        fc.property(anyText, anyText, (agent, resource) => {
          const store = PolicyStore.defaultDeny();
          expect(store.defaultEffect).toBe("deny");
          expect(store.check(agent, resource).allowed).toBe(false);
        }),
      );
    });

    it("test_default_deny_factory_seeds_allow_policies", () => {
      fc.assert(
        fc.property(ident, ident, ident, (agent, a, b) => {
          fc.pre(!b.startsWith("get_"));
          const store = PolicyStore.defaultDeny([allow("read_only", ["*"], ["tool:get_*"])]);
          expect(store.check(agent, `tool:get_${a}`).allowed).toBe(true);
          expect(store.check(agent, `tool:${b}`).allowed).toBe(false);
        }),
      );
    });
  });
});
