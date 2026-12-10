// SPIKE-2: construct the 8 deepeval metrics Continuum uses with Continuum's options, offline.
// Run: node construct-metrics.ts   (Node >= 22.18 / 24 strips the types)
import assert from "node:assert/strict";
import {
  AnswerRelevancyMetric,
  ContextualPrecisionMetric,
  ContextualRecallMetric,
  ContextualRelevancyMetric,
  FaithfulnessMetric,
  GEval,
  HallucinationMetric,
  ToxicityMetric,
} from "deepeval/metrics";
import { DeepEvalBaseLLM } from "deepeval/models";
import { LLMTestCase, SingleTurnParams } from "deepeval/test-case";

// A judge object keeps construction offline (a model string would also work; no call is made before measure()).
type Schema = { safeParse(v: unknown): { success: boolean; data?: unknown } };
class MockJudge extends DeepEvalBaseLLM {
  candidates: unknown[];
  constructor(candidates: unknown[]) {
    super("mock-judge");
    this.candidates = candidates;
  }
  getModelName() {
    return "mock-judge";
  }
  async generate<T>(_prompt: string, schema?: unknown) {
    // Return the first canned answer the requested zod schema accepts.
    for (const c of this.candidates) {
      const r = (schema as Schema | undefined)?.safeParse(c);
      if (!schema || r?.success) return { output: (schema ? r?.data : JSON.stringify(c)) as T, cost: 0 };
    }
    throw new Error("mock judge: no candidate fits the schema");
  }
}

const judge = new MockJudge([]);
const common = { threshold: 0.7, model: judge, includeReason: true, strictMode: false, showIndicator: false };

// Continuum's Python usage: positional names → camelCase options, LLMTestCaseParams → SingleTurnParams.
const metrics = [
  new AnswerRelevancyMetric(common),
  new FaithfulnessMetric(common),
  new ContextualPrecisionMetric(common),
  new ContextualRecallMetric(common),
  new ContextualRelevancyMetric(common),
  new HallucinationMetric(common),
  new ToxicityMetric(common),
  new GEval({
    name: "TaxAccuracy",
    criteria:
      "The response should accurately describe US federal tax law concepts, cite relevant IRC sections or case law, and avoid fabricating rules, thresholds, or holdings.",
    evaluationParams: [SingleTurnParams.INPUT, SingleTurnParams.ACTUAL_OUTPUT],
    threshold: 0.7,
    model: judge,
    strictMode: false,
  }),
];

const expectedNames = [
  "Answer Relevancy",
  "Faithfulness",
  "Contextual Precision",
  "Contextual Recall",
  "Contextual Relevancy",
  "Hallucination",
  "Toxicity",
  "TaxAccuracy [GEval]", // same as Python GEval.__name__
];
for (const [i, m] of metrics.entries()) {
  assert.equal(m.name, expectedNames[i]);
  assert.equal(m.threshold, 0.7);
  assert.equal(m.strictMode, false);
  assert.equal(typeof m.measure, "function");
  assert.equal(typeof m.isSuccessful, "function");
  console.log(`ok  ${m.constructor.name.padEnd(26)} name=${JSON.stringify(m.name)}`);
}

// Defaults when Continuum passes only threshold (Python: AnswerRelevancyMetric(threshold=0.7)).
const bare = new AnswerRelevancyMetric({ threshold: 0.7 });
assert.equal(bare.includeReason, true);
assert.equal(bare.strictMode, false);

// strict_mode forces threshold 1 in Python deepeval 4.x (all metrics, Toxicity/Hallucination included).
for (const M of [ToxicityMetric, HallucinationMetric, FaithfulnessMetric]) {
  assert.equal(new M({ strictMode: true, model: judge }).threshold, 1);
}

// measure() through the offline judge on generated verdict sets. Toxicity = share of non-toxic ("no")
// verdicts and success = score >= threshold: Python deepeval 4.x direction (1 = pass).
let seed = 42;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
for (let run = 0; run < 50; run++) {
  const n = 1 + Math.floor(rand() * 8);
  const verdicts = Array.from({ length: n }, () => ({ verdict: rand() < 0.5 ? "yes" : "no", reason: "r" }));
  const threshold = Math.round(rand() * 100) / 100;
  const yes = verdicts.filter((v) => v.verdict === "yes").length;
  const t = new ToxicityMetric({
    threshold,
    showIndicator: false, // Python passes DisplayConfig(show_indicator=False) to evaluate()
    model: new MockJudge([{ opinions: verdicts.map((_, i) => `op${i}`) }, { verdicts }, { reason: "mock" }]),
  });
  const score = await t.measure(new LLMTestCase({ input: "q", actualOutput: "a" }));
  assert.equal(score, (n - yes) / n);
  assert.equal(t.isSuccessful(), score >= threshold);
  assert.equal(t.reason, "mock");
}
console.log("ok  ToxicityMetric.measure() with an offline judge, 50 generated cases");

// Continuum builds LLMTestCase with retrieval_context only; HallucinationMetric needs `context`,
// so it fails on Continuum's test case in both languages.
await assert.rejects(
  new HallucinationMetric(common).measure(
    new LLMTestCase({ input: "q", actualOutput: "a", retrievalContext: ["c"] }),
  ),
);
console.log("ok  HallucinationMetric rejects a test case without `context` (as in Python)");
