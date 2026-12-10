// Ported from tests/unit/test_eval_source_type_guard.py @ continuum 2.1.0 (fa2f7de)
// Both Python modules (build_golden_dataset, generate_eval_dataset) carry the same guard; the TS
// scripts share one implementation, so each parametrised case runs against it under both ids.
import { describe, expect, it } from "vitest";
import {
  _requireKnownSourceType,
  ALLOWED_SOURCE_TYPES,
  SAMPLE_TARGETS,
} from "../../../src/scripts-shared/source-types.js";

const EXPECTED = new Set([
  "irc",
  "treasury_reg",
  "tax_court",
  "appellate",
  "scotus",
  "fed_claims",
  "treaty",
]);
const MODULES = ["build_golden_dataset", "generate_eval_dataset"];
const HOSTILE = [
  "irc'; DROP TABLE tax_law_chunks; --",
  "irc' OR '1'='1",
  "unknown_source",
  "",
  "IRC", // case-sensitive: not in the allowlist
];

describe("TestSourceTypeGuard", () => {
  for (const mod of MODULES) {
    it(`test_known_types_pass_through[${mod}]`, () => {
      for (const st of ALLOWED_SOURCE_TYPES) expect(_requireKnownSourceType(st)).toBe(st);
    });

    for (const hostile of HOSTILE) {
      it(`test_hostile_or_unknown_rejected[${hostile}-${mod}]`, () => {
        expect(() => _requireKnownSourceType(hostile)).toThrow(/Unknown source_type/);
      });
    }

    it(`test_allowlist_is_nonempty_frozenset[${mod}]`, () => {
      expect(ALLOWED_SOURCE_TYPES).toBeInstanceOf(Set);
      expect(Object.isFrozen(SAMPLE_TARGETS)).toBe(true);
      expect(ALLOWED_SOURCE_TYPES).toEqual(EXPECTED);
    });
  }
});

describe("test_eval_source_type_guard", () => {
  it("test_build_golden_allowlist_matches_sample_targets", () => {
    // The allowlist is derived from the sampling targets, so the two can never drift apart.
    expect(ALLOWED_SOURCE_TYPES).toEqual(new Set(Object.keys(SAMPLE_TARGETS)));
  });
});
