// TS-only: pyJsonLoads `exactFloats` keeps integral floats as Python reads them (`1.0`, `1e+16`),
// so pyJsonDumps writes Python's bytes; pyDeepEqual compares exact numbers by value (`1 == 1.0`).
// Byte parity with Python for tool schemas: conformance/fixtures/tools/exact-numbers.json.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { pyDeepEqual, pyFloatRepr, pyJsonDumps, pyJsonLoads } from "../../../src/index.js";

// Float literals as a server may write them; Python's float() of each is the same double as Number().
const floatLiteral = fc.oneof(
  fc.bigInt({ min: -(10n ** 20n), max: 10n ** 20n }).map((n) => `${n}.0`),
  fc
    .tuple(fc.integer({ min: -999, max: 999 }), fc.integer({ min: -5, max: 300 }))
    .map(([m, e]) => `${m}e${e}`),
  fc.double({ noNaN: true, noDefaultInfinity: true }).map(String),
);

describe("pyJsonLoads exactFloats", () => {
  it("dumps every float literal as Python's json.dumps(json.loads(text))", () => {
    fc.assert(
      fc.property(floatLiteral, (literal) => {
        const value = Number(literal);
        const loaded = pyJsonLoads(`[${literal}]`, { exactFloats: true });
        // An int literal (String(5) is "5") stays a Python int; inf prints as json.dumps writes it.
        const isInt = /^-?\d+$/.test(literal);
        const python = isInt
          ? BigInt(literal).toString()
          : Number.isFinite(value)
            ? pyFloatRepr(value)
            : value > 0
              ? "Infinity"
              : "-Infinity";
        expect(pyJsonDumps(loaded)).toBe(`[${python}]`);
        // Python's int == float only when the double holds the int's digits exactly; String() of a
        // double at or above 2^53 can print digits that differ from it (25740745570662230).
        expect(pyDeepEqual(loaded, [value])).toBe(!isInt || BigInt(literal) === BigInt(value));
        // Default mode is unchanged: plain numbers, except ints keep their exact digits either way.
        expect(pyJsonLoads(`[${literal}]`)).toEqual(isInt ? loaded : [value]);
      }),
    );
  });

  it("compares exact ints and floats by value, as Python's == does", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: -(2n ** 70n), max: 2n ** 70n }), (n) => {
        const int = pyJsonLoads(`${n}`);
        const float = pyJsonLoads(`${n}.0`, { exactFloats: true });
        // int == float(int) in Python only when the double holds the int exactly.
        expect(pyDeepEqual(int, float)).toBe(BigInt(Number(n)) === n);
        expect(pyDeepEqual(float, Number(n))).toBe(true);
        expect(pyDeepEqual(int, `${n}`)).toBe(false);
      }),
    );
  });
});
