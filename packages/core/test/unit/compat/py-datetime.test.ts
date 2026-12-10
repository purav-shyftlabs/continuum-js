// TS-only: PyDateTime (datetime.fromisoformat / isoformat) and pyDeepEqual invariants (02-WP1). The
// golden vectors from Python are conformance/fixtures/trace/isoformat.json.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { PyDateTime, pyDeepEqual, pyIsoformat } from "../../../src/index.js";

const fields = fc.record({
  year: fc.integer({ min: 1, max: 9999 }),
  month: fc.integer({ min: 1, max: 12 }),
  day: fc.integer({ min: 1, max: 28 }),
  hour: fc.integer({ min: 0, max: 23 }),
  minute: fc.integer({ min: 0, max: 59 }),
  second: fc.integer({ min: 0, max: 59 }),
  micro: fc.integer({ min: 0, max: 999_999 }),
  offset: fc.option(fc.integer({ min: -86_399, max: 86_399 })),
});

type Fields = typeof fields extends fc.Arbitrary<infer T> ? T : never;
const make = (f: Fields): PyDateTime =>
  new PyDateTime(f.year, f.month, f.day, f.hour, f.minute, f.second, f.micro, f.offset);

describe("PyDateTime", () => {
  it("fromisoformat(isoformat()) is the identity", () => {
    fc.assert(
      fc.property(fields, (f) => {
        const s = make(f).isoformat();
        expect(PyDateTime.fromisoformat(s).isoformat()).toBe(s);
        expect(PyDateTime.fromisoformat(s)).toEqual(make(f));
      }),
    );
  });

  it("a UTC Date matches pyIsoformat and toDate returns the instant", () => {
    fc.assert(
      fc.property(
        fc.date({ min: new Date(0), max: new Date(2 ** 42), noInvalidDate: true }),
        (d) => {
          const p = PyDateTime.fromDate(d);
          expect(p.isoformat()).toBe(pyIsoformat(d.getTime() * 1000));
          expect(p.toDate().getTime()).toBe(d.getTime());
        },
      ),
    );
  });

  it("toDate subtracts the UTC offset", () => {
    fc.assert(
      fc.property(fields, (f) => {
        const utc = make({ ...f, offset: 0 })
          .toDate()
          .getTime();
        expect(make(f).toDate().getTime()).toBe(utc - (f.offset ?? 0) * 1000);
      }),
    );
  });

  it("rejects what is not an ISO date with Python's ValueError text", () => {
    fc.assert(
      fc.property(
        fc.string().filter((s) => !/^\d{4}-\d{2}-\d{2}/.test(s)),
        (s) => {
          expect(() => PyDateTime.fromisoformat(s)).toThrow(
            expect.objectContaining({
              name: "ValueError",
              message: expect.stringContaining("Invalid isoformat string: "),
            }),
          );
        },
      ),
    );
  });
});

describe("pyDeepEqual", () => {
  it("is reflexive on copies and ignores dict key order", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (v) => {
        expect(pyDeepEqual(v, structuredClone(v))).toBe(true);
        const reversed = JSON.parse(JSON.stringify(v), (_k, x) =>
          x && typeof x === "object" && !Array.isArray(x)
            ? Object.fromEntries(Object.entries(x).reverse())
            : x,
        );
        expect(pyDeepEqual(v, reversed)).toBe(true);
      }),
    );
  });

  it("agrees with JSON equality of key-sorted values", () => {
    const sorted = (v: unknown): string =>
      JSON.stringify(v, (_k, x) =>
        x && typeof x === "object" && !Array.isArray(x)
          ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)))
          : x,
      );
    fc.assert(
      fc.property(fc.jsonValue({ maxDepth: 2 }), fc.jsonValue({ maxDepth: 2 }), (a, b) => {
        expect(pyDeepEqual(a, b)).toBe(sorted(a) === sorted(b));
      }),
    );
  });
});
