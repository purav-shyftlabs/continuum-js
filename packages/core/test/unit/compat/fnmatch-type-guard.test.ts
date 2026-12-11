// TS-only regression: Python's fnmatch raises TypeError on a non-str name or pattern
// (os.path.normcase -> os.fspath). Coercing one (Array.from(/x/) is []) made approval gates fail open.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { fnmatch, fnmatchRegExp, fnmatchTranslate } from "../../../src/compat/index.js";

const nonString = fc.oneof(
  fc.integer(),
  fc.double(),
  fc.boolean(),
  fc.constant(null),
  fc.constant(undefined),
  fc.string().map((s) => new RegExp(s.replace(/[^a-z]/g, ""))),
  fc.object(),
  fc.array(fc.string()),
);

describe("fnmatch type guard", () => {
  it("rejects a non-string pattern with TypeError", () => {
    fc.assert(
      fc.property(fc.string(), nonString, (name, pattern) => {
        const p = pattern as unknown as string;
        expect(() => fnmatch(name, p)).toThrow(TypeError);
        expect(() => fnmatchRegExp(p)).toThrow(TypeError);
        expect(() => fnmatchTranslate(p)).toThrow(TypeError);
      }),
    );
  });

  it("rejects a non-string name with TypeError", () => {
    fc.assert(
      fc.property(nonString, fc.string(), (name, pattern) => {
        expect(() => fnmatch(name as unknown as string, pattern)).toThrow(
          /^expected str, bytes or os\.PathLike object, not /,
        );
      }),
    );
  });

  it("names the JS type of the rejected value", () => {
    expect(() => fnmatch("transfer_funds", /transfer_.*/ as unknown as string)).toThrow(
      "expected str, bytes or os.PathLike object, not RegExp",
    );
  });
});
