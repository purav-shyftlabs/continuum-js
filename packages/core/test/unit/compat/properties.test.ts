// Property tests for the pycompat helpers (complementing the Python golden vectors).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  compareCodePoints,
  fnmatch,
  printf,
  pyFixed,
  pyFloatRepr,
  pyIsoformat,
  pyJsonDumps,
  pyLen,
  pyRepr,
  pyRound,
  pySlice,
  pyStrip,
} from "../../../src/index.js";

const PY_WS = [..."\t\n\x0b\x0c\r\x1c\x1d\x1e\x1f \x85\xa0        　"];
const text = fc.string({ unit: "binary" }); // includes astral code points
const json = fc.jsonValue({ noUnicodeString: false }).filter((v) => !hasIntegralFloat(v));

function hasIntegralFloat(v: unknown): boolean {
  if (typeof v === "number") return Object.is(v, -0);
  if (Array.isArray(v)) return v.some(hasIntegralFloat);
  if (v && typeof v === "object") return Object.values(v).some(hasIntegralFloat);
  return false;
}

describe("pyLen / pySlice", () => {
  it("pyLen counts code points", () => {
    fc.assert(fc.property(text, (s) => pyLen(s) === Array.from(s).length));
  });

  it("pySlice agrees with Array.slice on code points for non-negative bounds", () => {
    fc.assert(
      fc.property(text, fc.nat(40), fc.nat(40), (s, a, b) => {
        expect(pySlice(s, a, b)).toBe(Array.from(s).slice(a, b).join(""));
      }),
    );
  });

  it("negative bounds count from the end", () => {
    fc.assert(
      fc.property(text, fc.integer({ min: -40, max: -1 }), (s, k) => {
        const n = pyLen(s);
        expect(pySlice(s, k)).toBe(pySlice(s, Math.max(0, n + k)));
      }),
    );
  });
});

describe("pyStrip", () => {
  it("removes exactly the Python whitespace at both ends", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...PY_WS)),
        text,
        fc.array(fc.constantFrom(...PY_WS)),
        (l, s, r) => {
          const core = pyStrip(s);
          expect(pyStrip(l.join("") + core + r.join(""))).toBe(core);
          expect(pyStrip(core)).toBe(core);
          if (core) {
            expect(PY_WS).not.toContain(Array.from(core)[0]);
            expect(PY_WS).not.toContain(Array.from(core).at(-1));
          }
        },
      ),
    );
  });

  it("keeps U+FEFF and U+200B, which JS trim() treats differently", () => {
    fc.assert(
      fc.property(fc.constantFrom("﻿", "​"), text, (z, s) => {
        expect(pyStrip(`${z}${s}${z}`).startsWith(z)).toBe(true);
      }),
    );
  });
});

describe("pyJsonDumps", () => {
  it("round-trips through JSON.parse", () => {
    fc.assert(
      fc.property(json, fc.boolean(), fc.boolean(), (v, sortKeys, ensureAscii) => {
        expect(JSON.parse(pyJsonDumps(v, { sortKeys, ensureAscii }))).toEqual(v);
      }),
    );
  });

  it("ensure_ascii output is printable ASCII", () => {
    fc.assert(fc.property(json, (v) => /^[ -~]*$/.test(pyJsonDumps(v))));
  });

  it("sort_keys orders keys by code point", () => {
    fc.assert(
      fc.property(fc.dictionary(text, fc.integer()), (d) => {
        const keys = Object.keys(JSON.parse(pyJsonDumps(d, { sortKeys: true })));
        expect(keys).toEqual([...Object.keys(d)].sort(compareCodePoints));
      }),
    );
  });

  it("raises on circular references and calls default for unknown types", () => {
    fc.assert(
      fc.property(fc.date({ noInvalidDate: true }), (d) => {
        expect(() => pyJsonDumps({ d })).toThrow(TypeError);
        expect(pyJsonDumps({ d }, { default: () => "x" })).toBe('{"d": "x"}');
        const loop: Record<string, unknown> = { d };
        loop.self = loop;
        expect(() => pyJsonDumps(loop, { default: String })).toThrow("Circular reference detected");
      }),
    );
  });
});

