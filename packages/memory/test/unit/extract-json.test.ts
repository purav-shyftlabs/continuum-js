// TS-only: IntelligentMemoryClient._extractJson (spec 05 §5): the Python corpus (the recovery shapes
// the Python comments name plus generated JSON, fenced, wrapped and cut anywhere, run through the
// real _extract_json into conformance/fixtures/memory/intelligence/extract-json.json) gives the
// same value or error, and generated JSON obeys the parser's invariants.
import { readFileSync } from "node:fs";
import { pyDeepEqual } from "@shyftlabs/continuum-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { IntelligentMemoryClient, JsonDecodeError } from "../../src/index.js";

interface Case {
  id: string;
  input: { content: string };
  expected: unknown;
}
const corpus: Case[] = JSON.parse(
  readFileSync(
    new URL(
      "../../../../conformance/fixtures/memory/intelligence/extract-json.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const extract = IntelligentMemoryClient._extractJson;
const isError = (v: unknown): v is { error: string; message: string } =>
  v !== null &&
  typeof v === "object" &&
  !Array.isArray(v) &&
  Object.keys(v).join() === "error,message";

describe("the Python corpus", () => {
  it("has the recovery shapes and generated truncations", () => {
    expect(corpus.length).toBeGreaterThan(1000);
    expect(corpus.filter((c) => isError(c.expected)).length).toBeGreaterThan(100);
  });

  it.each(corpus)("$id", ({ input, expected }) => {
    if (isError(expected)) {
      expect(() => extract(input.content)).toThrow(JsonDecodeError);
      try {
        extract(input.content);
      } catch (e) {
        expect([(e as Error).name, (e as Error).message]).toEqual([
          expected.error,
          expected.message,
        ]);
      }
    } else {
      expect(pyDeepEqual(extract(input.content), expected)).toBe(true);
    }
  });
});

// JSON values whose text both parsers read the same way (no -0: JSON.stringify drops its sign).
const value = fc.jsonValue().map((v) => JSON.parse(JSON.stringify(v)) as unknown);
const fence = fc.constantFrom("```json\n", "```JSON ", "```\n", "```");
// Strings without brackets or quotes: the brace matching does not look inside strings.
const safe = fc.string({ unit: fc.constantFrom(..."abcXYZ 019_é中😀") });
const safeValue = fc.oneof(safe, fc.integer(), fc.boolean(), fc.constant(null));

describe("properties", () => {
  it("valid JSON parses directly, with or without fences and surrounding whitespace", () => {
    fc.assert(
      fc.property(value, fence, fc.constantFrom("", " ", "\n\t"), (v, open, ws) => {
        const text = JSON.stringify(v, null, 2);
        expect(pyDeepEqual(extract(ws + text + ws), v)).toBe(true);
        expect(pyDeepEqual(extract(`${ws}${open}${text}\n\`\`\`${ws}`), v)).toBe(true);
      }),
    );
  });

  it("an object in prose is found", () => {
    const prose = fc.string({ unit: fc.constantFrom(..."abc .:!\n") });
    const obj = fc.dictionary(safe, safeValue);
    fc.assert(
      fc.property(prose, obj, prose, (a, v, b) => {
        expect(pyDeepEqual(extract(`${a}${JSON.stringify(v)}${b}`), v)).toBe(true);
      }),
    );
  });

  it("an entity list cut inside an item keeps every complete item", () => {
    const item = fc.record({ name: safe, type: safe });
    fc.assert(
      fc.property(fc.array(item, { minLength: 1, maxLength: 5 }), safe, (items, partial) => {
        const text = `{"entities": [${items.map((i) => JSON.stringify(i)).join(", ")}, {"name": ${JSON.stringify(partial)}`;
        expect(extract(text)).toEqual({ entities: items });
      }),
    );
  });

  it("text with no brackets and no JSON raises JSONDecodeError", () => {
    const text = fc.string({ unit: fc.constantFrom(..."abcxyz .:!-\n") }).filter((s) => {
      try {
        JSON.parse(s);
        return false;
      } catch {
        return true;
      }
    });
    fc.assert(
      fc.property(text, (s) => {
        expect(() => extract(s)).toThrow("No valid JSON found: line 1 column 1 (char 0)");
      }),
    );
  });
});
