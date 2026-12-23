// TS-only: the tolerant partial-JSON parser on generated documents and every prefix of them.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseJsonPrefix, parsePartialJson } from "../../src/partial-json.js";

/** JSON values that survive a JSON round trip unchanged (no -0). */
const json = fc.jsonValue().map((v) => JSON.parse(JSON.stringify(v)) as unknown);
const indent = fc.constantFrom(undefined, 0, 2, "\t");

/** Whether `partial` could grow into `full`: same scalars, a string prefix, object/array subsets. */
function grows(partial: unknown, full: unknown): boolean {
  if (typeof partial === "string" && typeof full === "string") return full.startsWith(partial);
  if (Array.isArray(partial)) {
    if (!Array.isArray(full) || partial.length > full.length) return false;
    // Every item but the last is complete; the last may still be growing.
    return partial.every((v, i) =>
      i < partial.length - 1 ? JSON.stringify(v) === JSON.stringify(full[i]) : grows(v, full[i]),
    );
  }
  if (partial !== null && typeof partial === "object") {
    if (full === null || typeof full !== "object" || Array.isArray(full)) return false;
    const f = full as Record<string, unknown>;
    return Object.entries(partial).every(([k, v]) => Object.hasOwn(f, k) && grows(v, f[k]));
  }
  return partial === full;
}

