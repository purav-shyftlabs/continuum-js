// TS-only: PolicyStore invariants over generated stores, the Python fnmatch golden vectors applied
// through PolicyStore (spec 03 section 6, 03-WP3 acceptance), and the fail-closed input checks.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AccessPolicy, fnmatch, PolicyStore } from "../../../src/index.js";
import { loadCases } from "../compat/fixtures.js";

const pattern = fc.oneof(
  fc.constantFrom("*", "tool:*", "tool:get_*", "llm:gemini*", "data:pii", "?", "[a-c]*", "[!x]*"),
  fc.string({ maxLength: 6 }),
);
const policy = fc.record({
  name: fc.constantFrom("p0", "p1", "p2", "p3"),
  subjects: fc.array(pattern, { maxLength: 3 }),
  resources: fc.array(pattern, { maxLength: 3 }),
  effect: fc.constantFrom("allow", "deny", "Deny", ""),
  denialMessage: fc.string({ maxLength: 8 }),
});
const name = fc.oneof(
  fc.constantFrom("tool:get_x", "llm:gemini/gemini-2.5-flash", "pii", "a"),
  fc.string({ maxLength: 8 }),
);

describe("PolicyStore invariants", () => {
  it("a decision follows deny-overrides over the matching policies", () => {
    fc.assert(
      fc.property(
        fc.array(policy, { maxLength: 6 }),
        fc.array(name, { maxLength: 3 }),
        name,
        fc.constantFrom("allow", "deny", "Deny"),
        (inits, subjects, resource, defaultEffect) => {
          const store = new PolicyStore({ defaultEffect });
          for (const p of inits) store.addPolicy(new AccessPolicy(p));
          const matching = store
            .listPolicies()
            .filter(
              (p) =>
                subjects.some((s) => p.subjects.some((pat) => fnmatch(s, pat))) &&
                p.resources.some((pat) => fnmatch(resource, pat)),
            );
          const d = store.check(subjects, resource);
          const firstDeny = matching.find((p) => p.effect === "deny");
          const firstAllow = matching.find((p) => p.effect === "allow");
          if (firstDeny) {
            expect(d).toMatchObject({ allowed: false, policyName: firstDeny.name });
            expect(d.denialMessage).toBe(firstDeny.denialMessage);
          } else if (firstAllow) {
            expect(d).toMatchObject({ allowed: true, policyName: firstAllow.name });
          } else {
            expect(d.allowed).toBe(defaultEffect !== "deny"); // only the exact "deny" fails closed
            expect(d.policyName).toBeNull();
          }
        },
      ),
    );
  });

  it("adding a matching deny can only turn a decision into a deny", () => {
    fc.assert(
      fc.property(fc.array(policy, { maxLength: 5 }), name, name, (inits, subject, resource) => {
        const store = new PolicyStore();
        for (const p of inits) store.addPolicy(new AccessPolicy(p));
        store.addPolicy(
          new AccessPolicy({ name: "zz", subjects: ["*"], resources: ["*"], effect: "deny" }),
        );
        expect(store.check(subject, resource).allowed).toBe(false);
      }),
    );
  });
});

describe("fnmatch golden vectors through PolicyStore", () => {
  const cases = loadCases<{ name: string; pattern: string }, { match: boolean }>("fnmatch");

  it("a deny on the pattern blocks exactly the names Python's fnmatch matches", () => {
    expect(cases.length).toBeGreaterThan(100);
    for (const c of cases) {
      const store = new PolicyStore();
      store.addPolicy(
        new AccessPolicy({
          name: "d",
          subjects: ["*"],
          resources: [c.input.pattern],
          effect: "deny",
        }),
      );
      expect(store.check("agent", c.input.name).allowed, c.id).toBe(!c.expected.match);
    }
  });

  it("the pattern as a subject glob matches the same names under default-deny", () => {
    for (const c of cases) {
      const store = PolicyStore.defaultDeny([
        new AccessPolicy({
          name: "a",
          subjects: [c.input.pattern],
          resources: ["*"],
          effect: "allow",
        }),
      ]);
      expect(store.check([c.input.name], "tool:x").allowed, c.id).toBe(c.expected.match);
    }
  });
});

describe("invalid input never allows", () => {
  const store = (): PolicyStore =>
    new PolicyStore({
      policies: [
        new AccessPolicy({ name: "d", subjects: ["*"], resources: ["*"], effect: "deny" }),
      ],
    });

  it.each([null, undefined, 42, {}])("subject %s throws", (subject) => {
    expect(() => store().check(subject as never, "tool:x")).toThrow(TypeError);
  });

  it.each([[[null]], [[1, "a"]], [["a", undefined]]])("subject list %j throws", (subjects) => {
    expect(() => store().check(subjects as never, "tool:x")).toThrow(TypeError);
  });

  it.each([null, undefined, 7, ["tool:x"]])("resource %s throws", (resource) => {
    expect(() => store().check("agent", resource as never)).toThrow(TypeError);
  });

  it("a non-string pattern throws instead of matching", () => {
    const s = new PolicyStore();
    s.addPolicy(
      new AccessPolicy({
        name: "a",
        subjects: [undefined as never],
        resources: ["*"],
        effect: "allow",
      }),
    );
    expect(() => s.check("undefined", "tool:x")).toThrow(TypeError);
  });
});
