// The compare modes themselves, on generated JSON values.
import fc from "fast-check";
import { expect, it } from "vitest";
import { type Case, type Compare, check } from "./cases.js";

const mk = (compare: Compare, expected: unknown): Case => ({
  id: "x.y",
  area: "x",
  kind: "derive",
  compare,
  input: null,
  expected,
  generated_by: { sdk: "python", version: "2.1.0", sha: "0" },
});
const passes = (c: Case, actual: unknown) => {
  try {
    check(c, () => actual);
    return true;
  } catch {
    return false;
  }
};
// Integer-like keys are excluded: JS objects reorder them, which is why shared data avoids them.
const key = fc.string({ minLength: 1 }).filter((k) => !/^\d+$/.test(k) && k !== "error");
const obj = fc.dictionary(key, fc.jsonValue(), { minKeys: 2 });
const reversed = (o: object) => Object.fromEntries(Object.entries(o).reverse());

it("json ignores key order, json-ordered does not", () => {
  fc.assert(
    fc.property(obj, (o) => {
      expect(passes(mk("json", o), reversed(o))).toBe(true);
      expect(passes(mk("json-ordered", o), structuredClone(o))).toBe(true);
      expect(passes(mk("json-ordered", o), reversed(o))).toBe(false);
    }),
  );
});

it("json-ordered never confuses an object with its array of entries", () => {
  fc.assert(
    fc.property(obj, (o) => {
      expect(passes(mk("json-ordered", o), Object.entries(o))).toBe(false);
      expect(passes(mk("json-ordered", Object.entries(o)), o)).toBe(false);
    }),
  );
});

it("bytes is exact string equality", () => {
  fc.assert(
    fc.property(fc.string(), fc.string(), (a, b) => {
      expect(passes(mk("bytes", a), b)).toBe(a === b);
    }),
  );
});

it("an error expectation passes only when the adapter throws", () => {
  fc.assert(
    fc.property(fc.string(), fc.boolean(), (name, raise) => {
      const c = mk("bytes", { error: name || "E" });
      const ok = (() => {
        try {
          check(c, () => {
            if (raise) throw new Error("boom");
            return "value";
          });
          return true;
        } catch {
          return false;
        }
      })();
      expect(ok).toBe(raise);
    }),
  );
});
