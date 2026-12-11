// Ported from tests/unit/test_issue04_temporal_eval.py @ continuum 2.1.0 (fa2f7de)
// The evaluation classes only (07-WP7): TestEvaluatorJsonParsing and TestEvalCaseContextValidation.
// TestRagasThresholdConfigurable is 07-WP8; the other classes live in @shyftlabs/continuum-temporal and core.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { _ParseError, _parseJsonResponse, EvalCase } from "../../src/index.js";

// No "__proto__" key: JSON.parse makes it an own key, an object literal would not.
const key = fc.string().filter((k) => k !== "__proto__");
const judgeReply = fc.record({
  score: fc.double({ min: 0, max: 1, noNaN: true }),
  passed: fc.boolean(),
  reasoning: fc.string(),
});
const noBraces = fc.string().filter((s) => !s.includes("{") && !s.includes("}"));

describe("test_issue04_temporal_eval", () => {
  describe("TestEvaluatorJsonParsing", () => {
    it("test_valid_json_parses", () => {
      fc.assert(
        fc.property(judgeReply, (reply) => {
          expect(_parseJsonResponse(JSON.stringify(reply))).toEqual(reply);
        }),
      );
    });

    it("test_json_in_markdown_block", () => {
      fc.assert(
        fc.property(noBraces, judgeReply, noBraces, (before, reply, after) => {
          const text = `${before}\n${JSON.stringify(reply)}\n${after}`;
          expect(_parseJsonResponse(text).score).toBe(reply.score);
        }),
      );
    });

    it("test_invalid_json_raises_parse_error", () => {
      fc.assert(
        fc.property(noBraces, (text) => {
          expect(() => _parseJsonResponse(text)).toThrow(_ParseError);
          expect(() => _parseJsonResponse(text)).toThrow(/Could not extract valid JSON/);
        }),
      );
    });

    it("test_empty_string_raises_parse_error", () => {
      fc.assert(
        fc.property(fc.constantFrom("", " ", "\n\t", "　"), (text) => {
          expect(() => _parseJsonResponse(text)).toThrow(_ParseError);
        }),
      );
    });
  });

  describe("TestEvalCaseContextValidation", () => {
    it("test_string_context_coerced_to_list", () => {
      fc.assert(
        fc.property(fc.string(), fc.string(), (input, context) => {
          expect(new EvalCase({ input_text: input, context }).context).toEqual([context]);
        }),
      );
    });

    it("test_list_context_accepted", () => {
      fc.assert(
        fc.property(fc.array(fc.string()), (context) => {
          expect(new EvalCase({ input_text: "test", context }).context).toEqual(context);
        }),
      );
    });

    it("test_invalid_context_raises", () => {
      const notListOrStr = fc.oneof(
        fc.integer(),
        fc.boolean(),
        fc.constant(null),
        fc.dictionary(key, fc.string()),
      );
      fc.assert(
        fc.property(notListOrStr, (context) => {
          expect(
            () => new EvalCase({ input_text: "test", context: context as unknown as string[] }),
          ).toThrow(TypeError);
          expect(
            () => new EvalCase({ input_text: "test", context: context as unknown as string[] }),
          ).toThrow(/must be a list/);
        }),
      );
    });
  });
});
