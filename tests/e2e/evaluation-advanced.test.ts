// Ported from tests/e2e/test_evaluation_advanced.py @ continuum 2.1.0 (fa2f7de)
//
// The real LLM judge (settings.defaultLlmModel through the realLlmClient fixture, installed as the
// container's llmClient). Every test skips without the model's provider key (the fixture) or on a
// credential error.
import { type IContainer, setContainerLocator } from "@shyftlabs/continuum-core";
import { EvalCase, EvaluatorAgent } from "@shyftlabs/continuum-evaluation";
import { test as base, skipOnApiError } from "@shyftlabs/continuum-test-utils";
import { afterEach, describe, expect, type TestContext } from "vitest";

const test = base.extend<{ judgeLlm: undefined }>({
  judgeLlm: [
    async ({ realLlmClient }, use) => {
      setContainerLocator(() => ({ llmClient: realLlmClient }) as unknown as IContainer);
      await use(undefined);
    },
    { auto: true },
  ],
});
afterEach(() => setContainerLocator(null));

/** Run `fn`, skipping on a credential error (`@skip_on_api_error`). */
const live = (skip: TestContext["skip"], fn: () => Promise<void>) =>
  skipOnApiError(fn)({ skip } as unknown as TestContext);

const scoreOf = (r: { scores: { criterion: string; score: number }[] }, c: string): number =>
  r.scores.find((s) => s.criterion === c)?.score ?? Number.NaN;

