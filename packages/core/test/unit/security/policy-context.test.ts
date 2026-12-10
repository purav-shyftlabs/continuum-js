// TS-only: security/policy_context.py has no Python test of its own (its users' tests port with
// 01-WP6 and the memory group). Scoping, nesting, live labels, explicit-wins resolution, the token
// API and isolation between concurrent runs.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ActivePolicy,
  ContextVarTokenError,
  getActivePolicy,
  PolicyStore,
  resetActivePolicy,
  resolveActivePolicy,
  setActivePolicy,
  useActivePolicy,
} from "../../../src/index.js";

const labels = fc.uniqueArray(fc.string({ maxLength: 6 }), { maxLength: 4 });

describe("policy_context", () => {
  it("useActivePolicy publishes for the call and restores after (nested, sync and async)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string(), fc.string(), labels, async (outer, inner, ls) => {
        const a = new PolicyStore();
        const b = PolicyStore.defaultDeny();
        expect(getActivePolicy()).toBeNull();
        await useActivePolicy(a, outer, { data_labels: new Set(ls) }, async () => {
          await Promise.resolve();
          expect(getActivePolicy()?.subject).toBe(outer);
          useActivePolicy(b, inner, {}, () => {
            expect(getActivePolicy()?.policyStore).toBe(b);
          });
          expect(getActivePolicy()?.policyStore).toBe(a);
          expect(getActivePolicy()?.dataLabels).toEqual(new Set(ls));
        });
        expect(getActivePolicy()).toBeNull();
      }),
    );
  });

  it("restores the previous value when fn throws", () => {
    expect(() =>
      useActivePolicy(new PolicyStore(), "x", {}, () => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(getActivePolicy()).toBeNull();
  });

  it("dataLabels reads the context live and returns a copy", () => {
    fc.assert(
      fc.property(labels, fc.string(), (ls, added) => {
        const ctx = { data_labels: new Set(ls) };
        const ap = new ActivePolicy(new PolicyStore(), "s", ctx);
        ctx.data_labels.add(added);
        expect(ap.dataLabels).toEqual(new Set([...ls, added]));
        ap.dataLabels.clear();
        expect(ctx.data_labels.size).toBeGreaterThan(0);
        expect(new ActivePolicy(new PolicyStore(), "s", { dataLabels: ls }).dataLabels).toEqual(
          new Set(ls),
        );
        expect(new ActivePolicy(new PolicyStore(), "s", null).dataLabels).toEqual(new Set());
        expect(Object.isFrozen(ap)).toBe(true);
      }),
    );
  });

  it("resolveActivePolicy: explicit store wins, else the ambient one with its live labels", () => {
    fc.assert(
      fc.property(fc.string(), labels, fc.option(labels), (subject, ambientLabels, explicit) => {
        const ambient = new PolicyStore();
        const own = new PolicyStore();
        const explicitSet = explicit === null ? null : new Set(explicit);
        expect(resolveActivePolicy(null, null, null)).toEqual([null, null, null]);
        useActivePolicy(ambient, subject, { data_labels: ambientLabels }, () => {
          const [store, subj, ls] = resolveActivePolicy(null, "ignored", explicitSet);
          expect(store).toBe(ambient);
          expect(subj).toBe(subject);
          expect(ls).toEqual(explicitSet ?? new Set(ambientLabels));
          expect(resolveActivePolicy(own, "me", explicitSet)).toEqual([own, "me", explicitSet]);
        });
      }),
    );
  });

  it("setActivePolicy / resetActivePolicy, and a reset from another context throws", async () => {
    const store = new PolicyStore();
    await new Promise<void>((done) =>
      setTimeout(() => {
        const token = setActivePolicy(store, "s", {});
        expect(getActivePolicy()?.subject).toBe("s");
        resetActivePolicy(token);
        expect(getActivePolicy()).toBeNull();
        const other = setActivePolicy(store, "t", {});
        useActivePolicy(store, "u", {}, () => {
          expect(() => resetActivePolicy(other)).toThrow(ContextVarTokenError);
        });
        resetActivePolicy(other);
        done();
      }),
    );
  });

  it("concurrent runs never see each other's policy", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.string(), { minLength: 2, maxLength: 6 }),
        async (subjects) => {
          const seen = await Promise.all(
            subjects.map((s, i) =>
              useActivePolicy(new PolicyStore(), s, {}, async () => {
                await new Promise((r) => setTimeout(r, (subjects.length - i) % 3));
                return getActivePolicy()?.subject;
              }),
            ),
          );
          expect(seen).toEqual(subjects);
        },
      ),
      { numRuns: 20 },
    );
  });
});
