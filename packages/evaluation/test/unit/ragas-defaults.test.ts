// Ported from tests/unit/test_issue04_temporal_eval.py @ continuum 2.1.0 (fa2f7de)
// TestRagasThresholdConfigurable only; the other classes are in parse.test.ts, @shyftlabs/continuum-temporal
// and core. deepeval is mocked: constructing the evaluator needs no API key.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { RagasEvaluator } from "../../src/ragas.js";

vi.mock("deepeval", () => import("./fake-deepeval.js"));

describe("test_issue04_temporal_eval", () => {
  describe("TestRagasThresholdConfigurable", () => {
    it("test_default_threshold", async () => {
      const evaluator = await RagasEvaluator.create();
      expect(evaluator.passThreshold).toBe(0.7);
      expect(evaluator.metricThresholds).toEqual({});
      fc.assert(
        fc.property(
          fc.double({ min: 0, max: 1, noNaN: true }),
          fc.dictionary(fc.string(), fc.double({ min: 0, max: 1, noNaN: true })),
          (passThreshold, metricThresholds) => {
            const e = new RagasEvaluator({ passThreshold, metricThresholds });
            expect(e.passThreshold).toBe(passThreshold);
            expect(e.metricThresholds).toBe(metricThresholds);
          },
        ),
      );
    });
  });
});
