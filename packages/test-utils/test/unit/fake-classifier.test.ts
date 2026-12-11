import { BinaryQuestion, ChoiceQuestion, ScoreQuestion } from "@shyftlabs/continuum-system-one";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type QuestionKind,
  SystemOneCapabilityError,
  type SystemOneQuestion,
} from "../../src/pending.js";
import { defaultAnswer, FakeClassifier } from "../../src/system-one/fake-classifier.js";

const instructions = "Pick";
const question: fc.Arbitrary<SystemOneQuestion> = fc.oneof(
  fc.constant(new BinaryQuestion({ instructions })),
  fc
    .uniqueArray(fc.stringMatching(/^[a-z]{1,6}$/), { minLength: 2, maxLength: 8 })
    .map(
      (labels) =>
        new ChoiceQuestion({ instructions, labels: new Map(labels.map((l) => [l, null])) }),
    ),
  fc
    .integer({ min: 2, max: 10 })
    .map(
      (n) => new ScoreQuestion({ instructions, levels: Array.from({ length: n }, (_, i) => i) }),
    ),
);
const questions = fc.dictionary(fc.stringMatching(/^q[0-9]{1,3}$/), question, { minKeys: 1 });

describe("FakeClassifier", () => {
  it("default answers use Python's exact arithmetic", () => {
    fc.assert(
      fc.property(question, (q) => {
        const d = defaultAnswer("q", q);
        if (q.kind === "binary") expect(d).toEqual({ true: 0.8, false: 0.2 });
        else if (q.kind === "choice") {
          const [first, ...rest] = q.labels.keys();
          const r = d as Record<string, unknown>;
          expect(r[first!]).toBe(0.6);
          for (const l of rest) expect(r[l]).toBe(0.4 / (q.labels.size - 1));
        } else {
          expect(Object.keys(d)).toEqual(q.levels.map(String));
          for (const p of Object.values(d)) expect(p).toBe(1.0 / q.levels.length);
        }
      }),
    );
  });

  it("answers every question, records calls and stamps model/usage/raw confidence", async () => {
    await fc.assert(
      fc.asyncProperty(
        questions,
        fc.option(fc.double({ min: 0, max: 1, noNaN: true }), { nil: null }),
        async (qs, rc) => {
          const c = new FakeClassifier({ rawConfidence: rc, usage: { tokens: 3 }, model: "m" });
          const res = await c.classify("state", qs);
          expect(Object.keys(res.distributions)).toEqual(Object.keys(qs));
          expect(res.raw_confidence).toEqual(
            rc === null ? {} : Object.fromEntries(Object.keys(qs).map((k) => [k, rc])),
          );
          expect(res).toMatchObject({ model: "m", usage: { tokens: 3 } });
          expect(c.calls).toEqual([["state", qs]]);
        },
      ),
    );
  });

  it("raises SystemOneCapabilityError for an undeclared kind", async () => {
    await fc.assert(
      fc.asyncProperty(
        questions,
        fc.subarray<QuestionKind>(["binary", "choice", "score"]),
        async (qs, kinds) => {
          const c = new FakeClassifier({ kinds });
          const missing = Object.values(qs).some((q) => !kinds.includes(q.kind));
          const p = c.classify(null, qs);
          if (missing) await expect(p).rejects.toThrow(SystemOneCapabilityError);
          else await expect(p).resolves.toBeDefined();
        },
      ),
    );
  });

  it("matches Python's ZeroDivisionError for a one-label choice or a zero-level score", () => {
    // Real questions refuse these shapes, so hand the fake bare objects as Python duck typing does.
    const choice = {
      kind: "choice",
      labels: new Map([["only", null]]),
    } as unknown as SystemOneQuestion;
    const score = { kind: "score", levels: [] } as unknown as SystemOneQuestion;
    expect(() => defaultAnswer("q", choice)).toThrow(RangeError);
    expect(() => defaultAnswer("q", score)).toThrow(RangeError);
  });
});
