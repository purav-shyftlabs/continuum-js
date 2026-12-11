// Policy fixtures shared by the memory policy-gate tests (Python `_deny`, `create_run_context`).
import { AccessPolicy, type PolicyRunContext, PolicyStore } from "@shyftlabs/continuum-core";
import fc from "fast-check";

/** A store with one deny policy for `labels` on `resources`. */
export function deny(labels: string[], resources: string[], name = "deny-rule"): PolicyStore {
  const store = new PolicyStore();
  store.addPolicy(new AccessPolicy({ name, subjects: labels, resources, effect: "deny" }));
  return store;
}

/** The run context the gates read labels from (the agent group's RunContext; 01-WP1). */
export const runContext = (labels: string[] = []): PolicyRunContext => ({
  data_labels: new Set(labels),
});

/** Data labels and agent names: glob-free, so a generated value never matches by accident. */
export const label: fc.Arbitrary<string> = fc.stringMatching(/^[a-z][a-z0-9_-]{0,11}$/);
export const userId: fc.Arbitrary<string> = fc.stringMatching(/^[a-z0-9][a-z0-9@._-]{0,15}$/);
