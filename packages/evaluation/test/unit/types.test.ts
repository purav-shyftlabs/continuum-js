// TS-only: EvalStatus/EvalCase/CriterionScore/EvalResult invariants (spec 07 §3.7). The Python
// byte shapes are checked against generated fixtures in conformance/fixtures/evaluation.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CriterionScore, EvalCase, EvalResult, EvalStatus } from "../../src/index.js";

const key = fc.string().filter((k) => k !== "__proto__");
const unit = fc.double({ min: 0, max: 1, noNaN: true });
const score = fc
  .record({ criterion: fc.string(), score: unit, passed: fc.boolean(), reasoning: fc.string() })
  .map((s) => new CriterionScore(s));
const ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{6})?\+00:00$/;

describe("EvalStatus", () => {
  it("has the Python values", () => {
    expect(Object.values(EvalStatus)).toEqual(["passed", "failed", "skipped", "error"]);
  });
});

describe("EvalCase", () => {
  it("defaults and a case_<hex12> id", () => {
    fc.assert(
      fc.property(fc.string(), (input) => {
        const c = new EvalCase({ input_text: input });
        expect(c.toDict()).toEqual({
          case_id: c.case_id,
          input_text: input,
          expected_output: null,
          context: [],
          metadata: {},
        });
        expect(c.case_id).toMatch(/^case_[0-9a-f]{12}$/);
      }),
    );
  });

  it("fromDict(toDict()) round-trips, keys in Python order", () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.option(fc.string()),
        fc.array(fc.string()),
        fc.dictionary(key, fc.jsonValue()),
        (input, expected, context, metadata) => {
          const c = new EvalCase({
            input_text: input,
            expected_output: expected,
            context,
            metadata,
          });
          const d = EvalCase.fromDict(c.toDict()).toDict();
          expect(d).toEqual(c.toDict());
          expect(Object.keys(d)).toEqual([
            "case_id",
            "input_text",
            "expected_output",
            "context",
            "metadata",
          ]);
        },
      ),
    );
  });

  it("fromDict of a non-dict raises like Python's AttributeError", () => {
    expect(() => EvalCase.fromDict([1])).toThrow("'list' object has no attribute 'get'");
    expect(() => EvalCase.fromDict(null)).toThrow("'NoneType' object has no attribute 'get'");
  });
});

describe("EvalResult", () => {
  it("computeOverall overwrites every passed with score >= threshold", () => {
    fc.assert(
      fc.property(fc.array(score, { minLength: 1 }), unit, (scores, threshold) => {
        const r = new EvalResult({ scores });
        r.computeOverall(threshold);
        for (const s of r.scores) expect(s.passed).toBe(s.score >= threshold);
        expect(r.overall_passed).toBe(scores.every((s) => s.score >= threshold));
        expect(r.status).toBe(r.overall_passed ? EvalStatus.PASSED : EvalStatus.FAILED);
        const mean = scores.reduce((a, s) => a + s.score, 0) / scores.length;
        expect(r.overall_score).toBeCloseTo(mean, 12);
      }),
    );
  });

  it("computeOverall defaults the threshold to 0.7", () => {
    fc.assert(
      fc.property(fc.array(score, { minLength: 1 }), (scores) => {
        const r = new EvalResult({ scores });
        r.computeOverall();
        for (const s of r.scores) expect(s.passed).toBe(s.score >= 0.7);
      }),
    );
  });

  it("computeOverall without scores is SKIPPED with no overall score", () => {
    fc.assert(
      fc.property(fc.constantFrom(...Object.values(EvalStatus)), unit, (status, overall) => {
        const r = new EvalResult({ status, overall_score: overall, overall_passed: true });
        r.computeOverall();
        expect([r.overall_score, r.overall_passed, r.status]).toEqual([null, false, "skipped"]);
      }),
    );
  });

  it("toDict drops underscore metadata and writes created_at as Python isoformat", () => {
    fc.assert(
      fc.property(
        fc.dictionary(key, fc.jsonValue()),
        fc.date({ min: new Date(0), max: new Date(4e12), noInvalidDate: true }),
        (metadata, created) => {
          const d = new EvalResult({ metadata, created_at: created }).toDict();
          const kept = Object.keys(metadata).filter((k) => !k.startsWith("_"));
          expect(Object.keys(d.metadata as object)).toEqual(kept);
          expect(d.created_at).toMatch(ISO_UTC);
          expect(Date.parse(d.created_at as string)).toBe(created.getTime());
        },
      ),
    );
  });

  it("toDict keys in Python order and defaults", () => {
    const d = new EvalResult().toDict();
    expect(Object.keys(d)).toEqual([
      "case_id",
      "evaluator_name",
      "overall_score",
      "overall_passed",
      "status",
      "scores",
      "agent_response",
      "latency_ms",
      "langfuse_trace_id",
      "created_at",
      "metadata",
    ]);
    expect(d).toMatchObject({
      case_id: "",
      evaluator_name: "",
      overall_score: null,
      overall_passed: false,
      status: "skipped",
      scores: [],
      agent_response: "",
      latency_ms: 0,
      langfuse_trace_id: null,
      metadata: {},
    });
  });

  it("fromDict(toDict()) round-trips except created_at", () => {
    fc.assert(
      fc.property(
        fc.array(score),
        unit,
        fc.string(),
        fc.nat(),
        fc.option(fc.string()),
        (scores, threshold, name, latency, traceId) => {
          const r = new EvalResult({
            scores,
            evaluator_name: name,
            latency_ms: latency,
            langfuse_trace_id: traceId,
            created_at: new Date(0),
          });
          r.computeOverall(threshold);
          const { created_at: a, ...before } = r.toDict();
          const { created_at: b, ...after } = EvalResult.fromDict(r.toDict()).toDict();
          expect(after).toEqual(before);
          expect(b).not.toBe(a); // a new timestamp, as Python
        },
      ),
    );
  });

  it("fromDict rejects an unknown status like EvalStatus(value)", () => {
    expect(() => EvalResult.fromDict({ status: "bogus" })).toThrow(
      "'bogus' is not a valid EvalStatus",
    );
    expect(() => EvalResult.fromDict({ status: null })).toThrow("None is not a valid EvalStatus");
    expect(() => EvalResult.fromDict({ scores: [{ score: 1, passed: true }] })).toThrow(
      "'criterion'",
    );
  });
});