describe("pyRepr / pyFloatRepr", () => {
  it("float repr round-trips and uses Python's exponent layout", () => {
    fc.assert(
      fc.property(fc.double({ noNaN: true, noDefaultInfinity: true }), (x) => {
        const r = pyFloatRepr(x);
        expect(Object.is(Number(r), x)).toBe(true);
        expect(r).toMatch(/^-?(\d+\.\d+|\d(\.\d+)?e[+-]\d{2,3})$/);
      }),
    );
  });

  it("string repr is quoted and printable-ASCII safe for ASCII input", () => {
    fc.assert(
      fc.property(fc.string(), (s) => {
        const r = pyRepr(s);
        expect([`'`, `"`]).toContain(r[0]);
        expect(r.at(-1)).toBe(r[0]);
        expect(r).toMatch(/^[ -~]*$/);
      }),
    );
  });

  it("guards recursive containers like Python", () => {
    fc.assert(
      fc.property(fc.string(), (k) => {
        const d: Record<string, unknown> = {};
        Object.defineProperty(d, k, { value: d, enumerable: true }); // `d[k] =` breaks on "__proto__"
        expect(pyRepr(d)).toBe(`{${pyRepr(k)}: {...}}`);
      }),
    );
  });
});

describe("pyRound / pyFixed", () => {
  it("is within half a unit of the last digit and agrees with toFixed off exact ties", () => {
    fc.assert(
      fc.property(
        fc.double({ min: -1e12, max: 1e12, noNaN: true }),
        fc.integer({ min: 0, max: 8 }),
        (x, n) => {
          expect(Math.abs(pyRound(x, n) - x)).toBeLessThanOrEqual(
            0.5 * 10 ** -n * (1 + 1e-9) + Math.abs(x) * 1e-15,
          );
          const tie = Number.isInteger(x * 2 ** (n + 1)) && !Number.isInteger(x * 2 ** n);
          if (!tie && !Object.is(x, -0)) expect(pyFixed(x, n)).toBe(x.toFixed(n));
        },
      ),
    );
  });

  it("rounds exact ties to even", () => {
    fc.assert(
      fc.property(fc.integer({ min: -1e6, max: 1e6 }), fc.integer({ min: 0, max: 6 }), (k, n) => {
        const x = (2 * k + 1) / 2 ** (n + 1);
        const last = Number(pyFixed(x, n).replace(/\D/g, "").at(-1));
        expect(last % 2).toBe(0);
      }),
    );
  });
});

describe("pyIsoformat", () => {
  it("parses back to the same instant and omits a zero fraction", () => {
    fc.assert(
      fc.property(fc.integer({ min: -2e15, max: 8e15 }), (us) => {
        const s = pyIsoformat(us);
        expect(Date.parse(s)).toBe(Math.floor(us / 1000));
        expect(s.endsWith("+00:00")).toBe(true);
        expect(s.includes(".")).toBe(((us % 1e6) + 1e6) % 1e6 !== 0);
      }),
    );
  });
});

describe("printf", () => {
  it("leaves the message untouched without args", () => {
    fc.assert(fc.property(fc.string(), (s) => printf(s, []) === s));
  });

  it("%s of strings concatenates and argument-count mismatches never throw", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.string().map((s) => s.replaceAll("%", "")),
          { minLength: 1 },
        ),
        (parts) => {
          expect(printf(parts.map(() => "%s").join(""), parts)).toBe(parts.join(""));
          expect(printf("%s", [...parts, "extra"])).toBe("%s <format error>");
        },
      ),
    );
  });
});

describe("fnmatch", () => {
  const lit = fc.string({ unit: "binary" }).map((s) => s.replace(/[*?[]/g, ""));
  type Tok = { pat: string; gen: fc.Arbitrary<string> };
  const tok: fc.Arbitrary<Tok> = fc.oneof(
    lit.map((s) => ({ pat: s, gen: fc.constant(s) })),
    fc.constant({ pat: "?", gen: fc.string({ unit: "binary", minLength: 1, maxLength: 1 }) }),
    fc.constant({ pat: "*", gen: fc.string({ unit: "binary" }) }),
    fc.constantFrom("a", "/", "é").map((c) => ({ pat: `[${c}x]`, gen: fc.constantFrom(c, "x") })),
  );

  it("a name built from the pattern always matches (and * crosses /)", () => {
    fc.assert(
      fc.property(
        fc
          .array(tok, { maxLength: 6 })
          .chain((ts) =>
            fc.tuple(fc.constant(ts.map((t) => t.pat).join("")), fc.tuple(...ts.map((t) => t.gen))),
          ),
        ([pat, pieces]) => {
          expect(fnmatch(pieces.join(""), pat)).toBe(true);
        },
      ),
    );
  });

  it("a pattern without metacharacters matches only itself", () => {
    fc.assert(fc.property(lit, lit, (a, b) => fnmatch(a, b) === (a === b)));
  });
});