describe("parsePartialJson (TS-only)", () => {
  it("parses every prefix of a JSON document without throwing, and the full text to the value", () => {
    fc.assert(
      fc.property(json, indent, (value, space) => {
        const text = JSON.stringify(value, null, space);
        for (let i = 0; i < text.length; i++) parsePartialJson(text.slice(0, i));
        expect(parsePartialJson(text)).toEqual(value);
      }),
      { numRuns: 300 },
    );
  });

  it("each prefix of an object or array document parses to a partial of the full value", () => {
    const container = json.filter((v) => v !== null && typeof v === "object");
    fc.assert(
      fc.property(container, indent, (value, space) => {
        const text = JSON.stringify(value, null, space);
        for (let i = 0; i <= text.length; i++) {
          const partial = parsePartialJson(text.slice(0, i));
          if (partial !== undefined) expect(grows(partial, value), text.slice(0, i)).toBe(true);
        }
      }),
      { numRuns: 200 },
    );
  });

  it("ignores text after a complete value and never throws on arbitrary text", () => {
    fc.assert(
      fc.property(json, fc.string(), (value, tail) => {
        expect(parsePartialJson(`${JSON.stringify(value)} ${tail}`)).toEqual(value);
        parsePartialJson(tail);
      }),
    );
  });

  it("keeps a __proto__ key as an own property, as JSON.parse does", () => {
    fc.assert(
      fc.property(json, (v) => {
        const text = JSON.stringify({ ["__proto__"]: v });
        const parsed = parsePartialJson(text) as Record<string, unknown>;
        expect(Object.hasOwn(parsed, "__proto__")).toBe(true);
        expect(parsed).toEqual(JSON.parse(text));
      }),
      { numRuns: 30 },
    );
  });

  it("is complete only at the end of a container or string document", () => {
    const doc = json.filter((v) => typeof v === "string" || (v !== null && typeof v === "object"));
    fc.assert(
      fc.property(doc, indent, (value, space) => {
        const text = JSON.stringify(value, null, space);
        for (let i = 0; i < text.length; i++)
          expect(parseJsonPrefix(text.slice(0, i)).complete).toBe(false);
        expect(parseJsonPrefix(text)).toEqual({ value, complete: true });
      }),
      { numRuns: 200 },
    );
  });

  it("deep nesting never overflows the stack; it is cut off at 512 levels, never complete", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 513, max: 200_000 }),
        fc.constantFrom("[", '{"a":'),
        fc.boolean(),
        (depth, open, closed) => {
          const close = open === "[" ? "]" : "}";
          const text = `${open.repeat(depth)}1${closed ? close.repeat(depth) : ""}`;
          const { value, complete } = parseJsonPrefix(text);
          expect(complete).toBe(false);
          let levels = 0;
          for (let v = value; v !== null && typeof v === "object"; levels++) {
            v = Array.isArray(v) ? v[0] : (v as Record<string, unknown>).a;
          }
          expect(levels).toBe(512);
        },
      ),
      { numRuns: 10 },
    );
    const full = `${"[".repeat(512)}1${"]".repeat(512)}`;
    expect(parseJsonPrefix(full)).toEqual({ value: JSON.parse(full), complete: true });
  });

  it("hostile scalars: huge numbers, split escapes, lone surrogates, partial literals", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^-?[1-9]\d{0,400}(\.\d{1,50})?([eE][+-]?\d{1,4})?$/), (n) => {
        expect(parsePartialJson(n)).toBe(JSON.parse(n));
        expect(parsePartialJson(`[${n}]`)).toEqual([JSON.parse(n)]);
        expect(parsePartialJson(`[${n}`)).toEqual([]); // may still grow
      }),
      { numRuns: 100 },
    );
    expect(parsePartialJson('"ab\\u12')).toBe("ab");
    expect(parsePartialJson('"ab\\u12zz"')).toBe("ab");
    expect(parsePartialJson('"ab\\')).toBe("ab");
    expect(parsePartialJson('"a\\x"')).toBe("a");
    expect(parsePartialJson('"\\ud83')).toBe("");
    expect(parsePartialJson('"\\ud83d')).toBe("\ud83d"); // a lone surrogate until its pair arrives
    expect(parsePartialJson('"\\ud83d"')).toBe("\ud83d");
    expect(parsePartialJson('"\\ud83d\\ude00"')).toBe("😀");
    expect(parsePartialJson('{"a":"\\n\\t\\b\\f\\r\\/\\""}')).toEqual({ a: '\n\t\b\f\r/"' });
    for (const t of ["", " ", "-", "t", "tru", "nul", "fals", "1.", "1e", "1e+", "-0.", "x", "}"]) {
      expect(parsePartialJson(t)).toBeUndefined();
    }
    expect(parsePartialJson("1.")).toBeUndefined();
    expect(parsePartialJson('{"a":1.')).toEqual({});
    expect(parsePartialJson('{"a":tru')).toEqual({});
    expect(parsePartialJson('{"a":true')).toEqual({ a: true });
    expect(parsePartialJson('{"a" 1}')).toEqual({});
    expect(parsePartialJson('{"a":1 "b":2}')).toEqual({ a: 1 });
    expect(parsePartialJson("[1 2]")).toEqual([1]);
    expect(parsePartialJson("{1:2}")).toEqual({});
  });

  it("tolerates trailing commas, ignores what follows the first value, skips no leading garbage", () => {
    expect(parsePartialJson('{"a":1,}')).toEqual({ a: 1 });
    expect(parsePartialJson("[1,2,]")).toEqual([1, 2]);
    expect(parsePartialJson('{"a":1}{"b":2}')).toEqual({ a: 1 });
    expect(parsePartialJson('garbage {"a":1}')).toBeUndefined();
    expect(parsePartialJson('  \n\t"top"')).toBe("top");
    expect(parsePartialJson('"open')).toBe("open");
    expect(parseJsonPrefix('"open')).toEqual({ value: "open", complete: false });
    expect(parseJsonPrefix("12")).toEqual({ value: 12, complete: true });
  });

  it("never pollutes Object.prototype, whatever the keys", () => {
    const keys = fc.constantFrom(
      "__proto__",
      "constructor",
      "prototype",
      "toString",
      "hasOwnProperty",
    );
    fc.assert(
      fc.property(fc.array(fc.tuple(keys, json), { maxLength: 4 }), fc.nat(), (pairs, cutAt) => {
        const text = `{${pairs.map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify({ [k]: v, polluted: true })}`).join(",")}}`;
        for (const t of [text, text.slice(0, cutAt % (text.length + 1))]) {
          const parsed = parsePartialJson(t);
          expect(({} as Record<string, unknown>).polluted).toBeUndefined();
          if (parsed && typeof parsed === "object") {
            expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
          }
        }
        expect(parsePartialJson(text)).toEqual(JSON.parse(text));
      }),
      { numRuns: 100 },
    );
  });
});
