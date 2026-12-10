// TS-only: pyFormatMap invariants (spec 01 §5.3). The golden table generated from CPython's
// str.format_map is conformance/fixtures/agent/format-map.json (1,000 cases).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { pyFormatMap } from "../../src/utils/py-format.js";

const run = (p: Parameters<typeof fc.assert>[0]): void => {
  fc.assert(p, { numRuns: 100 });
};
const plain = fc.string().map((s) => s.replace(/[{}]/g, ""));
const key = fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,8}$/);

describe("pyFormatMap", () => {
  it("leaves text without braces unchanged and unescapes doubled braces", () => {
    run(
      fc.property(plain, plain, (a, b) => {
        expect(pyFormatMap(a, {})).toBe(a);
        expect(pyFormatMap(`${a}{{${b}}}`, {})).toBe(`${a}{${b}}`);
      }),
    );
  });

  it("fills present keys with str(value) and leaves missing keys as {key}", () => {
    run(
      fc.property(
        key,
        key,
        plain,
        fc.oneof(plain, fc.integer(), fc.boolean(), fc.constant(null)),
        (k, missing, a, v) => {
          fc.pre(k !== missing);
          const shown =
            v === null ? "None" : v === true ? "True" : v === false ? "False" : String(v);
          expect(pyFormatMap(`${a}{${k}}{${missing}}`, { [k]: v })).toBe(
            `${a}${shown}{${missing}}`,
          );
        },
      ),
    );
  });

  it("raises on positional fields and stray braces", () => {
    run(
      fc.property(plain, fc.constantFrom("{}", "{0}", "{12}", "}", "{", "{a", "{a!}"), (a, bad) => {
        expect(() => pyFormatMap(`${a}${bad}`, { a: 1 })).toThrow();
      }),
    );
  });

  it("applies a format spec to the {key} placeholder of a missing key", () => {
    run(
      fc.property(key, fc.integer({ min: 0, max: 20 }), (k, width) => {
        expect(pyFormatMap(`{${k}:>${width}}`, {})).toBe(`{${k}}`.padStart(width));
      }),
    );
  });
});
