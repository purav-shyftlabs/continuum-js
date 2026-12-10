// Ported from tests/unit/llm/test_provider_matrix_structured_output.py @ continuum 2.1.0 (fa2f7de)
//
// Layer 1 (pure parse): every provider's characteristic way of returning the same object (Claude's
// prose and fences, Gemini's schema-name wrapper) recovers to the one valid object. A property
// re-checks it over generated objects and wrappers. The Executor and streaming layers port with
// 01-WP6.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { coerceAndValidate, defineOutputSchema } from "../../src/structured-output.js";

const Review = defineOutputSchema(
  "Review",
  z.object({ sentiment: z.string(), score: z.number(), summary: z.string() }),
);
const EXPECTED = { sentiment: "mixed", score: 0.75, summary: "nice but pricey" };
const INNER = '{"sentiment": "mixed", "score": 0.75, "summary": "nice but pricey"}';

const PROVIDER_SHAPES: [string, string][] = [
  ["openai_clean_json", INNER],
  ["anthropic_prose_wrapped", `Sure! Here is the analysis you asked for:\n${INNER}`],
  ["anthropic_markdown_fenced", `\`\`\`json\n${INNER}\n\`\`\``],
  ["gemini_schema_name_wrapper", `{"Review": ${INNER}}`],
  ["gemini_fenced_wrapper", `\`\`\`json\n{"Review": ${INNER}}\n\`\`\``],
  ["anthropic_trailing_prose", `${INNER}\nLet me know if you'd like anything else.`],
];

describe("TestParseRecoversEveryProviderShape", () => {
  it.each(PROVIDER_SHAPES)("test_coerce_recovers[%s]", (label, content) => {
    const [obj, err] = coerceAndValidate(content, Review);
    expect(err, label).toBeNull();
    expect(obj).toEqual(EXPECTED);
  });

  it("every provider shape recovers any generated object (TS-only)", () => {
    // Field text without fences or braces, which no recovery heuristic can tell from the wrapper.
    const field = fc.string().filter((s) => !/[`{}]/.test(s));
    const review = fc.record({
      sentiment: field,
      score: fc.double({ noNaN: true, noDefaultInfinity: true }),
      summary: field,
    });
    const shapes = [
      (j: string) => j,
      (j: string) => `Sure! Here is the analysis you asked for:\n${j}`,
      (j: string) => `\`\`\`json\n${j}\n\`\`\``,
      (j: string) => `{"Review": ${j}}`,
      (j: string) => `\`\`\`json\n{"Review": ${j}}\n\`\`\``,
      (j: string) => `${j}\nLet me know if you'd like anything else.`,
    ];
    fc.assert(
      fc.property(review, fc.constantFrom(...shapes), (r, shape) => {
        const json = JSON.stringify(r);
        const [obj, err] = coerceAndValidate(shape(json), Review);
        expect(err).toBeNull();
        expect(obj).toEqual(JSON.parse(json));
      }),
      { numRuns: 200 },
    );
  });
});
