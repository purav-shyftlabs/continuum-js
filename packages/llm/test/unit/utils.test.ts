// Ported from tests/unit/llm/test_utils.py @ continuum 2.1.0 (fa2f7de)
//
// supportsToolsWithJsonMode: Gemini/Vertex cannot combine tools with JSON mode. Model names are
// generated around the provider markers in any casing.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { supportsToolsWithJsonMode } from "../../src/index.js";

/** Model-ish names with no gemini / vertex substring. */
const plain = fc.stringMatching(/^[a-z0-9./_-]{0,20}$/).filter((s) => !/gemini|vertex/.test(s));
const randomCase = (s: string): fc.Arbitrary<string> =>
  fc
    .array(fc.boolean(), { minLength: s.length, maxLength: s.length })
    .map((up) => Array.from(s, (c, i) => (up[i] ? c.toUpperCase() : c)).join(""));

describe("test_utils", () => {
  describe("TestSupportsToolsWithJsonMode", () => {
    it("test_openai_supported", () => {
      expect(supportsToolsWithJsonMode("gpt-4o")).toBe(true);
      fc.assert(
        fc.property(plain, (m) => {
          expect(supportsToolsWithJsonMode(`gpt-${m}`)).toBe(true);
        }),
      );
    });

    it("test_gemini_not_supported", () => {
      fc.assert(
        fc.property(plain, randomCase("gemini"), plain, (a, g, b) => {
          expect(supportsToolsWithJsonMode(`${a}${g}${b}`)).toBe(false);
        }),
      );
    });

    it("test_vertex_not_supported", () => {
      fc.assert(
        fc.property(randomCase("vertex"), plain, (v, rest) => {
          expect(supportsToolsWithJsonMode(`${v}_ai/${rest}`)).toBe(false);
        }),
      );
    });

    it("test_custom_provider_gemini", () => {
      fc.assert(
        fc.property(
          plain,
          fc.constantFrom("gemini", "google", "vertex_ai").chain(randomCase),
          (m, p) => {
            expect(supportsToolsWithJsonMode(m, p)).toBe(false);
          },
        ),
      );
    });

    it("test_anthropic_supported", () => {
      fc.assert(
        fc.property(plain, fc.constantFrom(null, undefined, "anthropic", "openai", ""), (m, p) => {
          expect(supportsToolsWithJsonMode(`claude-${m}`, p)).toBe(true);
        }),
      );
    });
  });
});
