// TS-only: pyJsonLoads keeps integers beyond 2**53 exactly through pyJsonDumps, pyRepr,
// JSON.stringify and pyDeepEqual. Golden vectors from Python: conformance/fixtures/pycompat/json-loads.json.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  isPlainObject,
  pyDeepEqual,
  pyJsonDumps,
  pyJsonLoads,
  pyRepr,
} from "../../../src/index.js";

// Unsafe integers elsewhere would (rightly) keep their digits too, unlike the JSON.parse baseline.
const safeJson = fc.jsonValue().filter((v) => !/\d{16}/.test(JSON.stringify(v)));

describe("pyJsonLoads", () => {
  it("round-trips any integer and matches JSON.parse elsewhere", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: -(10n ** 30n), max: 10n ** 30n }), safeJson, (n, v) => {
        const text = `{"n": ${n}, "v": ${JSON.stringify(v)}}`;
        const out = pyJsonLoads(text) as Record<string, unknown>;
        expect(pyJsonDumps(out)).toBe(
          pyJsonDumps(JSON.parse(text)).replace(/^\{"n": -?\d+/, `{"n": ${n}`),
        );
        expect(pyRepr(out.n)).toBe(String(n));
        expect(JSON.stringify(out.n)).toBe(String(n));
        expect(isPlainObject(out.n)).toBe(false);
        expect(pyDeepEqual(out, pyJsonLoads(text))).toBe(true);
      }),
    );
  });
});