describe("test_evaluation_advanced", () => {
  describe("TestMultiCriteriaEvaluation", () => {
    test("test_evaluator_scores_all_criteria", async ({ skip }) => {
      await live(skip, async () => {
        const evaluator = new EvaluatorAgent({
          name: "multi-judge",
          criteria: ["correctness", "conciseness", "helpfulness"],
          passThreshold: 0.5,
        });
        const c = new EvalCase({
          input_text: "What is the capital of Japan?",
          expected_output: "Tokyo",
        });
        const result = await evaluator.evaluate(
          c,
          "The capital of Japan is Tokyo. It's a vibrant city in East Asia.",
        );
        expect(result.scores).toHaveLength(3);
        const names = new Set(result.scores.map((s) => s.criterion));
        expect(names).toEqual(new Set(["correctness", "conciseness", "helpfulness"]));
        expect(scoreOf(result, "correctness")).toBeGreaterThanOrEqual(0.5);
        expect(result.overall_score).not.toBeNull();
        expect(result.overall_score).toBeGreaterThanOrEqual(0);
        expect(result.overall_score).toBeLessThanOrEqual(1);
      });
    });

    test("test_partially_correct_response_gets_mixed_scores", async ({ skip }) => {
      await live(skip, async () => {
        const evaluator = new EvaluatorAgent({
          name: "mixed-judge",
          criteria: ["correctness", "conciseness"],
          passThreshold: 0.7,
        });
        const c = new EvalCase({ input_text: "What is 2+2?", expected_output: "4" });
        const verbose =
          "Well, this is a fascinating mathematical question that delves into " +
          "the very foundations of arithmetic. When we consider the natural numbers " +
          "and the operation of addition, we find that combining two units with " +
          "another two units yields a total of four units. Therefore, through " +
          "careful mathematical reasoning and considering the Peano axioms, " +
          "the answer to 2+2 is unequivocally 4.";
        const result = await evaluator.evaluate(c, verbose);
        expect(scoreOf(result, "correctness")).toBeGreaterThanOrEqual(0.5);
        expect(scoreOf(result, "conciseness")).toBeLessThan(scoreOf(result, "correctness"));
      });
    });
  });

  describe("TestCustomRubrics", () => {
    test("test_custom_rubric_guides_evaluation", async ({ skip }) => {
      await live(skip, async () => {
        const evaluator = new EvaluatorAgent({
          name: "rubric-judge",
          criteria: ["tone"],
          passThreshold: 0.5,
          rubrics: {
            tone:
              "The response should be warm, empathetic, and encouraging. " +
              "It should make the user feel supported and understood. " +
              "Cold or robotic responses should score very low.",
          },
        });
        const c = new EvalCase({
          input_text: "I'm feeling stressed about my exam tomorrow.",
          expected_output: null,
        });
        const warm = await evaluator.evaluate(
          c,
          "I totally understand how you feel! Exams can be stressful, " +
            "but you've been preparing and you're going to do great. " +
            "Take a deep breath, get some rest, and believe in yourself! 💪",
        );
        const cold = await evaluator.evaluate(c, "Study harder. Stress is unproductive.");
        expect(warm.scores[0]?.score).toBeGreaterThan(cold.scores[0]?.score ?? 1);
      });
    });
  });

  describe("TestEvaluatorWithContext", () => {
    test("test_evaluator_uses_context_for_scoring", async ({ skip }) => {
      await live(skip, async () => {
        const evaluator = new EvaluatorAgent({
          name: "context-judge",
          criteria: ["correctness"],
          passThreshold: 0.5,
        });
        const c = new EvalCase({
          input_text: "What year was the company founded?",
          expected_output: "The company was founded in 2019.",
          context: [
            "ACME Corp was founded in 2019 by Jane Doe and John Smith.",
            "The company is headquartered in San Francisco, California.",
          ],
        });
        const grounded = await evaluator.evaluate(c, "ACME Corp was founded in 2019.");
        const hallucinated = await evaluator.evaluate(
          c,
          "The company was founded in 1995 in Boston.",
        );
        expect(grounded.scores[0]?.score).toBeGreaterThan(hallucinated.scores[0]?.score ?? 1);
      });
    });
  });

  describe("TestEvaluatorConsistency", () => {
    const qa: [string, string][] = [
      ["What is the capital of France?", "Paris"],
      ["What is 5 * 6?", "30"],
      ["What planet do we live on?", "Earth"],
    ];

    test("test_obviously_correct_scores_high", async ({ skip }) => {
      await live(skip, async () => {
        const evaluator = new EvaluatorAgent({
          name: "consistency-judge",
          criteria: ["correctness"],
          passThreshold: 0.7,
        });
        const responses = ["Paris", "30", "We live on planet Earth."];
        for (const [i, [q, a]] of qa.entries()) {
          const c = new EvalCase({ input_text: q, expected_output: a });
          const result = await evaluator.evaluate(c, responses[i] as string);
          expect(result.scores[0]?.score, responses[i]).toBeGreaterThanOrEqual(0.7);
        }
      });
    });

    test("test_obviously_wrong_scores_low", async ({ skip }) => {
      await live(skip, async () => {
        const evaluator = new EvaluatorAgent({
          name: "wrong-judge",
          criteria: ["correctness"],
          passThreshold: 0.7,
        });
        const responses = [
          "The capital of France is Berlin.",
          "The answer is 42.",
          "We live on Jupiter.",
        ];
        for (const [i, [q, a]] of qa.entries()) {
          const c = new EvalCase({ input_text: q, expected_output: a });
          const result = await evaluator.evaluate(c, responses[i] as string);
          expect(result.scores[0]?.score, responses[i]).toBeLessThan(0.7);
        }
      });
    });
  });

  describe("TestEvaluatorEdgeCases", () => {
    test("test_evaluate_empty_response", async ({ skip }) => {
      await live(skip, async () => {
        const evaluator = new EvaluatorAgent({
          name: "empty-judge",
          criteria: ["helpfulness"],
          passThreshold: 0.5,
        });
        const c = new EvalCase({
          input_text: "Explain quantum computing in simple terms.",
          expected_output:
            "Quantum computing uses qubits that can be in multiple states simultaneously.",
        });
        const result = await evaluator.evaluate(c, "I don't know.");
        expect(result.scores[0]?.score).toBeLessThan(0.5);
      });
    });

    test("test_evaluate_very_long_response", async ({ skip }) => {
      await live(skip, async () => {
        const evaluator = new EvaluatorAgent({
          name: "long-judge",
          criteria: ["correctness"],
          passThreshold: 0.5,
        });
        const c = new EvalCase({
          input_text: "What is water?",
          expected_output: "Water is H2O, a chemical compound of hydrogen and oxygen.",
        });
        const result = await evaluator.evaluate(
          c,
          "Water is a chemical substance with the formula H2O. " +
            "It is composed of two hydrogen atoms and one oxygen atom. " +
            "Water is essential for all known forms of life on Earth. " +
            "It covers about 71% of Earth's surface and is vital for biological processes.",
        );
        const score = result.scores[0];
        // A truncated LLM reply is an LLM issue, not ours.
        if (score?.metadata.error === "json_parse_failure") {
          skip("Evaluator LLM output was truncated (JSON parse failure)");
        }
        expect(score?.score).toBeGreaterThanOrEqual(0.5);
      });
    });

    test("test_evaluate_with_no_expected_output", async ({ skip }) => {
      await live(skip, async () => {
        const evaluator = new EvaluatorAgent({
          name: "no-expected-judge",
          criteria: ["helpfulness"],
          passThreshold: 0.5,
        });
        const c = new EvalCase({
          input_text: "Give me some tips for better sleep.",
          expected_output: null,
        });
        const result = await evaluator.evaluate(
          c,
          "Here are some tips: 1) Stick to a consistent sleep schedule, " +
            "2) Avoid screens before bed, 3) Keep your room cool and dark, " +
            "4) Limit caffeine after noon.",
        );
        expect(result.overall_score).not.toBeNull();
        expect(result.scores[0]?.score).toBeGreaterThan(0);
      });
    });
  });
});
