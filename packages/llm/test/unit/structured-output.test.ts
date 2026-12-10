// Ported from tests/unit/llm/test_structured_output.py @ continuum 2.1.0 (fa2f7de)
//
// The structured-output helper (pure, no LLM calls). The Pydantic `Review` model is a zod object
// named with defineOutputSchema; reviews are generated.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  coerceAndValidate,
  defineOutputSchema,
  schemaPrompt,
  toOpenaiResponseFormat,
} from "../../src/index.js";

const Review = defineOutputSchema(
  "Review",
  z.object({ sentiment: z.string(), score: z.number(), summary: z.string() }),
);
const review = fc.record({
  sentiment: fc.string(),
  // JSON has no -0: it reads back as 0.
  score: fc.double({ noNaN: true, noDefaultInfinity: true }).map((x) => x || 0),
  summary: fc.string(),
});
/** Prose with no braces or brackets, so the embedded object is the only JSON candidate. */
const prose = fc.string({ maxLength: 30 }).map((s) => s.replace(/[{}[\]`]/g, ""));

describe("test_structured_output", () => {
  describe("TestCoerceAndValidate", () => {
    it("test_clean_json", () => {
      fc.assert(
        fc.property(review, (r) => {
          const [obj, err] = coerceAndValidate(JSON.stringify(r), Review);
          expect(err).toBeNull();
          expect(obj).toEqual(r);
        }),
      );
    });

    it("test_markdown_fenced_json", () => {
      fc.assert(
        fc.property(
          review,
          fc.constantFrom("json", "", "javascript"),
          fc.constantFrom("\n", ""),
          (r, lang, nl) => {
            const [obj, err] = coerceAndValidate(
              `\`\`\`${lang}${nl}${JSON.stringify(r, null, 2)}\n\`\`\``,
              Review,
            );
            expect(err).toBeNull();
            expect(obj).toEqual(r);
          },
        ),
      );
    });

    it("test_json_embedded_in_prose", () => {
      fc.assert(
        fc.property(review, prose, prose, (r, before, after) => {
          const [obj, err] = coerceAndValidate(`${before} ${JSON.stringify(r)} ${after}`, Review);
          expect(err).toBeNull();
          expect(obj?.sentiment).toBe(r.sentiment);
        }),
      );
    });

    it("test_unwraps_schema_name_wrapper", () => {
      fc.assert(
        fc.property(review, (r) => {
          const [obj, err] = coerceAndValidate(JSON.stringify({ Review: r }), Review);
          expect(err).toBeNull();
          expect(obj).toEqual(r);
        }),
      );
    });

    it("test_wrong_shape_returns_error_not_raise", () => {
      fc.assert(
        fc.property(
          fc.dictionary(
            fc.string().filter((k) => !["sentiment", "score", "summary", "Review"].includes(k)),
            fc.string(),
          ),
          (other) => {
            const [obj, err] = coerceAndValidate(JSON.stringify({ review_summary: other }), Review);
            expect(obj).toBeNull();
            expect(err).toContain("did not match schema");
            expect(err?.startsWith("response did not match schema Review: ")).toBe(true);
          },
        ),
      );
    });

    it("test_not_json_returns_error", () => {
      fc.assert(
        fc.property(prose, (p) => {
          const [obj, err] = coerceAndValidate(`# Review\n**Sentiment:** ${p}x`, Review);
          expect(obj).toBeNull();
          expect(err).toContain("not valid JSON");
          expect(err?.startsWith("response is not valid JSON: ")).toBe(true);
        }),
      );
    });

    it("test_empty_content", () => {
      expect(coerceAndValidate("", Review)).toEqual([null, "empty content"]);
    });

    it("test_none_content", () => {
      expect(coerceAndValidate(null, Review)).toEqual([null, "empty content"]);
      expect(coerceAndValidate(undefined, Review)).toEqual([null, "empty content"]);
    });
  });

  describe("TestSchemaPrompt", () => {
    it("test_lists_all_field_names", () => {
      const prompt = schemaPrompt(Review);
      for (const field of ["sentiment", "score", "summary"]) expect(prompt).toContain(field);
    });

    it("test_instructs_json_only", () => {
      expect(schemaPrompt(Review)).toContain("JSON");
    });
  });

  describe("TestToOpenAIResponseFormat", () => {
    it("test_builds_json_schema_envelope", () => {
      const rf = toOpenaiResponseFormat(Review) as {
        type: string;
        json_schema: Record<string, unknown>;
      };
      expect(rf.type).toBe("json_schema");
      expect(rf.json_schema.name).toBe("Review");
      expect(rf.json_schema).toHaveProperty("schema");
    });
  });
});
